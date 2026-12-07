import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { PiRunManager, startBatch } from '../lib/run-manager.mjs';
import { pidAlive } from '../lib/bridge.mjs';

function fixture(t,body,opts={}){
  const dir=mkdtempSync(join(tmpdir(),'pi-run-')),bin=join(dir,'pi.cjs');writeFileSync(bin,'#!/usr/bin/env node\n'+body,{mode:0o755});
  const m=new PiRunManager({stateDir:dir,piBin:bin,watchdogIntervalMs:30,killGraceMs:100,...opts});
  t.after(async()=>{await m.shutdown();rmSync(dir,{recursive:true,force:true});});
  return {dir,m,start:p=>m.startRun({cwd:dir,prompt:'-inspect',role:'explore_fast',...p})};
}
async function until(f){const end=Date.now()+6000;while(Date.now()<end){if(await f())return;await sleep(20);}assert.fail('Condition did not become true');}
test('argv, prompt and authoritative assistant text survive a provider fallback',async t=>{
  const {dir,m,start}=fixture(t,`const fs=require('fs');const args=process.argv.slice(2);fs.appendFileSync('args',JSON.stringify(args)+'\\n');
    if(args.includes('missing')){console.error('Model not found');process.exit(1)}
    console.log(JSON.stringify({type:'turn_start'}));console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Verdict: pass\\n/tmp/demo.webp'}]}}));`);
  m.roleRegistry.upsert({id:'accept_mobile',model:'missing',fallbackModel:'alternate:high',thinking:'medium'});
  const {completion}=start({role:'accept_mobile',deviceSerial:'dev-1',whitelist:['README.md'],extraSystemPrompt:'Extra rules.'});const r=await completion;
  assert.equal(r.status,'completed');assert.equal(r.turnCount,1);assert.equal(r.fallbackUsed,'alternate:high');assert.deepEqual(r.screenshotPaths,['/tmp/demo.webp']);assert.equal(readFileSync(r.resultPath,'utf8'),'Verdict: pass\n/tmp/demo.webp');
  const [first,last]=readFileSync(join(dir,'args'),'utf8').trim().split('\n').map(JSON.parse);assert(first.includes('--session-id'));assert.equal(first.at(-2),'--');assert.match(first.at(-1),/^-inspect[\s\S]*README.md[\s\S]*dev-1/);assert(first.includes('--thinking'));assert(!last.includes('--thinking'));assert.match(last[last.indexOf('--append-system-prompt')+1],/Extra rules/);assert(!last[last.indexOf('--exclude-tools')+1].includes('bash'));
  assert.match(readFileSync(r.eventsPath,'utf8'),/bridge_fallback/);assert.equal(m.getRunDetail(r.runId).promptText,first.at(-1));
});
test('timeout and abort only stop waiting; idle recovers on the next event',async t=>{
  const {m,start}=fixture(t,`console.log('{"type":"turn_start"}');setTimeout(()=>console.log('{"type":"agent_settled"}'),450);setTimeout(()=>{},550)`,{inspectTree:async()=>({alive:true,rootCpu:0,descendantCpu:0,totalCpu:0,childCount:0,activeChildren:[],childrenArgs:[],externalBuildDaemons:[]})});
  const states=[];m.on('change',r=>states.push(r.health));const {run,completion}=start({idleTimeoutSec:.12});
  assert.equal((await m.waitForRun(run.runId,10)).status,'running');assert.equal((await m.waitForRun(run.runId,5000,AbortSignal.timeout(30))).status,'running');
  assert.equal((await completion).status,'completed');const i=states.indexOf('stalled');assert(i>=0 && states.slice(i+1).includes('healthy'));
});
test('busy child is not stalled; cancellation kills descendants and releases the shared device',async t=>{
  const {dir,m,start}=fixture(t,`const c=require('child_process').spawn(process.execPath,['-e','while(true){}'],{stdio:'ignore'});require('fs').writeFileSync('child',String(c.pid));setInterval(()=>{},1000)`);
  assert.throws(()=>start({role:'accept_mobile'}),/deviceSerial/);
  const p={role:'accept_mobile',deviceSerial:'phone',idleTimeoutSec:.1}, {run}=start(p);
  assert.throws(()=>new PiRunManager({stateDir:dir}).startRun({...p,cwd:dir,prompt:'other'}),e=>e.status===409);
  await until(()=>m.getRun(run.runId).health==='busy_child');const child=Number(readFileSync(join(dir,'child'),'utf8'));
  assert.equal((await m.cancelRun(run.runId)).status,'cancelled');await until(()=>!pidAlive(child));
  const second=start(p);await m.cancelRun(second.run.runId);assert.equal(m.clearHistory(),2);
});
test('hard deadline kills a process group even if its leader exited leaving an open pipe',async t=>{
  const {dir,start}=fixture(t,`const c=require('child_process').spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:['ignore',1,2]});require('fs').writeFileSync('child',String(c.pid));process.exit(0)`);
  const r=await start({hardTimeoutSec:.9}).completion;assert.equal(r.status,'failed');assert.equal(r.error,'Hard timeout exceeded');await until(()=>existsSync(join(dir,'child')) && !pidAlive(Number(readFileSync(join(dir,'child'),'utf8'))));
});
test('dead owner reconciles stale history; provider errors after a tool never retry',async t=>{
  const {dir,m,start}=fixture(t,`console.log(JSON.stringify({type:'tool_execution_start',toolName:'read',toolCallId:'a'}));console.error('429 rate limit');process.exitCode=1`);
  m.roleRegistry.upsert({id:'explore_fast',fallbackModel:'another'});const r=await start({}).completion;assert.equal(r.status,'failed');assert(!r.fallbackUsed);
  mkdirSync(join(dir,'runs','old'));writeFileSync(join(dir,'runs','old','meta.json'),JSON.stringify({runId:'old',status:'running',pid:2147483647}));
  assert.equal(new PiRunManager({stateDir:dir}).getRun('old').error,'Previous bridge process exited');
});
test('startBatch pre-validates all tasks, rolls back on conflict, and strips NODE_USE_ENV_PROXY=0',async t=>{
  const prevProxy = process.env.NODE_USE_ENV_PROXY;
  process.env.NODE_USE_ENV_PROXY = '0';
  t.after(()=>{ if (prevProxy === undefined) delete process.env.NODE_USE_ENV_PROXY; else process.env.NODE_USE_ENV_PROXY = prevProxy; });
  const {dir,m}=fixture(t,`require('fs').writeFileSync('env-val', String(process.env.NODE_USE_ENV_PROXY));
    if (process.argv.at(-1).includes('hold')) { setInterval(()=>{}, 1000); }
    else { console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'ok'}]}})); }`);
  // Invalid second task must fail before starting the first
  assert.throws(()=>startBatch(m,{cwd:dir,tasks:[{role:'explore_fast',prompt:'one'},{role:'nonexistent_role',prompt:'two'}]}),/Unknown role/);
  assert.equal(m.listRuns().length,0);
  // Pre-existing device lock conflict on second task rolls back first task cleanly
  const held=m.startRun({role:'accept_mobile',cwd:dir,prompt:'hold',deviceSerial:'dev-busy'});
  assert.throws(()=>startBatch(m,{cwd:dir,tasks:[{role:'explore_fast',prompt:'first'},{role:'accept_mobile',prompt:'second',deviceSerial:'dev-busy'}]}),e=>e.status===409);
  await until(()=>existsSync(join(dir,'env-val')) && readFileSync(join(dir,'env-val'),'utf8').length>0);
  assert.equal((await m.cancelRun(held.run.runId)).status,'cancelled');
  // Verify NODE_USE_ENV_PROXY=0 was stripped from child env
  assert.equal(readFileSync(join(dir,'env-val'),'utf8'),'undefined');
});
test('changedFiles reports only files added or modified during the Pi run, ignoring pre-existing dirty files',async t=>{
  const { execFileSync } = await import('node:child_process');
  const {dir,m}=fixture(t,`require('fs').writeFileSync('created-by-pi.txt','hello'); console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'done'}]}}));`);
  const repo=join(dir,'repo'); mkdirSync(repo);
  execFileSync('git',['init','-q'],{cwd:repo});
  writeFileSync(join(repo,'preexisting-dirty.txt'),'before');
  const r=await m.startRun({role:'implement_logic',cwd:repo,prompt:'create file'}).completion;
  assert.equal(r.status,'completed');
  assert.deepEqual(r.changedFiles,['created-by-pi.txt']);
});
test('resumeRunId inherits role, cwd, sessionId, deviceSerial, model and rejects active, ephemeral, or mismatched-cwd runs',async t=>{
  const {dir,m}=fixture(t,`const fs=require('fs');const args=process.argv.slice(2);
    fs.appendFileSync('argv.log', JSON.stringify(args)+'\\n');
    if (args.at(-1).includes('stay-open')) { setInterval(()=>{}, 1000); }
    else {
      const sid = args.includes('--session-id') ? args[args.indexOf('--session-id')+1] : 'ephemeral-in-memory-id';
      console.log(JSON.stringify({type:'session',version:3,id:sid,cwd:process.cwd()}));
      console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'sid='+sid}]}}));
    }`);
  // Ephemeral run MUST keep sessionId=null even when Pi emits a session header event, and must pass --no-mcp
  const eph=await m.startRun({role:'explore_fast',cwd:dir,prompt:'one-shot'}).completion;
  assert.equal(eph.sessionId,null);
  assert.throws(()=>m.startRun({resumeRunId:eph.runId,prompt:'again'}),/no persistent sessionId/);
  const firstArgv=JSON.parse(readFileSync(join(dir,'argv.log'),'utf8').trim().split('\n')[0]);
  assert(firstArgv.includes('--no-mcp'));
  assert(firstArgv[firstArgv.indexOf('--exclude-tools')+1].includes('mcp__*'));

  // Persistent run can be resumed with only resumeRunId + prompt (and accept_mobile does NOT disable MCP)
  const first=await m.startRun({role:'accept_mobile',cwd:dir,prompt:'wave 1',deviceSerial:'emu-7',model:'test/model-a',thinking:'high'}).completion;
  assert.equal(first.status,'completed');
  assert.ok(first.sessionId);
  const acceptArgv=JSON.parse(readFileSync(join(dir,'argv.log'),'utf8').trim().split('\n')[1]);
  assert(!acceptArgv.includes('--no-mcp'));
  const second=await m.startRun({resumeRunId:first.runId,prompt:'wave 2'}).completion;
  assert.equal(second.status,'completed');
  assert.equal(second.role,'accept_mobile');
  assert.equal(second.sessionId,first.sessionId);
  assert.equal(second.deviceSerial,'emu-7');
  assert.equal(second.model,'test/model-a');
  assert.equal(second.resumedFrom,first.runId);
  assert.equal(readFileSync(second.resultPath,'utf8'),'sid='+first.sessionId);

  // Resuming with a different cwd (e.g. another worktree) is rejected clearly
  const otherDir=join(dir,'other-wt'); mkdirSync(otherDir);
  assert.throws(()=>m.startRun({resumeRunId:first.runId,cwd:otherDir,prompt:'wrong wt'}),/Cannot change cwd/);

  // Active run cannot be resumed concurrently
  const running=m.startRun({role:'implement_logic',cwd:dir,prompt:'stay-open'});
  assert.throws(()=>m.startRun({resumeRunId:running.run.runId,prompt:'overlap'}),e=>e.status===409);
  await m.cancelRun(running.run.runId);
});
test('dead owner reconciliation kills orphaned child pid and clears stale device lock',async t=>{
  const {dir}=fixture(t,'');
  const killed=[];
  const { createHash } = await import('node:crypto');
  const lockPath=join(dir,'device-'+createHash('sha256').update('emu-dead').digest('hex'));
  writeFileSync(lockPath,JSON.stringify({pid:2147483647,runId:'orphan-run'}));
  mkdirSync(join(dir,'runs','orphan-run'),{recursive:true});
  writeFileSync(join(dir,'runs','orphan-run','meta.json'),JSON.stringify({runId:'orphan-run',status:'running',ownerPid:2147483647,pid:process.pid,deviceSerial:'emu-dead',startedAt:Date.now()}));
  const m2=new PiRunManager({stateDir:dir,killTree:async(pid)=>{killed.push(pid);}});
  t.after(()=>m2.shutdown());
  assert.equal(m2.getRun('orphan-run').status,'failed');
  assert.deepEqual(killed,[process.pid]);
  assert.throws(()=>readFileSync(lockPath),{code:'ENOENT'});
});
test('watchdog treats external build/daemon commands as busy_child instead of false stalled',async t=>{
  const gradleTree = async () => ({
    alive: true, rootCpu: 0.1, descendantCpu: 0, totalCpu: 0.1, childCount: 3,
    activeChildren: [], childrenArgs: ['sh -c ./gradlew :shared:jvmTest > /tmp/build.log 2>&1'],
    externalBuildDaemons: [{ pid: 99999, cpu: 145.2, command: 'GradleDaemon' }],
  });
  const {m: mBuild, start: startBuild} = fixture(t,
    `console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'b1',toolName:'bash',args:{command:'./gradlew :shared:jvmTest > /tmp/build.log 2>&1'}})); setInterval(()=>{}, 1000);`,
    { inspectTree: gradleTree });
  const { run: buildRun } = startBuild({ role: 'implement_logic', idleTimeoutSec: 0.08 });
  await until(() => mBuild.getRun(buildRun.runId).health === 'busy_child');
  assert.equal(mBuild.getRun(buildRun.runId).processTree?.buildGrace, true);
  await mBuild.cancelRun(buildRun.runId);

  // Non-build stalled command (e.g. hung adb logcat with 0% CPU and no daemon) still triggers stalled
  const deadAdbTree = async () => ({
    alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 1,
    activeChildren: [], childrenArgs: ['adb -s emulator-5554 logcat -d'],
    externalBuildDaemons: [],
  });
  const {m: mAdb, start: startAdb} = fixture(t,
    `console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'a1',toolName:'bash',args:{command:'adb -s emulator-5554 logcat -d'}})); setInterval(()=>{}, 1000);`,
    { inspectTree: deadAdbTree });
  const { run: adbRun } = startAdb({ role: 'implement_logic', idleTimeoutSec: 0.08 });
  await until(() => mAdb.getRun(adbRun.runId).health === 'stalled');
  await mAdb.cancelRun(adbRun.runId);
});
