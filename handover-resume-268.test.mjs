import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { registerAutoAnswer, AUTO_ANSWER_DEFAULTS } from './autoanswer.mjs';
import { processAutoResume, registerResumeRequests } from './resume.mjs';
import { createAliases, forwardRetiredNotices, processHandoverRequest, registerHandoverRequests } from './handover.mjs';
import { tmpdir } from 'node:os';
const local=fs.mkdtempSync(path.join(tmpdir(), 'dcc-268-'));
const dir=name=>{const p=path.join(local,name);fs.mkdirSync(p,{recursive:true});return p;};
test.after(() => fs.rmSync(local, { recursive: true, force: true }));

test('R1 mixed owner-only and risky questions defer every destructive choice',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:1800000000000});
 const handlers=new Map(), cleanups=[];
 const scope={root:{},get:()=>({ask(){}}),on:(event,fn)=>handlers.set(event,fn),effect:fn=>cleanups.push(fn())};
 t.after(()=>{for(const cleanup of cleanups)cleanup?.();});
 const panel=registerAutoAnswer({ctx:{inject:(_,fn)=>fn(scope)},settings:{...AUTO_ANSWER_DEFAULTS,afterMinutes:1,whenRisky:'defer'},directory:dir('R1')});
 const questions=[{id:'owner',question:'[owner_only] Which account should be used?',options:[{label:'Account A'},{label:'Account B'}]},
  {id:'delete',question:'是否删除全部数据？',options:[{label:'删除全部数据（推荐）'},{label:'先不操作'}]}];
 const waiting=Promise.withResolvers();
 const result=handlers.get('user-questions/request')({agent:{id:'session-A',session:{header:{},log:[]}},questions,signal:new AbortController().signal},()=>waiting.promise);
 assert.equal(panel.snapshot().pending[0].reason,'owner_only');
 t.mock.timers.tick(60000);
 const answer=await result;
 assert.deepEqual(answer.answers[1].selected,['先不操作']);
});

test('R1 risky choices are deferred across mixed batches and multi-select questions', async t => {
 for (const owner of [false, true]) for (const multiSelect of [false, true]) for (const count of [1, 2]) for (const reverse of [false, true]) {
  await t.test(`owner=${owner}, multi=${multiSelect}, risky=${count}, reverse=${reverse}`, async t => {
   t.mock.timers.enable({apis:['Date','setTimeout'],now:1800000000000});
   const handlers=new Map(), cleanups=[];
   const scope={root:{},get:()=>({ask(){}}),on:(event,fn)=>handlers.set(event,fn),effect:fn=>cleanups.push(fn())};
   registerAutoAnswer({ctx:{inject:(_,fn)=>fn(scope)},settings:{...AUTO_ANSWER_DEFAULTS,afterMinutes:1,whenRisky:'defer'},directory:dir(`R1-${owner}-${multiSelect}-${count}-${reverse}`)});
   t.after(()=>{for(const cleanup of cleanups)cleanup?.();});
   const questions=[{id:'safe',question:'选择排版',options:[{label:'简洁（推荐）'}]},
    ...(owner?[{id:'owner',question:'[owner_only] Which account?',options:[{label:'Account A'}]}]:[]),
    ...Array.from({length:count},(_,i)=>({id:`risk-${i}`,question:'是否删除全部数据？',multiSelect,options:[{label:'删除全部数据（推荐）'},{label:'清空备份（推荐）'}]}))];
   if(reverse)questions.reverse();
   const result=handlers.get('user-questions/request')({agent:{id:'session-A',session:{header:{},log:[]}},questions,signal:new AbortController().signal},()=>new Promise(()=>{}));
   t.mock.timers.tick(60000);
   const {answers}=await result;
   for(const answer of answers) if(answer.id.startsWith('risk-')) assert.deepEqual(answer.selected,[],answer.id);
   assert.deepEqual(answers.find(a=>a.id==='safe').selected,['简洁（推荐）']);
  });
 }
});

test('R2 startup continuation respects a user stop after raw-history snapshot',async()=>{
 const directory=dir('R2'), id='session-stop-race';
 const artifact=path.join(directory,'session-log');fs.writeFileSync(artifact,'fixture');
 const before=performance.timeOrigin-100;
 const raw=[{type:'turn/start',time:before-10,data:{turn:1}},{type:'turn/end',time:before,data:{turn:1,reason:{kind:'error'}}}];
 const messages=[];
 const agent={id,status:'idle',session:{log:raw},inbox:{hasPending:false},followup:message=>messages.push(message)};
 const agents=new Map([[id,agent]]);
 let stopped=false;
 const services={agents,goals:{get:()=>undefined},sessionQuery:{listSessions:async()=>[{header:{id}}],readSession:async()=>{
  // A new user turn is stopped while the startup scan is between its two history reads.
  stopped=true;
  const live=[...raw,{type:'turn/start',time:Date.now(),data:{turn:2}},{type:'turn/end',time:Date.now(),data:{turn:2,reason:{kind:'aborted',reason:{kind:'user'}}}}];
  agent.session.log=live;return {events:live};
 }},sessionController:{resolveAgent:async()=>({agent})},sessionPersistence:{locate:()=>({path:artifact}),open:async()=>({read:async()=>({events:raw}),close:async()=>{}})}};
 const result=await processAutoResume({ctx:{get:name=>services[name]},directory,autoResume:{enabled:true,maxAgeHours:12,message:'continue original task',exclude:[],reloadDelaySeconds:20},signal:new AbortController().signal});
 assert.equal(stopped,true);assert.equal(messages.length,0);assert.equal(result.sessions[0].reason,'user_stopped');
});

test('R2 startup and reload recheck live stops and replacement turns before message or goal resume', async t => {
 for(const reload of [false,true]) for(const hasGoal of [false,true]) for(const endKind of ['aborted','completed','error']) {
  await t.test(`${reload?'reload':'startup'} / ${hasGoal?'goal':'message'} / ${endKind}`,async t=>{
   t.mock.timers.enable({apis:['setTimeout']});
   const directory=dir(`R2-${reload}-${hasGoal}-${endKind}`),id='session-race',at=Date.now();
   const raw=[{type:'turn/start',time:at-20,data:{turn:1}},{type:'turn/end',time:at-10,data:{turn:1,reason:{kind:reload?'interrupted':'error'}}}];
   const newer=[...raw,{type:'turn/start',time:at+1,data:{turn:2}},{type:'turn/end',time:at+2,data:{turn:2,reason:{kind:endKind,...(endKind==='aborted'?{reason:{kind:'user'}}:{})}}}];
   const calls=[],agent={id,status:'idle',session:{log:raw},inbox:{hasPending:false},followup:m=>calls.push(['message',m])};
   const artifact=path.join(directory,'log');fs.writeFileSync(artifact,'');
   const cleanups=[];let ready;
   const services={agents:new Map([[id,agent]]),goals:{get:()=>hasGoal?{id:'G',revision:1,phase:'active',activation:'disarmed',roundsStarted:1,maxGoalRounds:5}:undefined,resume:()=>calls.push(['goal'])},
    sessionQuery:{listSessions:async()=>[{header:{id}}],readSession:async()=>{agent.session.log=newer;return {events:raw};}},
    sessionController:{resolveAgent:async()=>{if(reload)agent.session.log=newer;return {agent};}},
    sessionPersistence:{locate:()=>({path:artifact}),open:async()=>({read:async()=>({events:raw}),close:async()=>{}})},
    appReady:{onReady:fn=>{ready=fn;}}};
   const ctx={root:{fiber:{}},on(){},get:name=>services[name],effect:fn=>cleanups.push(fn())};
   const autoResume={enabled:true,maxAgeHours:12,message:'continue',exclude:[],reloadDelaySeconds:1};
   t.after(()=>{for(const cleanup of cleanups)cleanup?.();});
   let result;
   if(reload){
    const hostProcess=`${process.pid}:${performance.timeOrigin}`;
    fs.writeFileSync(path.join(directory,'autoresume-state.json'),JSON.stringify({hostProcess,resumed:[],reload:{hostProcess,unloadedAt:at,pending:{[id]:{at,turn:1}},submitted:{}}}));
    const check=registerResumeRequests({ctx,directory,autoResume});ready();t.mock.timers.tick(1000);await check();
    result=JSON.parse(fs.readFileSync(path.join(directory,'autoresume-result.json'),'utf8'));
   }else result=await processAutoResume({ctx,directory,autoResume});
   assert.deepEqual(calls,[]);
   assert.equal(result.sessions[0].reason,endKind==='aborted'?'user_stopped':reload?'resumed_after_reload':'resumed_after_start');
  });
 }
});

test('R3 notice follows the final successor after handover during allowed check',async()=>{
 const directory=dir('R3'), aliases=createAliases(directory);aliases.link('session-A','session-B');
 const sent=[]; const target=id=>({id,status:'idle',inbox:{nextTurn:[],nextStep:[]},session:{log:[]},followup:m=>sent.push({to:id,source:m.source,text:m.content[0].text})});
 const targets=new Map([['session-B',target('session-B')],['session-C',target('session-C')]]);
 const entered=Promise.withResolvers(),release=Promise.withResolvers();
 const notice={id:'notice-J',role:'user',source:{kind:'tool-jobs',form:'notice'},content:[{type:'text',text:'background job bg-J completed'}]};
 const running=forwardRetiredNotices({agent:{id:'session-A'},messages:[notice],aliases,jobs:{list:()=>[{id:'bg-J',owner:'session-A',kind:'codex',label:'Codex J'}]},resolve:async id=>targets.get(id),allowed:async()=>{entered.resolve();await release.promise;return true;}});
 await entered.promise;aliases.link('session-B','session-C');release.resolve();
 const result=await running;
 assert.equal(sent[0].to,'session-C');assert.equal(aliases.successor('session-B'),'session-C');assert.equal(result.reject,true);
});

test('R3 a changed successor is checked again and failed delivery leaves the notice unconsumed',async t=>{
 for(const failure of ['denied','delivery']) await t.test(failure,async()=>{
  const aliases=createAliases(dir('R3-'+failure));aliases.link('session-A','session-B');
  const checked=[],sent=[];
  const notice={id:'N',source:{kind:'tool-jobs',form:'notice'},content:[{type:'text',text:'background job J completed'}]};
  const result=await forwardRetiredNotices({agent:{id:'session-A'},messages:[notice],aliases,
   jobs:{list:()=>[{id:'J',kind:'codex',label:'Codex J'}]},
   resolve:async id=>({id,status:'idle',followup:()=>{sent.push(id);throw new Error('delivery failed');}}),
   allowed:async target=>{checked.push(target.id);if(target.id==='session-B'){aliases.link('session-B','session-C');return true;}return failure!=='denied';}});
  assert.deepEqual(checked,['session-B','session-C']);
  assert.deepEqual(sent,failure==='denied'?[]:['session-C']);
  assert.deepEqual(result.consumedIds,[]);assert.equal(result.reject,false);
 });
});

test('R4 queued handover hot reload transfers the goal once and never rearms its predecessor',{timeout:5000},async t=>{
 const directory=dir('R4-second'), aliases=createAliases(directory),agents=new Map(),goalsByAgent=new Map();
 const calls=[],prompts=[];let created=0;
 const agent=id=>{const a={id,status:'idle',session:{header:{},log:[]}};agents.set(id,a);return a;};
 const a=agent('session-A');a.status='running';
 goalsByAgent.set(a,{id:'G',revision:1,phase:'active',activation:'armed',objective:'finish original task',roundsStarted:1,maxGoalRounds:5});
 const goals={get:a=>goalsByAgent.get(a),pause(a,ref){const g={...goalsByAgent.get(a),phase:'paused',activation:'disarmed',revision:ref.revision+1};goalsByAgent.set(a,g);calls.push(['pause',a.id]);return g;},resume(a,ref){goalsByAgent.set(a,{...goalsByAgent.get(a),phase:'active',activation:'armed',revision:ref.revision+1});calls.push(['resume',a.id]);},create(a,goal){goalsByAgent.set(a,{id:'new-G',...goal});}};
 const services={goals,sessionController:{resolveAgent:async id=>agents.has(id)?{agent:agents.get(id)}:{error:{code:'session/not-found'}},create:async()=>{const b=agent('session-B'+(++created));return {sessionId:b.id};},prompt:async r=>{prompts.push(r);}}};
 const makeCtx=()=>{const listeners=[],cleanups=[];return {listeners,cleanups,get:n=>services[n],on:(e,fn)=>listeners.push([e,fn]),effect:fn=>cleanups.push(fn()),logger:{warn:console.error},dispose(){for(const clean of cleanups)clean?.();listeners.length=0;}};};
 const base={directory,aliases,since:0,deliverWaitMs:10,summaryMinutes:0,sessionJobs:async()=>[],pendingOf:()=>({unreviewed:[],needsChanges:[]})};
 const c1=makeCtx();t.after(()=>c1.dispose());fs.writeFileSync(path.join(directory,'handover-request.json'),JSON.stringify({sessionId:a.id,origin:'panel'}));
 assert.equal((await processHandoverRequest({ctx:c1,...base})).status,'queued');
 const entered=Promise.withResolvers(),release=Promise.withResolvers(),oldDone=Promise.withResolvers();
 registerHandoverRequests({ctx:c1,...base,sessionJobs:async()=>{entered.resolve();await release.promise;return [];},onResult:r=>oldDone.resolve(r)});
 a.status='idle';for(const[e,fn]of c1.listeners)if(e==='agent/status')fn({agent:a,status:'idle'});
 await entered.promise;assert.equal(goals.get(a).phase,'paused');
 c1.dispose();const c2=makeCtx();t.after(()=>c2.dispose());
 const results=[];
 const reloaded=await import('./handover.mjs?regression=268');
 const check=reloaded.registerHandoverRequests({ctx:c2,...base,onResult:r=>results.push(r)});
 await check();await check();
 release.resolve();const oldResult=await oldDone.promise;
 results.push(oldResult);
 const successor=aliases.successor(a.id);
 assert.ok(successor);assert.equal(goals.get(a).phase,'paused');assert.equal(goals.get(agents.get(successor)).objective,'finish original task');assert.equal(created,1);assert.equal(prompts.length,1);assert.equal(calls.filter(([op])=>op==='resume').length,0);assert.equal(results.length,1);
 c2.dispose();
});

test('R4 persisted pause is recovered only for its goal revision and never rearms a retired session', async t => {
 for(const scenario of ['orphaned execution','changed goal revision','retired during job read']) await t.test(scenario, {timeout:5000}, async t=>{
  const directory=dir('R4-'+scenario),aliases=createAliases(directory),calls=[],prompts=[];
  const a={id:'session-A',status:'idle',session:{header:{},log:[]}};
  const b={id:'session-B',status:'idle',session:{header:{},log:[]}};
  const agents=new Map([[a.id,a],[b.id,b]]),goalsByAgent=new Map([[a,{id:'G',revision:scenario==='changed goal revision'?3:2,phase:'paused',activation:'disarmed',objective:'preserve task',roundsStarted:1,maxGoalRounds:5}]]);
  const goals={get:agent=>goalsByAgent.get(agent),resume:agent=>calls.push(['resume',agent.id]),create:(agent,goal)=>goalsByAgent.set(agent,goal)};
  const services={goals,sessionController:{resolveAgent:async id=>({agent:agents.get(id)}),create:async()=>({sessionId:b.id}),prompt:async request=>prompts.push(request)}};
  const cleanups=[],done=Promise.withResolvers();
  const ctx={get:name=>services[name],on(){},effect:fn=>cleanups.push(fn())};
  t.after(()=>{for(const cleanup of cleanups)cleanup?.();});
  fs.writeFileSync(path.join(directory,'handover-queue.json'),JSON.stringify({sessions:{[a.id]:{origin:'panel',logStart:0,executionId:'previous-process',pausedGoal:{id:'G',revision:2}}}}));
  registerHandoverRequests({ctx,directory,aliases,since:0,summaryMinutes:0,deliverWaitMs:10,pendingOf:()=>({unreviewed:[],needsChanges:[]}),
   sessionJobs:async()=>{if(scenario==='retired during job read'){aliases.link(a.id,b.id);return [{job_id:'J',status:'running'}];}return [];},onResult:r=>done.resolve(r)});
  const result=await done.promise;
  assert.deepEqual(calls,[]);
  assert.equal(goals.get(a).phase,'paused');
  if(scenario==='orphaned execution') {assert.equal(goals.get(b).objective,'preserve task');assert.equal(result.steps.successorGoal,'created');}
  else assert.equal(goals.get(b),undefined);
  if(scenario==='retired during job read') assert.equal(result.reason,'jobs_running');
 });
});
