import {type SupabaseClient, type RealtimeChannel} from '@supabase/supabase-js';
import {auth, onlineSession, supabaseConfigured} from './account';
import {getSessionId} from './analytics';

const URL=process.env.NEXT_PUBLIC_SUPABASE_URL||'';
const KEY=process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY||'';
export class MultiplayerService {
 client:SupabaseClient; room:any=null; channels:RealtimeChannel[]=[]; closed=false; version=-1; deadline:any; reconnecting=false; myTurn=false; holding=false; lastInput=0; lastRecover=0;
 onPacket:(packet:any)=>void; onConnection:(status:string)=>void; onPresence:(ids:string[])=>void;
 /** Called once when the server says this player no longer has a seat (left from another tab or device, or removed). */
 onRemoved?:(message:string)=>void;
 constructor(onPacket:(packet:any)=>void,onConnection:(status:string)=>void,onPresence:(ids:string[])=>void){
  if(!supabaseConfigured())throw Error('Online play is not configured yet.');
  this.client=auth();
  this.onPacket=onPacket;this.onConnection=onConnection;this.onPresence=onPresence;
  window.addEventListener('online',this.resume);document.addEventListener('visibilitychange',this.visibility);
  // Presence means the player actually did something, not merely that a tab is
  // open on a table nobody is sitting at.
  document.addEventListener('pointerdown',this.interact,{passive:true});document.addEventListener('keydown',this.interact);
 }
 async authenticate(){
  // A Google or guest session already exists by the time online play is reachable;
  // this only mints one if the player somehow arrived without it.
  return (await onlineSession(true))!;
 }
 async request(command:string,extra:any={},retry=true):Promise<any>{
  const session=await this.authenticate();
  // `session` links a server-fired analytics event (room join, game start, a
  // rematch...) back to this tab's engagement session, so "games per session"
  // isn't limited to solo play, which is the only mode the client tracks directly.
  const body={command,roomId:this.room?.id,actionId:crypto.randomUUID(),session:getSessionId(),...extra};
  const call=async(accessToken=session.access_token)=>{
   const response=await fetch(`${URL}/functions/v1/lotus-game`,{method:'POST',headers:{apikey:KEY,Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
   const data: any=await response.json();if(data.packet)this.receive(data.packet);
   if(!response.ok)throw Object.assign(Error(data.error||'Could not reach the table.'),{status:response.status});return data;
  };
  try{return await call();}catch(error:any){
   if(error.status===401&&retry&&!this.closed){
    // Preserve the user's account and the idempotency key. Signing out here
    // could silently replace a web player's identity with a new guest.
    const refreshed=await this.client.auth.refreshSession();
    if(refreshed.error||!refreshed.data.session)throw error;
    return await call(refreshed.data.session.access_token);
   }
   if(!error.status&&retry){if(!this.closed)this.onConnection('Reconnecting…');return await call();}
   throw error;
  }
 }
 presentationSeen=0;
 receive(packet:any){
  if(this.closed||!packet.room)return;
  const previous=this.version,sameRoom=this.room?.id===packet.room.id;
  if(sameRoom&&packet.room.version<=previous)return;
  if(!sameRoom)this.presentationSeen=0;
  const id=Number(packet.room.presentationId)||0;
  if(packet.presentationReplay){if(id<=this.presentationSeen)packet={...packet,events:[]};else if(sameRoom)packet={...packet,recover:false};}
  if(sameRoom&&previous>=0&&packet.room.version>previous+1&&!packet.presentationReplay)packet={...packet,recover:true,events:[]};
  if(packet.events?.length&&id)this.presentationSeen=Math.max(this.presentationSeen,id);
  this.version=packet.room.version;this.room=packet.room;this.myTurn=packet.state?.active===0;
  packet.room.receivedAt=Date.now();this.onPacket(packet);this.scheduleDeadline();
 }
 // Kept for event-listener compatibility; interactions never extend deadlines.
 interact=()=>{this.lastInput=Date.now();};
 scheduleDeadline(){
  clearTimeout(this.deadline);if(!this.room?.deadline||this.closed)return;
  // Every client watches the same deadline, so stagger the nudge: whoever fires
  // first advances the room and the rest cancel on the broadcast that follows.
  // The stalled player is usually the active one, so they wait longest.
  const seat=Math.max(0,this.room.members.findIndex((m:any)=>m.id===this.room.me));
  const stagger=seat*150;
  const delay=Math.max(100,this.room.deadline-this.room.serverTime+100+stagger);
  this.deadline=setTimeout(async()=>{if(this.closed)return;try{const packet=await this.request('timeout');this.receive(packet);}catch{await this.recover();}},delay);
 }
 async enter(command:'create'|'join'|'recover',extra:any={}){
  // A stale room id outranks the code on the server, so creating or joining must
  // forget the previous room before it asks for the next one.
  if(command!=='recover'){this.room=null;this.version=-1;}
  this.onConnection('Connecting…');const packet=await this.request(command,extra);
  this.room=packet.room;this.version=-1;
  localStorage.setItem('lotus-room',this.room.id);
  await this.subscribe();this.receive(packet);await this.recover();return packet;
 }
 async subscribe(){
  await Promise.all(this.channels.map(c=>this.client.removeChannel(c)));this.channels=[];
  const session=await this.authenticate();await this.client.realtime.setAuth(session.access_token);
  const room=this.room;
  const game=this.client.channel(`lotus:${room.id}:player:${room.me}`,{config:{private:true}});
  game.on('broadcast',{event:'sync'},({payload})=>this.receive(payload));
  const presence=this.client.channel(`lotus:${room.id}:presence`,{config:{private:true,presence:{key:room.me}}});
  presence.on('presence',{event:'sync'},()=>this.onPresence(Object.keys(presence.presenceState())));
  this.channels=[game,presence];
  await Promise.all(this.channels.map(channel=>new Promise<void>((resolve,reject)=>{
   let subscribed=false;
   const timer=setTimeout(()=>reject(Error('Could not join the private room. Try reconnecting.')),12000);
   channel.subscribe(async(status)=>{
    if(this.closed){clearTimeout(timer);return;}
    if(status==='SUBSCRIBED'){
     clearTimeout(timer);if(channel===presence)await presence.track({connected:true});
     this.onConnection('Connected');resolve();if(subscribed)await this.recover();subscribed=true;
    }else if(['CHANNEL_ERROR','TIMED_OUT','CLOSED'].includes(status)){
     // Ask the server what happened (rate-limited by resume): a private channel also
     // errors once the seat is gone, and only recover can tell that apart.
     this.onConnection('Reconnecting…');if(subscribed)this.resume();
    }
   });
  })));
 }
 async recover(){if(!this.room||this.closed)return;try{const packet=await this.request('recover');this.receive(packet);if(!this.closed)this.onConnection('Connected');}catch(error){
  if(this.closed)return;
  // 403: the server no longer counts this player as a member. Retrying can never
  // succeed, so stop here instead of showing "Reconnecting…" forever.
  if((error as {status?:number})?.status===403){localStorage.removeItem('lotus-room');await this.close();this.onRemoved?.('You are no longer at this table.');return;}
  this.onConnection('Reconnecting…');
 }}
 // Tab switching must not turn into an unbounded stream of edge invocations.
 resume=()=>{if(this.closed||this.reconnecting||!this.room||Date.now()-this.lastRecover<5000)return;this.lastRecover=Date.now();this.reconnecting=true;this.recover().finally(()=>{this.reconnecting=false;});};
 visibility=()=>{if(!document.hidden)this.resume();};
 async command(command:string,extra:any={}){const packet=await this.request(command,extra);this.receive(packet);return packet;}
 async action(action:any,version?:number){
  const seat=this.room.members.findIndex((m:any)=>m.id===this.room.me),n=this.room.members.length;
  const intent={...action};delete intent.player;delete intent.expectedCard;
  if(intent.target!==undefined)intent.target=(intent.target+seat)%n;
  return this.command('action',{action:intent,version:version??this.room.version});
 }
 async leave(){
  // Detach immediately: a slow/failed leave must not deliver old game packets
  // into the home screen or another table opened in the meantime.
  localStorage.removeItem('lotus-room');await this.close();await this.request('leave');
 }
 async close(){this.closed=true;clearTimeout(this.deadline);window.removeEventListener('online',this.resume);document.removeEventListener('visibilitychange',this.visibility);document.removeEventListener('pointerdown',this.interact);document.removeEventListener('keydown',this.interact);await Promise.all(this.channels.map(c=>this.client.removeChannel(c)));this.channels=[];}
}
