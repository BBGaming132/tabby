import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { build } = createRequire(import.meta.resolve('vite'))('esbuild');
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

// Compile the real app and provider, with live backend configuration omitted.
// The runtime without configured cloud must stay signed out. Browser layout and live RLS
// are verified separately, rather than simulated by a DOM without layout.
const generated = await mkdtemp(path.join(process.cwd(), 'tests/.app-runtime-'));
const runtimeFile = path.join(generated, 'runtime.mjs');
await build({
  stdin: { contents: `export { default as App } from './src/App'; export { TabbyProvider, useTabby } from './src/store';`, resolveDir: process.cwd(), loader: 'tsx' },
  bundle: true, format: 'esm', platform: 'node', outfile: runtimeFile,
  external: ['react', 'react-dom', 'react-dom/client'], loader: { '.css': 'empty' },
  define: { 'import.meta.env.VITE_TABBY_AI_AVAILABLE':'undefined', 'import.meta.env.VITE_ONBOARDING_READY': 'undefined', 'import.meta.env.VITE_SUPABASE_URL': 'undefined', 'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': 'undefined' },
  jsx: 'automatic', logLevel: 'silent',
});
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://tabby.test/', pretendToBeVisual: true });
for (const name of ['window','document','location','history','localStorage','sessionStorage','HTMLElement','HTMLInputElement','HTMLTextAreaElement','HTMLSelectElement','Event','MouseEvent','KeyboardEvent','Node','MutationObserver']) {
  Object.defineProperty(globalThis, name, { value: dom.window[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.confirm = () => true;
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { App, TabbyProvider, useTabby } = await import(pathToFileURL(runtimeFile).href);
let latest;
function Probe() { latest = useTabby(); return null; }
let root;
function dateKey(offset=0) { const d=new Date();d.setDate(d.getDate()+offset);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; }
const today = dateKey();
const personA = {id:'you',name:'You',userId:'private-user'}, personB={id:'mom',name:'Mom',userId:'private-other'};
function circle(overrides={}) { return {id:'family',name:'Test family',ownerId:'private-user',members:[personA,personB],entries:[],recurring:[],...overrides}; }
let stateRecords=[];let activeSession;
async function mount(fixtures=[circle()], clear=true) {
 if(clear)stateRecords=structuredClone(fixtures);
 const ctl=await mountAuth({initial:session,load:async()=>structuredClone(stateRecords)});ctl.records=stateRecords;activeSession=ctl;return ctl;
}
function button(text, scope=document) {const found=[...scope.querySelectorAll('button')].find(e=>e.textContent.trim()===text);assert.ok(found,`Button '${text}' should be present`);return found;}
async function click(element){await act(async()=>element.click());}
async function fill(selector,value){const el=document.querySelector(selector);assert.ok(el,`Field ${selector} should exist`);const proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:el instanceof HTMLSelectElement?HTMLSelectElement.prototype:HTMLInputElement.prototype;await act(async()=>{Object.getOwnPropertyDescriptor(proto,'value').set.call(el,value);el.dispatchEvent(new Event(el instanceof HTMLSelectElement?'change':'input',{bubbles:true}));});}
async function submit(){const form=document.querySelector('[role="dialog"] form');assert.ok(form,'Dialog form exists');await act(async()=>form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));}
function saved(){return stateRecords[0];}
function payment(amount=2500){return {kind:'payment',title:'Paid back',amount,payerId:'you',recipientId:'mom',shares:[],date:today};}
function expense(amount=10000){return {kind:'expense',title:'Shared groceries',amount,payerId:'mom',shares:[{personId:'you',amount:amount/2},{personId:'mom',amount:amount/2}],date:today};}

after(async()=>{if(root)await act(async()=>root.unmount());dom.window.close();await rm(generated,{recursive:true,force:true});});

// A fake network boundary lets the real provider exercise auth-event races
// without creating accounts, sending mail, or touching the live database.
const authRuntimeFile=path.join(generated,'auth-runtime.mjs');
await build({
 stdin:{contents:`export { default as App } from './src/App'; export { TabbyProvider, useTabby } from './src/store';`,resolveDir:process.cwd(),loader:'tsx'},
 bundle:true,format:'esm',platform:'node',outfile:authRuntimeFile,external:['react','react-dom','react-dom/client'],loader:{'.css':'empty'},jsx:'automatic',logLevel:'silent',
 define:{'import.meta.env.VITE_TABBY_AI_AVAILABLE':'\"true\"','import.meta.env.VITE_ONBOARDING_READY':'undefined','import.meta.env.VITE_SUPABASE_URL':'"https://mock.test"','import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY':'"publishable-test"'},
 plugins:[{name:'fake-cloud-boundary',setup(b){b.onResolve({filter:/^\.\/cloud$/},()=>({path:'mock-cloud',namespace:'qa'}));b.onLoad({filter:/.*/,namespace:'qa'},()=>({loader:'js',contents:`
 const ctl=()=>globalThis.__tabbyCloudControl;
 export class Cloud {
 client={auth:{onAuthStateChange(callback){ctl().listeners.add(callback);queueMicrotask(()=>callback('INITIAL_SESSION',ctl().session));return {data:{subscription:{unsubscribe(){ctl().listeners.delete(callback)}}}}}}};
 async getSession(){ctl().getSessionCalls++;return ctl().session;}
 async loadCircles(){ctl().loadCalls++;return ctl().load();}
 async importExpenses(circleId,batchId,rows){ctl().imports.push({circleId,batchId,rows:JSON.parse(JSON.stringify(rows))});const c=ctl().records?.find(x=>x.id===circleId);if(c)c.entries.push(...rows.map(r=>({...r,id:crypto.randomUUID(),kind:'expense',status:'confirmed',payerId:c.members.find(p=>p.userId===ctl().session.user.id).id,createdBy:ctl().session.user.id,createdAt:new Date().toISOString(),importBatchId:batchId})));}
 async undoImport(circleId,batchId){const c=ctl().records.find(x=>x.id===circleId);c.entries.filter(e=>e.importBatchId===batchId).forEach(e=>e.status='void');}
 async addEntry(circleId,e){ctl().records.find(x=>x.id===circleId).entries.push(structuredClone(e));}
 async voidEntry(id){ctl().records.flatMap(c=>c.entries).find(e=>e.id===id).status='void';}
 async confirmPayment(id){ctl().records.flatMap(c=>c.entries).find(e=>e.id===id).status='confirmed';}
 async createPersonal(name,personName){const id=crypto.randomUUID();ctl().records.push({id,name,ownerId:ctl().session.user.id,personalOnly:true,personalMovements:[],members:[{id:'owner-person',name:personName,userId:ctl().session.user.id}],entries:[],recurring:[]});return id;}
 async importMovements(circleId,batchId,rows){ctl().records.find(x=>x.id===circleId).personalMovements.push(...rows.map(r=>({...r,id:crypto.randomUUID(),batchId,status:'active'})));}
 async undoMovements(circleId,batchId){ctl().records.find(x=>x.id===circleId).personalMovements.filter(r=>r.batchId===batchId).forEach(r=>r.status='void');}
 async createInvite(){throw Error('Not authorized in this test.');}

 async askAssistant(circleId,payload){ctl().assistantRequests.push({circleId,payload:JSON.parse(JSON.stringify(payload))});return ctl().assistantResponse(payload);}
 async acceptInvite(token){ctl().inviteCalls++;return ctl().accept(token);}
 async signIn(email,password){ctl().signIns.push({email,password});if(ctl().signInError)throw Error(ctl().signInError);ctl().session=ctl().nextSession;for(const cb of ctl().listeners)cb('SIGNED_IN',ctl().nextSession);return {};}
 async signOut(){for(const cb of ctl().listeners)cb('SIGNED_OUT',null);}
 async updatePassword(password){ctl().passwordUpdates.push(password);} async resetPassword(email){ctl().resets.push(email);if(ctl().emailError)throw Error(ctl().emailError);} async resendConfirmation(email){ctl().resends.push(email);if(ctl().emailError)throw Error(ctl().emailError);} async signUp(email,password,name){ctl().signUps.push({email,password,name});if(ctl().emailError)throw Error(ctl().emailError);return {session:null};}
 }
 `}));}}],
});
const AuthRuntime=await import(pathToFileURL(authRuntimeFile).href);
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject};}
const session={user:{id:'private-user',email:'qa@example.invalid',email_confirmed_at:'2026-12-01T00:00:00Z',is_anonymous:false,user_metadata:{display_name:'QA'}}};
const privateCircle=circle({id:'private-circle',name:'Private live household',ownerId:'private-user',members:[{id:'private-person',name:'QA',userId:'private-user'}]});
async function mountAuth({invite='',initial=null,load=async()=>[privateCircle],accept=async()=>privateCircle.id}={}){
 if(root)await act(async()=>root.unmount());
 localStorage.clear();sessionStorage.clear();history.replaceState(null,'',invite?'/#invite='+invite:'/');localStorage.setItem('tabby-demo-v1',JSON.stringify([{...circle(),name:'Legacy sample data must not be rendered'}]));
 globalThis.__tabbyCloudControl={listeners:new Set(),session:initial,nextSession:session,load,accept,loadCalls:0,inviteCalls:0,getSessionCalls:0,imports:[],assistantRequests:[],signIns:[],signUps:[],resets:[],resends:[],passwordUpdates:[],assistantResponse:()=>{throw Error('Assistant unconfigured in this test')}};
 function AuthProbe(){latest=AuthRuntime.useTabby();return null;}
 document.body.innerHTML='<div id="app"></div>';root=createRoot(document.getElementById('app'));
 await act(async()=>root.render(React.createElement(AuthRuntime.TabbyProvider,null,React.createElement(AuthProbe),React.createElement(AuthRuntime.App))));
 return globalThis.__tabbyCloudControl;
}
async function emitAuth(ctl,event,value){await act(async()=>{ctl.session=value;for(const cb of ctl.listeners)cb(event,value);});}

test('cloud expense persists after unmount and remount with exact shares', async()=>{
  await mount();
  await act(async()=>latest.addEntry({...expense(10000),title:'Remember this receipt'}));
  assert.equal(saved().entries[0].amount,10000);
  assert.equal(saved().entries[0].status,'confirmed');
  await mount(undefined,false);
  assert.equal(latest.currentCircle.entries.length,1);
  assert.ok(document.body.textContent.includes('Remember this receipt'));
  assert.ok(document.body.textContent.includes('$50.00'));
});

test('expense form saves a custom split and preserves notes/vendor',async()=>{
  await mount();await click(button('Add expense'));
  await fill('#entry-amount','13.37');await fill('#entry-title','Custom dinner');
  await click(button('Custom',document.querySelector('[role="dialog"]')));
  await fill('[aria-label="You\'s share"]','3.01');await fill('[aria-label="Mom\'s share"]','10.36');
  await fill('#entry-vendor','Our neighborhood café');await fill('#entry-note','Dinner after the movie');await submit();
  assert.equal(document.querySelector('[role="dialog"]'),null);
  const record=saved().entries[0];assert.deepEqual(record.shares,[{personId:'you',amount:301},{personId:'mom',amount:1036}]);
  assert.equal(record.vendor,'Our neighborhood café');assert.equal(record.note,'Dinner after the movie');
});

test('invalid custom split remains editable and does not write financial records',async()=>{
  await mount();await click(button('Add expense'));await fill('#entry-amount','10');await fill('#entry-title','Unbalanced dinner');await click(button('Custom',document.querySelector('[role="dialog"]')));await fill('[aria-label="You\'s share"]','1');await fill('[aria-label="Mom\'s share"]','2');await submit();
  assert.ok(document.querySelector('[role="dialog"]'));
  assert.ok(document.querySelector('[role="alert"]').textContent.includes('add up'));
  assert.equal(saved().entries.length,0);
});

test('pending payment does not settle balance; only recipient can confirm',async()=>{
  await mount([circle({entries:[{...expense(),id:'seed',status:'confirmed'}]})]);
  await act(async()=>latest.addEntry(payment()));
  assert.equal(latest.currentCircle.entries[1].status,'pending');
  assert.ok(document.body.textContent.includes('$50.00'));
  await act(async()=>assert.rejects(latest.confirmPayment(latest.currentCircle.entries[1].id),/Only the recipient/));
  await emitAuth(activeSession,'SIGNED_IN',{user:{...session.user,id:'private-other',email:'other@example.invalid'}});
  const record=latest.currentCircle.entries[1];
  await act(async()=>latest.confirmPayment(record.id));
  assert.equal(latest.currentCircle.entries[1].status,'confirmed');
  assert.ok(document.body.textContent.includes('$25.00'));
});

test('reviewing an unequal recurring bill preserves split and original occurrence when actual date changes',async()=>{
  const recurring={id:'r1',title:'Unequal phone plan',amount:10000,payerId:'you',shares:[{personId:'you',amount:2000},{personId:'mom',amount:8000}],dayOfMonth:new Date().getDate(),nextDate:today,active:true};
  await mount([circle({recurring:[recurring]})]);
  await click(document.querySelector('.upcoming-item'));
  assert.equal(document.querySelector('[aria-label="You\'s share"]').value,'20.00');
  assert.equal(document.querySelector('[aria-label="Mom\'s share"]').value,'80.00');
  await fill('#entry-date',dateKey(1));await submit();
  const record=saved().entries[0];
  assert.equal(record.date,dateKey(1));assert.equal(record.recurrenceKey,`r1:${today}`);assert.deepEqual(record.shares,recurring.shares);
  await click(document.querySelector('.upcoming-item'));
  assert.notEqual(document.querySelector('#entry-date').value,today,'The recorded occurrence should no longer be offered');
});

test('voiding a recurring posting restores its review without losing history',async()=>{
  const recurring={id:'r1',title:'Replaceable phone plan',amount:10000,payerId:'you',shares:[{personId:'you',amount:5000},{personId:'mom',amount:5000}],dayOfMonth:new Date().getDate(),nextDate:today,active:true};
  await mount([circle({recurring:[recurring]})]);await click(document.querySelector('.upcoming-item'));await submit();
  const id=latest.currentCircle.entries[0].id;
  await act(async()=>latest.voidEntry(id));
  assert.equal(latest.currentCircle.entries[0].status,'void');
  await click(document.querySelector('.upcoming-item'));
  assert.equal(document.querySelector('#entry-date').value,today,'Voided occurrence can be reviewed again');
  await fill('#entry-amount','12');await submit();
  assert.equal(saved().entries.length,2);assert.equal(saved().entries[0].status,'void');assert.equal(saved().entries[1].status,'confirmed');
});

test('signed-out visitors cannot create invitations or access ledger',async()=>{
 await mountAuth();assert.equal(latest.mode,'signed-out');assert.equal(latest.circles.length,0);await act(async()=>assert.rejects(latest.createInvite('mom'),/Sign in/));
});
test('import entry point previews, blocks duplicates, requires scope review and undoes exactly one batch',async()=>{
 await mount([circle({entries:[{...expense(),payerId:'you',id:'existing',status:'confirmed'}]})]);
 await click(button('Import expenses'));assert.ok(document.querySelector('#import-source'));
 await fill('#import-source',`date,description,amount_usd
${today},Shared groceries,100.00
${today},Sample lunch,13.37
${today},Sample lunch,13.37
${today},Snack,2.00`);
 await click(button('Preview expenses'));assert.equal(saved().entries.length,1);assert.equal(document.querySelectorAll('.import-row.duplicate').length,2);
 assert.equal([...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Select all eligible'),false);await click(document.querySelector('[aria-label="Select expense 2"]'));await click(document.querySelector('[aria-label="Select expense 4"]'));assert.ok(button('Save 2 reviewed expenses').disabled);
 await click(document.querySelector('[aria-label="Expense 2: Mom"]'));
 await click(document.querySelector('.import-confirm input'));assert.equal(button('Save 2 reviewed expenses').disabled,false);
 await click(button('Save 2 reviewed expenses'));assert.equal(saved().entries.length,3);const imported=saved().entries.filter(e=>e.importBatchId);assert.equal(imported.length,2);assert.equal(imported[0].importBatchId,imported[1].importBatchId);assert.deepEqual(imported[0].shares,[{personId:'you',amount:669},{personId:'mom',amount:668}]);assert.deepEqual(imported[1].shares,[{personId:'you',amount:200}]);assert.equal(imported.every(e=>e.kind==='expense'),true);
 await click(document.querySelector('[aria-label="Close dialog"]'));await mount(undefined,false);await click(button('Import expenses'));await click(button('Undo batch'));assert.equal(saved().entries.filter(e=>e.status==='void').length,0);await click(button('Confirm undo'));assert.equal(saved().entries.filter(e=>e.importBatchId&&e.status==='void').length,2);assert.equal(saved().entries.find(e=>e.id==='existing').status,'confirmed');
});

test('bank CSV UI maps only selected columns and makes opposite sign exclusion explicit',async()=>{
 await mount();await click(button('Import expenses'));await fill('#import-source','Date,Memo,Charge,Account\n12/1/2026,Fake coffee,-3.25,999999\n12/2/2026,Fake refund,5.00,999999');await click(button('Map a bank CSV’s own columns'));await fill('#map-date','0');await fill('#map-description','1');await fill('#map-amount','2');await fill('#map-date-format','mdy');await fill('#map-sign','negative');await click(button('Preview mapped expenses'));assert.equal(document.querySelectorAll('.import-row').length,1);assert.match(document.body.textContent,/opposite-sign or zero rows excluded/);assert.equal(document.body.textContent.includes('999999'),false);assert.equal(saved().entries.length,0);await click(document.querySelector('[aria-label="Select expense 1"]'));await click(document.querySelector('.import-confirm input'));await click(button('Save 1 reviewed expenses'));assert.equal(saved().entries[0].amount,325);assert.equal(JSON.stringify(saved()).includes('999999'),false);
});

test('shared circle keeps bank candidates local, saves only deliberatively selected shared purchase, and restores exact balance on undo',async()=>{
 await mount([circle({entries:[{...expense(10000),payerId:'you',id:'baseline',status:'confirmed'}]})]);const baseline=saved();await click(button('Import expenses'));await fill('#import-source','Date,Memo,Charge,Category,Raw account\n12/1/2026,Personal groceries,-31.33,Groceries,private-marker\n12/1/2026,Shared dinner,-23.01,Food,private-marker\n12/1/2026,CREDIT CARD PAYMENT,-259.00,Payments,private-marker');await click(button('Map a bank CSV’s own columns'));await fill('#map-date','0');await fill('#map-description','1');await fill('#map-amount','2');await fill('#map-category','3');await fill('#map-date-format','mdy');await fill('#map-sign','negative');await click(button('Preview mapped expenses'));
 assert.equal(document.querySelectorAll('.import-row').length,2);assert.match(document.body.textContent,/explicit payments\/transfers\/refunds excluded/);assert.equal(JSON.stringify(saved()),JSON.stringify(baseline));assert.equal(document.querySelector('[aria-label="Select expense 1"]').checked,false);assert.equal(document.querySelector('[aria-label="Select expense 2"]').checked,false);assert.ok(document.querySelector('.import-row details').textContent.includes('Only you — no debt'));assert.equal(document.body.textContent.includes('private-marker'),false);
 await click(document.querySelector('[aria-label="Select expense 2"]'));await click(document.querySelector('[aria-label="Expense 2: Mom"]'));assert.ok(button('Save 1 reviewed expenses').disabled);await click(document.querySelector('.import-confirm input'));await click(button('Save 1 reviewed expenses'));
 const stored=saved();assert.equal(stored.entries.length,2);assert.deepEqual(stored.entries[1].shares,[{personId:'you',amount:1151},{personId:'mom',amount:1150}]);assert.equal(JSON.stringify(stored).includes('Personal groceries'),false);assert.equal(JSON.stringify(stored).includes('CREDIT CARD PAYMENT'),false);assert.equal(JSON.stringify(stored).includes('private-marker'),false);assert.match(document.body.textContent,/23\.01/);
 await click(document.querySelector('[aria-label="Close dialog"]'));assert.match(document.body.textContent,/61\.50/);await click(button('Import expenses'));await fill('#import-source','date,description,amount_usd\n2026-12-01,Shared dinner,23.01');await click(button('Preview expenses'));assert.equal(document.querySelectorAll('.import-row.duplicate').length,1);assert.equal(document.querySelector('[aria-label="Select expense 1"]').disabled,true);assert.equal(saved().entries.length,2);await click(button('Undo batch'));await click(button('Confirm undo'));assert.equal(saved().entries[1].status,'void');assert.equal(saved().entries[0].status,'confirmed');await click(document.querySelector('[aria-label="Close dialog"]'));assert.match(document.body.textContent,/50\.00/);assert.equal(document.body.textContent.includes('61.50'),false);
});

test('changing circle discards unsaved import instead of allowing cross-circle commit',async()=>{
 await mount([circle(),circle({id:'private',name:'Private'})]);await click(button('Import expenses'));await fill('#import-source',`date,description,amount_usd
${today},Private example,1.00`);await click(button('Preview expenses'));await click(document.querySelector('[aria-label="Select expense 1"]'));await click(document.querySelector('.import-confirm input'));await act(async()=>latest.setCircle('private'));assert.equal(document.querySelector('[role="dialog"]'),null);assert.equal(saved().entries.length,0);assert.equal(latest.currentCircle.entries.length,0);await click(button('Import expenses'));assert.equal(document.querySelector('#import-source').value,'');
});

test('permanently private ledger displays spending only, blocks sharing, and separately logs/voids card payments and refunds',async()=>{
 await mount();await click(button('Create private personal ledger'));await fill('#new-name','My private tracking');await submit();assert.equal(latest.currentCircle.personalOnly,true);assert.equal(latest.currentCircle.members.length,1);assert.equal(document.body.textContent.includes('Invite someone'),false);await act(async()=>assert.rejects(latest.addPerson('Do not share'),/owner-only/));await act(async()=>assert.rejects(latest.createInvite('mom'),/owner-only/));
 await click(button('Import expenses'));await fill('#import-source','date,description,amount_usd\n2026-12-01,Personal groceries,31.33');await click(button('Preview expenses'));await click(button('Select all eligible'));await click(document.querySelector('.import-confirm input'));await click(button('Save 1 reviewed expenses'));await click(document.querySelector('[aria-label="Close dialog"]'));assert.match(document.body.textContent,/All tracked spending/);assert.match(document.body.textContent,/31\.33/);assert.equal(document.body.textContent.includes('You owe'),false);assert.equal(latest.currentCircle.entries.length,1);
 await click(button('Log movements'));await fill('#movement-source','date,description,amount_usd,type,direction\n2026-12-01,Example card payment,259.00,card_payment,out\n2026-12-02,Example refund,7.50,refund,in');await click(button('Preview movement CSV'));assert.ok(button('Save 0 reviewed movements').disabled);await click(document.querySelector('[aria-label="Select movement 1"]'));await click(document.querySelector('[aria-label="Select movement 2"]'));assert.ok(button('Save 2 reviewed movements').disabled);await click(document.querySelector('[aria-label="Approve reviewed informational movements"]'));await click(button('Save 2 reviewed movements'));assert.equal(latest.currentCircle.personalMovements.length,2);assert.equal(latest.currentCircle.entries.length,1);await click(document.querySelector('[aria-label="Close dialog"]'));assert.match(document.body.textContent,/259\.00/);assert.match(document.body.textContent,/7\.50/);assert.match(document.body.textContent,/31\.33/);assert.equal(document.body.textContent.includes('You owe'),false);
 await click(button('Log movements'));await fill('#movement-source','date,description,amount_usd,type,direction\n2026-12-01,Example card payment,259.00,card_payment,out');await click(button('Preview movement CSV'));assert.equal(document.querySelector('[aria-label="Select movement 1"]').disabled,true);await click(button('Undo movement batch'));await click(button('Confirm movement undo'));assert.ok(latest.currentCircle.personalMovements.every(m=>m.status==='void'));assert.equal(latest.currentCircle.entries[0].status,'confirmed');await click(document.querySelector('[aria-label="Close dialog"]'));assert.match(document.body.textContent,/31\.33/);assert.equal(document.body.textContent.includes('259.00'),false);
});

test('signed-out visitor sees real sign-in only; stale local data cannot enter app',async()=>{
 await mountAuth();assert.equal(latest.mode,'signed-out');assert.equal(latest.currentCircle,undefined);assert.ok(document.querySelector('#auth-email'));assert.ok(document.body.textContent.includes('Sign in to Tabby'));assert.equal(document.body.textContent.includes('Legacy sample data'),false);assert.equal(typeof latest.enterDemo,'undefined');assert.equal(document.querySelector('.auth-demo-link'),null);assert.equal(document.querySelector('.auth-story .brand').tagName,'DIV');
});

test('unconfigured frontend fails closed and blocks all account actions',async()=>{
 if(root)await act(async()=>root.unmount());localStorage.clear();localStorage.setItem('tabby-demo-v1',JSON.stringify([circle()]));document.body.innerHTML='<div id="app"></div>';root=createRoot(document.getElementById('app'));await act(async()=>root.render(React.createElement(TabbyProvider,null,React.createElement(Probe),React.createElement(App))));assert.equal(latest.mode,'signed-out');assert.equal(latest.circles.length,0);assert.ok(button('Sign in',document.querySelector('form')).disabled);assert.match(document.body.textContent,/temporarily unavailable/);
});

test('unverified and anonymous sessions cannot load private records',async()=>{
 const ctl=await mountAuth({initial:{user:{...session.user,email_confirmed_at:null}}});assert.equal(latest.mode,'signed-out');assert.equal(ctl.loadCalls,0);await emitAuth(ctl,'SIGNED_IN',{user:{...session.user,is_anonymous:true}});assert.equal(ctl.loadCalls,0);assert.equal(latest.circles.length,0);
});

test('sign-in, signup, reset and resend use explicit auth requests without exposing records',async()=>{
 const ctl=await mountAuth();await fill('#auth-email','qa@example.invalid');await fill('#auth-password','incorrect-password');ctl.signInError='Invalid login credentials';await act(async()=>document.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));assert.match(document.body.textContent,/did not match/);assert.equal(ctl.signIns.length,1);assert.equal(ctl.loadCalls,0);await click(button('Create account'));await fill('#auth-name','QA');await fill('#auth-password','fictional-password');await act(async()=>document.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));assert.equal(ctl.signUps.length,1);assert.match(document.body.textContent,/confirmation link/);assert.equal(latest.mode,'signed-out');await click(button('Forgot password?'));ctl.emailError='Error sending recovery email';await act(async()=>document.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));assert.match(document.body.textContent,/email service could not send/);assert.equal(ctl.resets.length,1);assert.equal(ctl.loadCalls,0);await click(button('Back to sign in'));await click(button('Resend confirmation'));ctl.emailError=null;await act(async()=>document.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));assert.equal(ctl.resends.length,1);assert.match(document.body.textContent,/confirmation is pending/);assert.equal(ctl.loadCalls,0);
});
test('sign-in uses auth events only and accepts an invitation once across duplicate events',async()=>{
 const inviteResult=deferred();const ctl=await mountAuth({invite:'a'.repeat(64),accept:()=>inviteResult.promise});
 assert.equal(latest.mode,'signed-out');
 await act(async()=>{await latest.signIn('qa@example.invalid','not-a-real-password');for(const cb of ctl.listeners)cb('TOKEN_REFRESHED',session);});
 assert.equal(ctl.inviteCalls,1,'One invitation exchange even when sign-in and refresh overlap');
 assert.equal(ctl.getSessionCalls,0,'Session event remains the single source of loading');
 await act(async()=>inviteResult.resolve(privateCircle.id));
 assert.equal(latest.mode,'cloud');assert.equal(latest.currentCircle.id,privateCircle.id);assert.equal(sessionStorage.getItem('tabby-invite'),null);
});

test('a delayed private auth load cannot repopulate after signing out',async()=>{
 const loading=deferred();const ctl=await mountAuth({load:()=>loading.promise});await emitAuth(ctl,'SIGNED_IN',session);assert.equal(ctl.loadCalls,1);await emitAuth(ctl,'SIGNED_OUT',null);await act(async()=>loading.resolve([privateCircle]));assert.equal(latest.mode,'signed-out');assert.equal(latest.currentCircle,undefined);assert.equal(document.body.textContent.includes('Private live household'),false);
});
test('a delayed background refresh cannot repopulate live data after sign-out',async()=>{
 let refreshed;const ctl=await mountAuth({initial:session,load:async()=>[privateCircle]});
 assert.equal(latest.mode,'cloud');
 const loading=deferred();ctl.load=()=>loading.promise;
 await act(async()=>{refreshed=latest.refresh();});
 // A refresh is a foreground action; auth sign-out can occur in another tab.
 await emitAuth(ctl,'SIGNED_OUT',null);
 await act(async()=>{loading.resolve([privateCircle]);await refreshed;});
 assert.equal(latest.mode,'signed-out');assert.equal(latest.currentCircle,undefined);
 assert.equal(document.body.textContent.includes('Private live household'),false);
});

test('an expired invitation reports an error while preserving access to existing circles',async()=>{
 const ctl=await mountAuth({invite:'b'.repeat(64),initial:session,accept:async()=>{throw Error('This invitation is expired.');}});
 assert.equal(latest.mode,'cloud');
 assert.equal(latest.currentCircle?.id,privateCircle.id,'A bad invitation must not hide existing account circles');
 assert.match(latest.error||'',/expired/);
 assert.equal(sessionStorage.getItem('tabby-invite'),null,'Discard a failed bearer link so later sessions can load normally');
 assert.equal(ctl.inviteCalls,1);
 await emitAuth(ctl,'TOKEN_REFRESHED',session);
 assert.equal(ctl.inviteCalls,1,'Do not retry a consumed or expired invitation on token refresh');
 assert.equal(latest.currentCircle?.id,privateCircle.id);
});


test('live provider sends no raw source or previews to the cloud and commits only individually approved rows',async()=>{
 const shared={...privateCircle,members:[...privateCircle.members,{id:'second-person',name:'Other QA',userId:'another-fake-user'}]};const ctl=await mountAuth({initial:session,load:async()=>[shared]});assert.equal(latest.mode,'cloud');await click(button('Import expenses'));await fill('#import-source','Date,Memo,Charge,Account\n2026-12-01,Private purchase,-12.00,never-export-marker\n2026-12-01,Shared purchase,-23.01,never-export-marker\n2026-12-01,CREDIT CARD PAYMENT,-50.00,never-export-marker');await click(button('Map a bank CSV’s own columns'));await fill('#map-date','0');await fill('#map-description','1');await fill('#map-amount','2');await fill('#map-date-format','iso');await fill('#map-sign','negative');await click(button('Preview mapped expenses'));assert.equal(ctl.imports.length,0);assert.equal(JSON.stringify(localStorage).includes('never-export-marker'),false);assert.equal(JSON.stringify(sessionStorage).includes('never-export-marker'),false);await click(document.querySelector('[aria-label="Select expense 2"]'));await click(document.querySelector('[aria-label="Expense 2: Other QA"]'));assert.equal(ctl.imports.length,0);await click(document.querySelector('.import-confirm input'));assert.equal(ctl.imports.length,0);await click(button('Save 1 reviewed expenses'));assert.equal(ctl.imports.length,1);const packet=ctl.imports[0];assert.equal(packet.circleId,shared.id);assert.equal(packet.rows.length,1);assert.equal(packet.rows[0].title,'Shared purchase');assert.deepEqual(packet.rows[0].shares,[{personId:'private-person',amount:1151},{personId:'second-person',amount:1150}]);for(const forbidden of ['Private purchase','CREDIT CARD PAYMENT','never-export-marker'])assert.equal(JSON.stringify(packet).includes(forbidden),false);
});


test('AI import supports explicit safe header and generic category suggestions without writing transactions',async()=>{
 const actualCircle={...privateCircle,id:'77100000-0000-4000-8000-000000000001',members:[...privateCircle.members,{id:'second-person',name:'Other QA',userId:'another-fake-user'}]};const ctl=await mountAuth({initial:session,load:async()=>[actualCircle]});ctl.assistantResponse=payload=>payload.kind==='mapping'?{kind:'mapping',mapping:{date:0,description:1,amount:2,vendor:null,category:null},note:'Check sign separately.'}:{kind:'categorize',items:[{index:0,category:'Food & drink'}]};
 await click(button('Import expenses'));await fill('#import-source','Date,Memo,Charge,Account number\n2026-12-01,Private actual merchant,-23.01,not-shared');await click(button('Map a bank CSV’s own columns'));await click(button('Optional Tabby AI help ▼'));await click(button('Column suggestions'));assert.equal(document.querySelector('[aria-label="AI header 4"]').disabled,true);for(let i=1;i<=3;i++)await click(document.querySelector(`[aria-label="AI header ${i}"]`));assert.ok(button('Send one approved AI request').disabled);assert.equal(ctl.assistantRequests.length,0);await click(document.querySelector('[aria-label="Approve sanitized assistant request"]'));assert.equal(ctl.assistantRequests.length,0);await click(button('Send one approved AI request'));assert.equal(ctl.assistantRequests.length,1);assert.deepEqual(ctl.assistantRequests[0].payload,{kind:'mapping',headers:[{index:0,label:'Date'},{index:1,label:'Memo'},{index:2,label:'Charge'}]});assert.equal(JSON.stringify(ctl.assistantRequests).includes('not-shared'),false);assert.equal(ctl.imports.length,0);assert.equal(document.querySelector('#map-date').value,'');await click(button('Use suggested columns'));assert.equal(document.querySelector('#map-date').value,'0');assert.equal(document.querySelector('#map-description').value,'1');assert.equal(document.querySelector('#map-amount').value,'2');assert.equal(document.querySelector('#map-date-format').value,'');assert.equal(document.querySelector('#map-sign').value,'');await fill('#map-date-format','iso');await fill('#map-sign','negative');await click(button('Preview mapped expenses'));
 await click(button('Optional Tabby AI help ▼'));await click(button('Category suggestions'));await click(document.querySelector('[aria-label="AI candidate 1"]'));await fill('[aria-label="Generic description for row 1"]','restaurant');assert.ok(button('Send one approved AI request').disabled);await click(document.querySelector('[aria-label="Approve sanitized assistant request"]'));await click(button('Send one approved AI request'));assert.equal(ctl.assistantRequests.length,2);assert.deepEqual(ctl.assistantRequests[1].payload,{kind:'categorize',items:[{index:0,label:'restaurant'}]});assert.equal(JSON.stringify(ctl.assistantRequests).includes('Private actual merchant'),false);assert.equal(JSON.stringify(ctl.assistantRequests).includes('23.01'),false);assert.equal(ctl.imports.length,0);await click(button('Apply suggested categories to draft'));assert.match(document.querySelector('.import-row').textContent,/Food & drink/);assert.equal(ctl.imports.length,0);assert.equal(document.querySelector('[aria-label="Select expense 1"]').checked,false);
});
