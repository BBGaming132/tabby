import React, {createContext,useContext,useEffect,useRef,useState} from 'react';
import type {Circle,Entry,Recurring} from './ledger';
import {validateEntry} from './ledger';
import {Cloud} from './cloud';
import {validateBatch} from './imports';
import type {ImportEntry} from './imports';
import {validateMovementBatch} from './personal';
import type {MovementRow} from './personal';
import type {AssistantPayload,AssistantResult} from '../supabase/functions/_shared/tabby-assistant-contract.ts';

const LOCAL_CIRCLE='tabby-current-circle';
const url=import.meta.env.VITE_SUPABASE_URL as string|undefined;
const key=import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string|undefined;
const cloud=url&&key?new Cloud(url,key):null;
const uid=()=>crypto.randomUUID();
type EntryInput=Omit<Entry,'id'|'createdAt'|'createdBy'|'status'>&Partial<Pick<Entry,'id'|'createdAt'|'createdBy'|'status'>>;
type RecurringInput=Omit<Recurring,'id'>&{id?:string};
type User={id:string,email?:string,name?:string};
type Context={circles:Circle[];currentCircle:Circle|undefined;currentPersonId:string;mode:'cloud'|'signed-out';ready:boolean;loading:boolean;error:string|null;user:User|null;configured:boolean;onboardingReady:boolean;assistantAvailable:boolean;invitePending:boolean;recovery:boolean;updatePassword:(password:string)=>Promise<void>;setCircle:(id:string)=>void;signIn:(email:string,password:string)=>Promise<void>;signUp:(name:string,email:string,password:string)=>Promise<void>;resetPassword:(email:string)=>Promise<void>;resendConfirmation:(email:string)=>Promise<void>;signOut:()=>Promise<void>;createCircle:(name:string)=>Promise<void>;createPersonal:(name:string)=>Promise<void>;importMovements:(circleId:string,batch:string,rows:MovementRow[])=>Promise<void>;undoMovements:(circleId:string,batch:string)=>Promise<void>;addPerson:(name:string)=>Promise<void>;addEntry:(entry:EntryInput)=>Promise<void>;askAssistant:(circleId:string,payload:AssistantPayload)=>Promise<AssistantResult>;importExpenses:(circleId:string,personId:string,batchId:string,rows:ImportEntry[])=>Promise<void>;undoImport:(circleId:string,batchId:string)=>Promise<void>;confirmPayment:(id:string)=>Promise<void>;voidEntry:(id:string)=>Promise<void>;addRecurring:(r:RecurringInput)=>Promise<void>;toggleRecurring:(id:string)=>Promise<void>;createInvite:(id:string)=>Promise<string>;clearError:()=>void;refresh:()=>Promise<void>};
const TabbyContext=createContext<Context|null>(null);
export function TabbyProvider({children}:{children:React.ReactNode}){
 const [circles,setCircles]=useState<Circle[]>([]);const [circleId,setCircleId]=useState(()=>localStorage.getItem(LOCAL_CIRCLE)||'');const [mode,setMode]=useState<Context['mode']>('signed-out');const [user,setUser]=useState<User|null>(null);const [recovery,setRecovery]=useState(false);const [ready,setReady]=useState(false);const [loading,setLoading]=useState(false);const [error,setError]=useState<string|null>(null);const busy=useRef(false);const authVersion=useRef(0);const inviteAcceptance=useRef<Promise<string>|null>(null);const scopedUser=useRef<string|null>(null);const recoveryRef=useRef(false);
 const invite=useRef(new URLSearchParams(location.hash.slice(1)).get('invite')||sessionStorage.getItem('tabby-invite')||'');
 if(invite.current)sessionStorage.setItem('tabby-invite',invite.current);
 const currentCircle=circles.find(c=>c.id===circleId)||circles[0];
 const currentPersonId=currentCircle?.members.find(p=>p.userId===user?.id)?.id||'';
 const setCircle=(id:string)=>{setCircleId(id);localStorage.setItem(LOCAL_CIRCLE,id);};
 function requireCloud(){if(!cloud)throw Error('Tabby account access is temporarily unavailable. Your records remain private; try reloading later.');return cloud;}
 async function load(){const version=authVersion.current;const data=await requireCloud().loadCircles();if(version===authVersion.current)setCircles(data);}
 async function useSession(session:any){
  const version=++authVersion.current;
  if(!session||!session.user?.email_confirmed_at||session.user?.is_anonymous){scopedUser.current=null;setUser(null);recoveryRef.current=false;setRecovery(false);setMode('signed-out');setCircles([]);if(session)setError('Confirm your email before accessing Tabby.');setReady(true);return;}
  if(scopedUser.current!==session.user.id){scopedUser.current=session.user.id;setCircles([]);setReady(false);}
  setUser({id:session.user.id,email:session.user.email,name:session.user.user_metadata?.display_name||session.user.user_metadata?.name||session.user.email?.split('@')[0]});
  setMode('cloud');
  try{
   if(invite.current&&!recoveryRef.current){
    try{
     if(!inviteAcceptance.current)inviteAcceptance.current=requireCloud().acceptInvite(invite.current);
     const id=await inviteAcceptance.current;
     if(version!==authVersion.current)return;
     setCircle(id);
    }catch(e){if(version===authVersion.current)setError(message(e));}
    if(version!==authVersion.current)return;
    invite.current='';inviteAcceptance.current=null;sessionStorage.removeItem('tabby-invite');
    history.replaceState(null,'',location.pathname+location.search);
   }
   if(!recoveryRef.current){const data=await requireCloud().loadCircles();if(version===authVersion.current)setCircles(data);}
  }catch(e){if(version===authVersion.current){setCircles([]);setError(message(e));}}
  finally{if(version===authVersion.current)setReady(true);}
 }

 useEffect(()=>{if(!cloud){setReady(true);return;}let alive=true;const {data}=cloud.client.auth.onAuthStateChange((event,session)=>{if(alive){if(event==='PASSWORD_RECOVERY'){recoveryRef.current=true;setRecovery(true);}queueMicrotask(()=>void useSession(session));}});return()=>{alive=false;data.subscription.unsubscribe();};},[]);
 
 useEffect(()=>{if(mode!=='cloud'||recovery)return;const refresh=()=>{if(document.visibilityState==='visible'&&!busy.current)void load().catch(e=>setError(message(e)));};window.addEventListener('focus',refresh);const timer=setInterval(refresh,30000);return()=>{window.removeEventListener('focus',refresh);clearInterval(timer);};},[mode,recovery]);
 async function act<T>(fn:()=>Promise<T>):Promise<T>{if(busy.current)throw Error('One moment — your previous change is still saving.');busy.current=true;setLoading(true);setError(null);try{return await fn();}catch(e){setError(message(e));throw e;}finally{busy.current=false;setLoading(false);}}
 
 function needCircle(){if(mode!=='cloud'||!user||recovery)throw Error('Sign in to your verified account first.');if(!currentCircle)throw Error('Create a circle first.');return currentCircle;}
 const value:Context={circles,currentCircle,currentPersonId,mode,ready,loading,error,user,configured:!!cloud,onboardingReady:import.meta.env.VITE_ONBOARDING_READY==='true',assistantAvailable:import.meta.env.VITE_TABBY_AI_AVAILABLE==='true',invitePending:!!invite.current,recovery,updatePassword:async(password)=>{await act(async()=>{await requireCloud().updatePassword(password);recoveryRef.current=false;setRecovery(false);history.replaceState(null,'',location.pathname+location.search);const session=await requireCloud().getSession();await useSession(session);});},setCircle,clearError:()=>setError(null),refresh:async()=>{if(mode==='cloud')await act(load);},
 signIn:async(email,password)=>{await act(async()=>{const c=requireCloud();await c.signIn(email,password);});},
 resendConfirmation:async(email)=>{await act(async()=>{await requireCloud().resendConfirmation(email);});},
 signUp:async(name,email,password)=>{await act(async()=>{const result=await requireCloud().signUp(email,password,name);void result;});},
 resetPassword:async(email)=>{await act(async()=>{await requireCloud().resetPassword(email);});},
 signOut:async()=>{await act(async()=>{authVersion.current++;if(cloud)await cloud.signOut();localStorage.removeItem(LOCAL_CIRCLE);setCircleId('');scopedUser.current=null;setUser(null);recoveryRef.current=false;setRecovery(false);setMode('signed-out');setCircles([]);});},
 createCircle:async(name)=>{await act(async()=>{if(mode!=='cloud'||!user)throw Error('Sign in to your verified account first.');if(!name.trim())throw Error('Give your circle a name.');const id=await requireCloud().createCircle(name.trim(),user?.name||'Me');await load();setCircle(id);});},
 createPersonal:async(name)=>{await act(async()=>{if(mode!=='cloud'||!user)throw Error('Sign in to your verified account first.');if(!name.trim())throw Error('Give your private ledger a name.');const id=await requireCloud().createPersonal(name.trim(),user?.name||'Me');await load();setCircle(id);});},
 importMovements:async(targetCircleId,batchId,rows)=>{await act(async()=>{const c=needCircle();if(!c.personalOnly||c.id!==targetCircleId||mode==='cloud'&&c.ownerId!==user?.id)throw Error('Personal ledger owner required. Reopen the review.');if(!/^[0-9a-f-]{36}$/i.test(batchId))throw Error('Invalid movement batch.');validateMovementBatch(rows,c.personalMovements||[]);await requireCloud().importMovements(c.id,batchId,rows);await load();});},
 undoMovements:async(targetCircleId,batchId)=>{await act(async()=>{const c=needCircle();if(!c.personalOnly||c.id!==targetCircleId||mode==='cloud'&&c.ownerId!==user?.id)throw Error('Personal ledger owner required.');await requireCloud().undoMovements(c.id,batchId);await load();});},
 addPerson:async(name)=>{await act(async()=>{const c=needCircle();if(c.personalOnly)throw Error('Personal ledgers are permanently owner-only.');if(!name.trim())throw Error('Enter a name.');await requireCloud().addPerson(c.id,name.trim());await load();});},
 addEntry:async(input)=>{await act(async()=>{const c=needCircle();if(c.personalOnly&&input.kind==='payment')throw Error('Use private informational movements for card payments or fund movements.');const entry:Entry={...input,id:input.id||uid(),createdAt:new Date().toISOString(),createdBy:user?.id,status:input.kind==='payment'?'pending':'confirmed'};validateEntry(entry,c.members);if(input.recurringId&&c.entries.some(e=>e.status!=='void'&&(input.recurrenceKey?e.recurrenceKey===input.recurrenceKey:e.recurringId===input.recurringId&&e.date===input.date)))throw Error('This recurring bill has already been recorded for this date.');await requireCloud().addEntry(c.id,entry);await load();});},
 askAssistant:async(targetCircleId,payload)=>{const c=needCircle();if(mode!=='cloud'||!currentPersonId||!user?.id||c.id!==targetCircleId)throw Error('Sign into the intended circle first.');if(import.meta.env.VITE_TABBY_AI_AVAILABLE!=='true')throw Error('Tabby AI is not configured. Manual import is available.');return requireCloud().askAssistant(c.id,payload);},
 importExpenses:async(targetCircleId,targetPersonId,batchId,rows)=>{await act(async()=>{const c=needCircle();if(c.id!==targetCircleId||currentPersonId!==targetPersonId||!currentPersonId)throw Error('Circle or payer changed. Reopen the import preview.');if(!/^[0-9a-f-]{36}$/i.test(batchId))throw Error('Invalid batch identifier.');validateBatch(rows,c,currentPersonId);await requireCloud().importExpenses(c.id,batchId,rows);await load();});},
 undoImport:async(targetCircleId,batchId)=>{await act(async()=>{const c=needCircle();if(c.id!==targetCircleId||!currentPersonId)throw Error('Circle changed. Reopen import history.');const rows=c.entries.filter(e=>e.importBatchId===batchId);if(!rows.length)throw Error('Import batch not found. Refresh first.');if(c.ownerId!==user?.id&&rows[0].createdBy!==user?.id)throw Error('Only the importer or circle owner can undo this batch.');await requireCloud().undoImport(c.id,batchId);await load();});},
 confirmPayment:async(id)=>{await act(async()=>{const c=needCircle(),e=c.entries.find(e=>e.id===id);if(!e||e.kind!=='payment'||e.status!=='pending')throw Error('This payment is no longer awaiting confirmation.');if(e.recipientId!==currentPersonId)throw Error('Only the recipient can confirm this payment.');await requireCloud().confirmPayment(id);await load();});},
 voidEntry:async(id)=>{await act(async()=>{const c=needCircle(),e=c.entries.find(e=>e.id===id);if(!e)throw Error('Entry not found.');await requireCloud().voidEntry(id);await load();});},
 addRecurring:async(input)=>{await act(async()=>{const c=needCircle();const recurring={...input,id:input.id||uid()};await requireCloud().addRecurring(c.id,recurring);await load();});},
 toggleRecurring:async(id)=>{await act(async()=>{const c=needCircle(),r=c.recurring.find(r=>r.id===id);if(!r)throw Error('Recurring bill not found.');await requireCloud().toggleRecurring(id,!r.active);await load();});},
 createInvite:async(id)=>act(async()=>{if(needCircle().personalOnly)throw Error('Personal ledgers are permanently owner-only.');const c=needCircle();const token=await requireCloud().createInvite(c.id,id);return location.origin+location.pathname+'#invite='+encodeURIComponent(token);})};
 return <TabbyContext.Provider value={value}>{children}</TabbyContext.Provider>;
}
function message(error:unknown){return error instanceof Error?error.message:'Something went wrong. Please try again.';}
export function useTabby(){const c=useContext(TabbyContext);if(!c)throw Error('TabbyProvider is missing');return c;}
