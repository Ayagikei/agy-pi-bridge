import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PiRunManager, evaluateWatchdogSample, matchDaemonBuildFamilies, resolveEffectiveIdleTimeoutSec, resolveEffectiveThinking, spawnDetachedRun, startAndWait, startBatch, startBatchAsync } from '../lib/run-manager.mjs';
import { inspectProcessTree, isSharedDaemonCommand, killProcessTree } from '../lib/process-tree.mjs';
import { pidAlive } from '../lib/bridge.mjs';
const agyPiCli = fileURLToPath(new URL('../bin/agy-pi.mjs', import.meta.url));

function fixture(t,body,opts={}){
  const dir=mkdtempSync(join(tmpdir(),'pi-run-')),bin=join(dir,'pi.cjs');writeFileSync(bin,'#!/usr/bin/env node\n'+body,{mode:0o755});
  const m=new PiRunManager({stateDir:dir,piBin:bin,watchdogIntervalMs:30,killGraceMs:100,...opts});
  t.after(async()=>{await m.shutdown();rmSync(dir,{recursive:true,force:true});});
  return {dir,m,start:p=>m.startRun({cwd:dir,prompt:'-inspect',role:'explore_fast',...p})};
}
async function until(f,timeoutMs=6000){const end=Date.now()+timeoutMs;while(Date.now()<end){if(await f())return;await sleep(20);}assert.fail('Condition did not become true');}
test('argv, prompt and authoritative assistant text survive a provider fallback',async t=>{
  const {dir,m,start}=fixture(t,`const fs=require('fs');const path=require('path');const args=process.argv.slice(2);fs.appendFileSync('args',JSON.stringify(args)+'\\n');
    if(args.includes('missing')){console.error('Model not found');process.exit(1)}
    const shot=path.join(process.cwd(),'demo.webp');fs.writeFileSync(shot,'fake-webp');
    console.log(JSON.stringify({type:'turn_start'}));console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Verdict: pass\\n'+shot+'\\n/tmp/does-not-exist-999.png\\n\`.subject.webp\`'}]}}));`);
  m.roleRegistry.upsert({id:'accept_mobile',model:'missing',fallbackModel:'alternate:high',thinking:'medium'});
  const {completion}=start({role:'accept_mobile',deviceSerial:'dev-1',whitelist:['README.md'],extraSystemPrompt:'Extra rules.'});const r=await completion;
  const expectedShot=join(realpathSync(dir),'demo.webp');
  assert.equal(r.status,'completed');assert.equal(r.turnCount,1);assert.equal(r.fallbackUsed,'alternate:high');assert.deepEqual(r.screenshotPaths,[expectedShot]);assert.match(readFileSync(r.resultPath,'utf8'),/^Verdict: pass/);
  const [first,last]=readFileSync(join(dir,'args'),'utf8').trim().split('\n').map(JSON.parse);assert(first.includes('--session-id'));assert.equal(first.at(-2),'--');assert.match(first.at(-1),/^-inspect[\s\S]*README.md[\s\S]*dev-1/);assert(first.includes('--thinking'));assert(!last.includes('--thinking'));assert.match(last[last.indexOf('--append-system-prompt')+1],/Extra rules/);assert(!last[last.indexOf('--exclude-tools')+1].includes('bash'));
  assert.match(readFileSync(r.eventsPath,'utf8'),/bridge_fallback/);assert.equal(m.getRunDetail(r.runId).promptText,first.at(-1));
});
test('persistent effort is run-only; resume, fallback, and ordinary jobs use native levels',async t=>{
  const {dir,m,start}=fixture(t,`const args=process.argv.slice(2);
    require('fs').appendFileSync('args',JSON.stringify(args)+'\\n');
    if(args.includes('--persistent') && args.at(-1).startsWith('quota')){console.error('429 rate limit');process.exit(1)}
    console.log('{"type":"agent_settled"}');`);
  const role='review_deep',model='openai/gpt-6.3-astra',thinking='persistent';
  m.roleRegistry.upsert({id:role,model,thinking:'high',fallbackModel:'grok-cli/grok-4.7'});
  assert.throws(()=>m.roleRegistry.upsert({id:role,thinking}),/Invalid thinking/);
  assert.throws(()=>start({role,model:'openai/gpt-6-luna',thinking}),/gpt-6.3-astra/);
  const params={role,thinking,cwd:dir,prompt:'inspect'};
  const {run,waitCommand}=await startAndWait(m,params);
  assert.equal(run.status,'running');assert.match(waitCommand,/--timeout 600\b/);
  assert.equal(run.hardTimeoutSec,86400);assert.equal(run.idleTimeoutSec,600);
  assert.deepEqual(m.validateRunParams({...params,hardTimeoutSec:20,idleTimeoutSec:5,softTimeoutSec:10}).limits,{hardTimeoutSec:20,idleTimeoutSec:5,softTimeoutSec:10});
  await m.waitForRun(run.runId);
  const resumed=await start({resumeRunId:run.runId,role}).completion;
  assert.equal(resumed.sessionId,run.sessionId);assert.equal(resumed.thinking,'high');assert.equal(resumed.hardTimeoutSec,1800);
  await start({resumeRunId:run.runId,role,thinking}).completion;
  const fallback=await start({role,thinking,prompt:'quota'}).completion;
  assert.equal(fallback.fallbackUsed,'grok-cli/grok-4.7');assert.equal(fallback.thinking,'high');
  const launches=readFileSync(join(dir,'args'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(launches.map(a=>a.includes('--persistent')),[true,false,true,true,false]);
  assert.deepEqual(launches.map(a=>a.includes('--thinking')?a[a.indexOf('--thinking')+1]:null),[null,'high',null,null,'high']);
});
test('Codex Fast is opt-in and follows the provider on each launch',async t=>{
  const {dir,m,start}=fixture(t,`const args=process.argv.slice(2);
    require('fs').appendFileSync('args',JSON.stringify(args)+'\\n');
    if(args.some(a=>a.includes('/missing'))){console.error('Model not found');process.exit(1)}
    console.log('{"type":"agent_settled"}');`);
  const id='explore_fast',model='openai/test-model';
  await start({model}).completion;
  assert.throws(()=>m.roleRegistry.upsert({id,codexFastMode:'invalid'}),/Invalid codexFastMode/);
  m.roleRegistry.upsert({id,model,codexFastMode:'on',fallbackModel:'other/fallback-model'});
  await start({}).completion;
  await start({model:'openai-codex/missing'}).completion;
  await start({model:' OpenAI/Mixed-Case '}).completion;
  await start({model:'OPENAI-CODEX/Upper-Case'}).completion;
  await start({model:'openai-extra/test-model'}).completion;
  await start({model:''}).completion;
  await start({model:'custom/openai/test-model'}).completion;
  m.roleRegistry.upsert({id,model:'other/missing',codexFastMode:'on',fallbackModel:'openai/test-fallback'});
  await start({}).completion;
  m.roleRegistry.upsert({id,model,codexFastMode:'off',fallbackModel:'other/fallback-model'});
  await start({}).completion;
  await start({model:' OpenAI-Codex/Test-Model '}).completion;
  await start({model:'other/fallback-model'}).completion;
  m.roleRegistry.upsert({id,codexFastMode:'inherit'});
  await start({}).completion;
  const launches=readFileSync(join(dir,'args'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(launches.map(args=>{
    const index=args.indexOf('--service-tier');
    return index<0 ? null : args[index+1];
  }),[
    null,
    'openai:priority',
    'openai-codex:priority', null,
    'openai:priority',
    'openai-codex:priority',
    null,
    null,
    null,
    null, 'openai:priority',
    'off',
    'off',
    null,
    null,
  ]);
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
test('dead owner reconciliation kills orphaned child pid and holds reclaiming locks until teardown completes',async t=>{
  const {dir}=fixture(t,'');
  const killed=[];
  const { createHash } = await import('node:crypto');
  const lockPath=join(dir,'device-'+createHash('sha256').update('emu-dead').digest('hex'));
  const sessLockPath=join(dir,'session-'+createHash('sha256').update('sess-orphan').digest('hex'));
  writeFileSync(lockPath,JSON.stringify({pid:2147483647,runId:'orphan-run'}));
  writeFileSync(sessLockPath,JSON.stringify({pid:2147483647,runId:'orphan-run'}));
  mkdirSync(join(dir,'runs','orphan-run'),{recursive:true});
  writeFileSync(join(dir,'runs','orphan-run','meta.json'),JSON.stringify({runId:'orphan-run',status:'running',ownerPid:2147483647,pid:process.pid,deviceSerial:'emu-dead',sessionId:'sess-orphan',lastProgress:'60% — Mobile QA',partialText:'Checked step 3',startedAt:Date.now()-5000}));
  let finishKill;
  const killGate=new Promise(r=>{ finishKill=r; });
  const m2=new PiRunManager({stateDir:dir,killTree:async(pid,pgid,opts)=>{killed.push({pid,pgid,opts}); await killGate;}});
  t.after(()=>{ finishKill?.(); return m2.shutdown(); });
  const dead=m2.getRun('orphan-run');
  assert.equal(dead.status,'failed');
  assert.equal(killed.length,1);
  assert.equal(killed[0].pid,process.pid);
  assert.equal(killed[0].opts?.runId,'orphan-run');
  assert.equal(killed[0].opts?.verifyPidOwner,true);
  // Locks stay held under reclaiming token AND meta.json remains running on disk until killTree finishes
  assert.match(JSON.parse(readFileSync(lockPath,'utf8')).runId,/^reclaiming:orphan-run:/);
  assert.match(JSON.parse(readFileSync(sessLockPath,'utf8')).runId,/^reclaiming:orphan-run:/);
  assert.equal(JSON.parse(readFileSync(join(dir,'runs','orphan-run','meta.json'),'utf8')).status,'running','meta.json must remain recoverable on disk until killTree completes');
  assert.equal(m2.clearHistory(),0,'clearHistory must not delete a run whose on-disk meta.json is still reconciling');
  assert.equal(existsSync(join(dir,'runs','orphan-run','meta.json')),true);
  assert.throws(()=>m2.startRun({role:'accept_mobile',cwd:dir,prompt:'collide',deviceSerial:'emu-dead'}),e=>e.status===409);
  assert.throws(()=>m2.startRun({role:'review_deep',cwd:dir,prompt:'collide',sessionId:'sess-orphan'}),e=>e.status===409);
  finishKill();
  await m2.waitForReconciliations();
  assert.equal(existsSync(lockPath),false);
  assert.equal(existsSync(sessLockPath),false);
  assert.equal(JSON.parse(readFileSync(join(dir,'runs','orphan-run','meta.json'),'utf8')).status,'failed');
  const deadMd=readFileSync(join(dir,'runs','orphan-run','result.md'),'utf8');
  assert.match(deadMd,/# Run interrupted \(failed\): Previous bridge process exited/);
  assert.match(deadMd,/resumeRunId="orphan-run"/);
  assert.match(deadMd,/60% — Mobile QA/);
  assert.match(deadMd,/Checked step 3/);
  assert.match(dead.excerpt,/Previous bridge process exited/);

  // Detached owner (--own-run) waits for interrupted reconciliation, kills dead run's tagged orphan, and acquires the lock cleanly
  if (process.platform !== 'win32') {
    const { spawn } = await import('node:child_process');
    const dirDet = mkdtempSync(join(tmpdir(), 'pi-det-reconcile-'));
    const piBinDet = join(dirDet, 'pi.cjs');
    writeFileSync(piBinDet, '#!/usr/bin/env node\nconsole.log(JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"stop",content:[{type:"text",text:"recovered-ok"}]}}));\n', { mode: 0o755 });
    const orphanTag = 'orphan-interrupted-1';
    const taggedOrphan = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], {
      detached: true, stdio: 'ignore', env: { ...process.env, AGY_PI_RUN_ID: orphanTag },
    });
    taggedOrphan.unref();
    t.after(() => {
      try { process.kill(taggedOrphan.pid, 'SIGKILL'); } catch {}
      rmSync(dirDet, { recursive: true, force: true });
    });
    const detSessLock = join(dirDet, 'session-' + createHash('sha256').update('sess-interrupted').digest('hex'));
    // Simulate a previous reclaimer that was killed mid-way (dead PID on reclaiming token + meta still running)
    writeFileSync(detSessLock, JSON.stringify({ pid: 2147483647, runId: `reclaiming:${orphanTag}:dead-prev` }));
    mkdirSync(join(dirDet, 'runs', orphanTag), { recursive: true });
    writeFileSync(join(dirDet, 'runs', orphanTag, 'meta.json'), JSON.stringify({
      runId: orphanTag, status: 'running', ownerPid: 2147483647, pid: taggedOrphan.pid,
      sessionId: 'sess-interrupted', startedAt: Date.now() - 5000,
    }));
    await sleep(60);
    assert.equal(pidAlive(taggedOrphan.pid), true);
    const started = await spawnDetachedRun(
      { role: 'review_deep', cwd: dirDet, sessionId: 'sess-interrupted', prompt: 'run after dead reclaimer' },
      { stateDir: dirDet, piBin: piBinDet },
    );
    assert.equal(pidAlive(taggedOrphan.pid), false, 'Detached owner must finish pending reconciliation and kill tagged orphan before starting');
    const watchMgr = new PiRunManager({ stateDir: dirDet, readOnly: true, autoPrune: false });
    const doneRun = await watchMgr.waitForRun(started.run.runId, 5000);
    assert.equal(doneRun.status, 'completed');
    assert.equal(JSON.parse(readFileSync(join(dirDet, 'runs', orphanTag, 'meta.json'), 'utf8')).status, 'failed');
  }

  // verifyPidOwner protects an unrelated live process (simulating OS PID reuse) from dead-owner killProcessTree
  if (process.platform !== 'win32') {
    const { spawn } = await import('node:child_process');
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { detached: true, stdio: 'ignore' });
    unrelated.unref();
    t.after(() => { try { process.kill(unrelated.pid, 'SIGKILL'); } catch {} });
    await sleep(60);
    await killProcessTree(unrelated.pid, unrelated.pid, { graceMs: 80, runId: 'dead-run-reused-pid', verifyPidOwner: true });
    assert.equal(pidAlive(unrelated.pid), true, 'verifyPidOwner must NOT kill an untagged live process whose PID was reused');
  }

  // Existing non-empty result.md must never be overwritten, and malformed timeline/partialText must not crash startup
  mkdirSync(join(dir,'runs','orphan-keep'),{recursive:true});
  writeFileSync(join(dir,'runs','orphan-keep','result.md'),'REAL AUTHORITATIVE REPORT');
  writeFileSync(join(dir,'runs','orphan-keep','meta.json'),JSON.stringify({runId:'orphan-keep',status:'running',ownerPid:2147483647,partialText:123,timeline:[null,'bad'],startedAt:Date.now()-1000}));
  mkdirSync(join(dir,'runs','orphan-corrupt'),{recursive:true});
  writeFileSync(join(dir,'runs','orphan-corrupt','meta.json'),'{broken json');
  // Unreadable existing result.md (e.g. write-only permission or transient read error) must NOT be truncated/overwritten
  const { chmodSync } = await import('node:fs');
  mkdirSync(join(dir,'runs','orphan-unreadable'),{recursive:true});
  const unreadablePath=join(dir,'runs','orphan-unreadable','result.md');
  writeFileSync(unreadablePath,'DO NOT OVERWRITE ME');
  chmodSync(unreadablePath,0o200);
  writeFileSync(join(dir,'runs','orphan-unreadable','meta.json'),JSON.stringify({runId:'orphan-unreadable',status:'running',ownerPid:2147483647,startedAt:Date.now()-1000}));
  const m3=new PiRunManager({stateDir:dir,killTree:async()=>{}});
  t.after(()=>{try{chmodSync(unreadablePath,0o644);}catch{} return m3.shutdown();});
  assert.equal(readFileSync(join(dir,'runs','orphan-keep','result.md'),'utf8'),'REAL AUTHORITATIVE REPORT');
  assert.deepEqual(m3.getRun('orphan-keep').timeline,[]);
  assert.equal(m3.getRun('orphan-corrupt'),null);
  assert.equal(m3.getRun('orphan-unreadable').status,'failed');
  chmodSync(unreadablePath,0o644);
  assert.equal(readFileSync(unreadablePath,'utf8'),'DO NOT OVERWRITE ME');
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

  // Hung in-tree npm/tsx test at 0% CPU must stall promptly (after tool_execution_start arrives) even when unrelated swift-frontend is active
  let npmRunId = null;
  let npmPolledAfterTool = false;
  const hungNpmTree = async () => {
    if (!npmRunId || (mNpm.getRun(npmRunId)?.toolCount || 0) < 1) {
      return { alive: true, rootCpu: 1, descendantCpu: 1, totalCpu: 2, childCount: 1, activeChildren: [], childrenArgs: ['node'], externalBuildDaemons: [] };
    }
    npmPolledAfterTool = true;
    return {
      alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 6,
      activeChildren: [],
      childrenArgs: ['npm exec tsx --test test/standaloneWorkspace.test.ts', 'tail -48', 'node tsx --test'],
      externalBuildDaemons: [{ pid: 13939, cpu: 23.5, command: 'swift-frontend' }],
    };
  };
  const { m: mNpm, start: startNpm } = fixture(t,
    `console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'n1',toolName:'bash',args:{command:'cd local-connect-web; npm run typecheck; npx tsx --test test/*.test.ts | tail -48'}})); setInterval(()=>{}, 1000);`,
    { inspectTree: hungNpmTree, minBuildGraceSec: 600 });
  const npmHealths = [];
  mNpm.on('change', r => { if (npmPolledAfterTool && r.health && npmHealths.at(-1) !== r.health) npmHealths.push(r.health); });
  const { run: npmRun } = startNpm({ role: 'implement_complex', idleTimeoutSec: 0.08 });
  npmRunId = npmRun.runId;
  await until(() => npmPolledAfterTool && mNpm.getRun(npmRun.runId).health === 'stalled', 2500);
  assert(!npmHealths.includes('busy_child'), `Hung 0% CPU npm/tsx must not enter busy_child due to unrelated swift-frontend, saw: ${npmHealths.join(' -> ')}`);
  assert.deepEqual(mNpm.getRun(npmRun.runId).processTree?.externalBuildDaemons, []);
  await mNpm.cancelRun(npmRun.runId);

  // Ordinary search command mentioning "gradle" as an argument (or non-bash tool reading build.gradle) must NEVER get Gradle buildGrace
  let rgGradleRunId = null;
  let rgGradlePolled = false;
  const rgGradleTree = async () => {
    if (!rgGradleRunId || (mRgGradle.getRun(rgGradleRunId)?.toolCount || 0) < 1) {
      return { alive: true, rootCpu: 1, descendantCpu: 1, totalCpu: 2, childCount: 1, activeChildren: [], childrenArgs: ['rg'], externalBuildDaemons: [] };
    }
    rgGradlePolled = true;
    return {
      alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 1,
      activeChildren: [],
      childrenArgs: ['rg gradle src/'],
      externalBuildDaemons: [{ pid: 99999, cpu: 145.0, command: 'GradleDaemon' }],
    };
  };
  const { m: mRgGradle, start: startRgGradle } = fixture(t,
    `console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'g1',toolName:'bash',args:{command:'rg gradle src/'}})); setInterval(()=>{}, 1000);`,
    { inspectTree: rgGradleTree, minBuildGraceSec: 600 });
  const rgGradleHealths = [];
  mRgGradle.on('change', r => { if (rgGradlePolled && r.health && rgGradleHealths.at(-1) !== r.health) rgGradleHealths.push(r.health); });
  const { run: rgGradleRun } = startRgGradle({ role: 'implement_logic', idleTimeoutSec: 0.08 });
  rgGradleRunId = rgGradleRun.runId;
  await until(() => rgGradlePolled && mRgGradle.getRun(rgGradleRun.runId).health === 'stalled', 2500);
  assert(!rgGradleHealths.includes('busy_child'), `Expected rg gradle never to enter busy_child, saw: ${rgGradleHealths.join(' -> ')}`);
  assert.deepEqual(mRgGradle.getRun(rgGradleRun.runId).processTree?.externalBuildDaemons, []);
  await mRgGradle.cancelRun(rgGradleRun.runId);

  // Disappearing daemon refreshes meta.json processTree while staying busy_child, and subsequent healthy activity clears stale processTree
  let refreshRunId = null;
  let refreshPoll = 0;
  const refreshTree = async () => {
    if (!refreshRunId || (mRefresh.getRun(refreshRunId)?.toolCount || 0) < 1) {
      return { alive: true, rootCpu: 1, descendantCpu: 1, totalCpu: 2, childCount: 1, activeChildren: [], childrenArgs: ['sh -c ./gradlew test'], externalBuildDaemons: [] };
    }
    refreshPoll++;
    return {
      alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 2,
      activeChildren: [],
      childrenArgs: ['sh -c ./gradlew test'],
      externalBuildDaemons: refreshPoll === 1 ? [{ pid: 88888, cpu: 120, command: 'GradleDaemon' }] : [],
    };
  };
  const { m: mRefresh, start: startRefresh } = fixture(t,
    `console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'rf1',toolName:'bash',args:{command:'./gradlew test'}}));
     setTimeout(() => console.log(JSON.stringify({type:'tool_execution_end',toolCallId:'rf1',toolName:'bash',durationMs:350,isError:false})), 550);
     setInterval(()=>{}, 1000);`,
    { inspectTree: refreshTree, minBuildGraceSec: 5 });
  const { run: refreshRun } = startRefresh({ role: 'implement_logic', idleTimeoutSec: 0.06 });
  refreshRunId = refreshRun.runId;
  await until(() => refreshPoll >= 1 && mRefresh.getRun(refreshRun.runId).processTree?.externalBuildDaemons?.length === 1, 2000);
  await until(() => refreshPoll >= 2 && mRefresh.getRun(refreshRun.runId).health === 'busy_child' && mRefresh.getRun(refreshRun.runId).processTree?.externalBuildDaemons?.length === 0, 2000);
  await until(() => mRefresh.getRun(refreshRun.runId).health === 'healthy' && mRefresh.getRun(refreshRun.runId).processTree === null, 2500);
  await mRefresh.cancelRun(refreshRun.runId);

  // Even with a matching active GradleDaemon, daemonGraceSec (graceSec * 2) bounds 0%-CPU buildGrace so hung clients still stall
  let boundedRunId = null;
  let boundedPolledAfterTool = false;
  const boundedGradleTree = async () => {
    if (!boundedRunId || (mBounded.getRun(boundedRunId)?.toolCount || 0) < 1) {
      return { alive: true, rootCpu: 1, descendantCpu: 1, totalCpu: 2, childCount: 1, activeChildren: [], childrenArgs: ['sh -c ./gradlew :shared:jvmTest'], externalBuildDaemons: [] };
    }
    boundedPolledAfterTool = true;
    return gradleTree();
  };
  const { m: mBounded, start: startBounded } = fixture(t,
    `console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'bd1',toolName:'bash',args:{command:'./gradlew :shared:jvmTest'}})); setInterval(()=>{}, 1000);`,
    { inspectTree: boundedGradleTree, minBuildGraceSec: 0.25 });
  const { run: boundedRun } = startBounded({ role: 'implement_logic', idleTimeoutSec: 0.06 });
  boundedRunId = boundedRun.runId;
  await until(() => {
    const r = mBounded.getRun(boundedRun.runId);
    return boundedPolledAfterTool
      && r.toolCount >= 1
      && r.health === 'busy_child'
      && r.processTree?.externalBuildDaemons?.length === 1;
  }, 2000);
  assert.equal(mBounded.getRun(boundedRun.runId).processTree.externalBuildDaemons[0].command, 'GradleDaemon');
  await until(() => mBounded.getRun(boundedRun.runId).health === 'stalled', 2500);
  await mBounded.cancelRun(boundedRun.runId);

  // busy_child ignores a single transient 0-CPU/0-child blip and only transitions to stalled on the 2nd consecutive idle poll (poll #5)
  const busySnap = { alive: true, rootCpu: 0.5, descendantCpu: 180, totalCpu: 180.5, childCount: 4, activeChildren: [{ pid: 1, cpu: 180, command: 'swift-frontend' }], childrenArgs: ['xcodebuild -scheme App'], externalBuildDaemons: [] };
  const emptySnap = { alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 0, activeChildren: [], childrenArgs: [], externalBuildDaemons: [] };
  const samples = [busySnap, emptySnap, busySnap, emptySnap, emptySnap];
  let idx = 0;
  let debRunId = null;
  let stalledAtPoll = null;
  const healthHistory = [];
  const { m: mDebounce, start: startDebounce } = fixture(t,
    `console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'d1',toolName:'bash',args:{command:'scripts/build-ios.sh'}})); setInterval(()=>{}, 1000);`,
    { inspectTree: async () => {
      if (!debRunId || (mDebounce.getRun(debRunId)?.toolCount || 0) < 1) return busySnap;
      return samples[Math.min(idx++, samples.length - 1)];
    } });
  mDebounce.on('change', r => {
    if (healthHistory.at(-1) !== r.health) healthHistory.push(r.health);
    if (r.health === 'stalled' && stalledAtPoll === null) stalledAtPoll = idx;
  });
  const { run: debRun } = startDebounce({ role: 'implement_logic', idleTimeoutSec: 0.06 });
  debRunId = debRun.runId;
  await until(() => idx >= 3 && mDebounce.getRun(debRun.runId).health === 'busy_child');
  assert(!healthHistory.includes('stalled'), `Expected single blip not to trigger stalled, saw: ${healthHistory.join(' -> ')}`);
  await until(() => mDebounce.getRun(debRun.runId).health === 'stalled');
  assert.equal(stalledAtPoll, 5, `Expected stalled strictly on 5th poll (2nd consecutive empty after reset), saw poll #${stalledAtPoll}`);
  await mDebounce.cancelRun(debRun.runId);

  // Remote ssh command with 0% local CPU gets bounded remoteGrace (busy_child) and still transitions to stalled once grace expires
  const sshTree = async () => ({
    alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 3,
    activeChildren: [],
    childrenArgs: [
      'sh -c parent=$1; shift',
      'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes home-mini bash -s',
      '(sleep)',
    ],
    externalBuildDaemons: [],
  });
  const { m: mSsh, start: startSsh } = fixture(t,
    `console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'s1',toolName:'bash',args:{command:"ssh -o BatchMode=yes home-mini 'bash -s'"}})); setInterval(()=>{}, 1000);`,
    { inspectTree: sshTree, minBuildGraceSec: 0.55 });
  const { run: sshRun } = startSsh({ role: 'accept_mobile', deviceSerial: 'emu-ssh', idleTimeoutSec: 0.08 });
  await until(() => mSsh.getRun(sshRun.runId).health === 'busy_child', 3000);
  assert.equal(mSsh.getRun(sshRun.runId).processTree?.remoteGrace, true);
  await until(() => mSsh.getRun(sshRun.runId).health === 'stalled', 3000);
  await mSsh.cancelRun(sshRun.runId);

  // Non-remote command merely mentioning "ssh" as a search argument must NEVER enter busy_child or get remoteGrace
  const rgSshTree = async () => ({
    alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 1,
    activeChildren: [],
    childrenArgs: ['rg ssh src/'],
    externalBuildDaemons: [],
  });
  const { m: mRg, start: startRg } = fixture(t,
    `console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'rg1',toolName:'bash',args:{command:'rg ssh src/'}})); setInterval(()=>{}, 1000);`,
    { inspectTree: rgSshTree, minBuildGraceSec: 20 });
  const rgHealths = [];
  let rgSawRemoteGrace = false;
  mRg.on('change', r => {
    if (r.health && rgHealths.at(-1) !== r.health) rgHealths.push(r.health);
    if (r.processTree?.remoteGrace) rgSawRemoteGrace = true;
  });
  const { run: rgRun } = startRg({ role: 'implement_logic', idleTimeoutSec: 0.08 });
  await until(() => mRg.getRun(rgRun.runId).health === 'stalled', 1500);
  assert(!rgHealths.includes('busy_child'), `Expected rg ssh never to enter busy_child, saw: ${rgHealths.join(' -> ')}`);
  assert.equal(rgSawRemoteGrace, false);
  await mRg.cancelRun(rgRun.runId);
});
test('watchdog build family parser, external daemon sampling order, and grace windows', async () => {
  const famIds = (...cmds) => matchDaemonBuildFamilies(cmds).map(f => f.id).sort();

  // Positives: real daemon-backed build invocations across Gradle, Xcode/Swift, and Bazel
  assert.deepEqual(famIds('./gradlew :app:assembleDebug'), ['gradle']);
  assert.deepEqual(famIds('/opt/gradle/bin/gradle --offline build'), ['gradle']);
  assert.deepEqual(famIds('gradlew.bat build'), ['gradle']);
  assert.deepEqual(famIds('C:\\proj\\gradlew.bat :app:test'), ['gradle']);
  assert.deepEqual(famIds('"C:\\proj\\gradlew.bat" :app:test'), ['gradle']);
  assert.deepEqual(famIds('timeout 600 env JAVA_HOME=/jdk ./gradlew test > /tmp/b.log 2>&1'), ['gradle']);
  assert.deepEqual(famIds('sh ./gradlew test'), ['gradle']);
  assert.deepEqual(famIds('bash ./gradlew :app:test'), ['gradle']);
  assert.deepEqual(famIds('/bin/sh /workspace/android/gradlew :shared:jvmTest'), ['gradle']);
  assert.deepEqual(famIds('xcrun --sdk iphonesimulator xcodebuild -scheme App test'), ['apple']);
  assert.deepEqual(famIds('"/usr/bin/swift" build -c release'), ['apple']);
  assert.deepEqual(famIds('swift +5.10 build'), ['apple']);
  assert.deepEqual(famIds('swift test>/tmp/test.log'), ['apple']);
  assert.deepEqual(famIds('swift-build -c release'), ['apple']);
  assert.deepEqual(famIds('swift-test --parallel'), ['apple']);
  assert.deepEqual(famIds('bundle exec fastlane ios beta'), ['apple']);
  assert.deepEqual(famIds("sh -c 'cd ios && env FOO=1 xcodebuild test'"), ['apple']);
  assert.deepEqual(famIds('sh -c swift build -c release'), ['apple']);
  assert.deepEqual(famIds('bazel --output_base=/tmp/b build //...'), ['bazel']);
  assert.deepEqual(famIds('bazelisk test //...'), ['bazel']);

  // Negatives: arguments mentioning build tool names, non-daemon test runners, and inspection commands
  for (const neg of [
    'rg gradle src/',
    'git diff -- gradlew',
    'grep -R "xcodebuild" scripts/',
    'npm test -- --grep bazel',
    'cd local-connect-web; npm run typecheck; npx tsx --test test/*.test.ts | tail -48',
    'echo "a; ./gradlew build"',
    'command -v gradle',
    'xcrun --find xcodebuild',
    'swift --version',
    'sh -c "echo $1" _ ./gradlew',
    'bash script.sh gradle',
  ]) {
    assert.deepEqual(famIds(neg), [], `Command must NOT match daemon build family: ${neg}`);
  }

  // L67-R2-03: Flattened `ps` childrenArgs for non-shell commands (e.g. `rg 'gradle|xcodebuild' src/` -> `rg gradle|xcodebuild src/`)
  // must NOT be re-split on shell operators like `|` or `;`.
  const flattenedRg = evaluateWatchdogSample({
    activeToolCommands: ["rg 'gradle|xcodebuild' src/"],
    tree: {
      alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 1,
      activeChildren: [],
      childrenArgs: ['rg gradle|xcodebuild src/', 'rg foo; ./gradlew build .'],
      externalBuildDaemons: [
        { pid: 401, cpu: 90, command: 'swift-frontend' },
        { pid: 402, cpu: 120, command: 'GradleDaemon' },
      ],
    },
    idleSec: 400,
    idleTimeoutSec: 300,
    minBuildGraceSec: 600,
  });
  assert.equal(flattenedRg.hasBuildCommand, false);
  assert.equal(flattenedRg.busyBuild, false);
  assert.deepEqual(flattenedRg.matchedDaemons, []);

  // L67-01: inspectProcessTree must NOT truncate externalBuildDaemons before family filtering.
  // 4 busy Apple daemons precede a 5th GradleDaemon in ps output; Gradle must still see its GradleDaemon.
  const mixedSnapshot = async () => ({
    tree: [
      { pid: 100, ppid: 1, pgid: 100, cpu: 0, command: 'pi', args: 'pi -p', fullArgs: 'pi -p' },
      { pid: 101, ppid: 100, pgid: 100, cpu: 0, command: 'sh', args: 'sh -c ./gradlew :shared:jvmTest', fullArgs: 'sh -c ./gradlew :shared:jvmTest' },
    ],
    all: [
      { pid: 100, ppid: 1, pgid: 100, cpu: 0, command: 'pi', args: 'pi -p', fullArgs: 'pi -p' },
      { pid: 101, ppid: 100, pgid: 100, cpu: 0, command: 'sh', args: 'sh -c ./gradlew :shared:jvmTest', fullArgs: 'sh -c ./gradlew :shared:jvmTest' },
      { pid: 201, ppid: 1, pgid: 201, cpu: 80, command: 'swift-frontend', args: '/usr/bin/swift-frontend -c', fullArgs: '/usr/bin/swift-frontend -c' },
      { pid: 202, ppid: 1, pgid: 202, cpu: 65, command: 'swift-frontend', args: '/usr/bin/swift-frontend -c', fullArgs: '/usr/bin/swift-frontend -c' },
      { pid: 203, ppid: 1, pgid: 203, cpu: 72, command: 'swift-frontend', args: '/usr/bin/swift-frontend -c', fullArgs: '/usr/bin/swift-frontend -c' },
      { pid: 204, ppid: 1, pgid: 204, cpu: 45, command: 'clang', args: '/usr/bin/clang -c a.c', fullArgs: '/usr/bin/clang -c a.c' },
      { pid: 205, ppid: 1, pgid: 205, cpu: 145, command: 'java', args: 'java org.gradle.launcher.daemon.bootstrap.GradleDaemon', fullArgs: 'java org.gradle.launcher.daemon.bootstrap.GradleDaemon' },
    ],
  });
  const sampledTree = await inspectProcessTree(100, { _snapshotProcesses: mixedSnapshot });
  assert.equal(sampledTree.externalBuildDaemons.length, 5, 'inspectProcessTree must retain all active candidate daemons before family filtering');
  assert(sampledTree.externalBuildDaemons.some(d => d.command === 'GradleDaemon'));

  // L67-05: Deterministic comparison of graceSec (600s) vs daemonGraceSec (1200s) on the exact sampledTree vs cross-ecosystem-only tree
  const crossOnlyTree = {
    ...sampledTree,
    externalBuildDaemons: sampledTree.externalBuildDaemons.filter(d => d.command !== 'GradleDaemon'),
  };
  // Within ordinary graceSec (500 < 600): both Gradle runs stay busyBuild, crossOnly filters out unrelated Apple daemons
  const crossEarly = evaluateWatchdogSample({ activeToolCommands: ['./gradlew :shared:jvmTest'], tree: crossOnlyTree, idleSec: 500, idleTimeoutSec: 300, minBuildGraceSec: 600 });
  assert.equal(crossEarly.busyBuild, true);
  assert.deepEqual(crossEarly.matchedDaemons, []);

  // Between graceSec and daemonGraceSec (600 < 700 < 1200):
  // - Cross-ecosystem-only tree MUST stall (busyBuild=false)
  // - Matching GradleDaemon tree MUST stay busyBuild=true and expose only GradleDaemon
  const crossMid = evaluateWatchdogSample({ activeToolCommands: ['./gradlew :shared:jvmTest'], tree: crossOnlyTree, idleSec: 700, idleTimeoutSec: 300, minBuildGraceSec: 600 });
  const matchedMid = evaluateWatchdogSample({ activeToolCommands: ['./gradlew :shared:jvmTest'], tree: sampledTree, idleSec: 700, idleTimeoutSec: 300, minBuildGraceSec: 600 });
  assert.equal(crossMid.busyBuild, false, 'Unrelated Apple daemons must NOT extend Gradle past graceSec');
  assert.equal(crossMid.isBusy, false);
  assert.equal(matchedMid.busyBuild, true, 'Matching GradleDaemon must extend Gradle build grace up to daemonGraceSec');
  assert.equal(matchedMid.isBusy, true);
  assert.deepEqual(matchedMid.matchedDaemons.map(d => d.command), ['GradleDaemon']);

  // Past daemonGraceSec (1201 > 1200): even matching GradleDaemon is bounded and transitions out of busyBuild
  const matchedLate = evaluateWatchdogSample({ activeToolCommands: ['./gradlew :shared:jvmTest'], tree: sampledTree, idleSec: 1201, idleTimeoutSec: 300, minBuildGraceSec: 600 });
  assert.equal(matchedLate.busyBuild, false, 'Matching GradleDaemon must be bounded by daemonGraceSec');
  assert.equal(matchedLate.isBusy, false);

  // When >4 matching daemons exist in the same family, matchedDaemons is capped at 4 in CPU-descending order
  const manyAppleTree = {
    alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 1,
    activeChildren: [], childrenArgs: ['xcodebuild -scheme App'],
    externalBuildDaemons: [1, 2, 3, 4, 5, 6].map(n => ({ pid: 300 + n, cpu: 100 - n, command: 'swift-frontend' })),
  };
  const capped = evaluateWatchdogSample({ activeToolCommands: ['xcodebuild -scheme App'], tree: manyAppleTree, idleSec: 700, idleTimeoutSec: 300, minBuildGraceSec: 600 });
  assert.equal(capped.matchedDaemons.length, 4);
  assert.deepEqual(capped.matchedDaemons.map(d => d.pid), [301, 302, 303, 304]);

  // L84/L85: Spaced macOS .app / JetBrains Toolbox / Windows JDK paths launching Gradle's Java wrapper client
  // (e.g. via scripts/run-shared-tests.sh) MUST match the gradle family, while non-Java or unrelated Java apps must NOT.
  for (const posProc of [
    '/Applications/Android Studio.app/Contents/jbr/Contents/home/bin/java -Xmx64m -Xms64m -Dorg.gradle.appname=gradlew -classpath /repo/gradle/wrapper/gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain :shared:jvmTest',
    '/Users/demo/Library/Application Support/JetBrains/Toolbox/apps/Android Studio/Android Studio.app/Contents/jbr/Contents/home/bin/java -Dorg.gradle.appname=gradlew -cp gradle-wrapper.jar',
    'C:\\Program Files\\Eclipse Adoptium\\jdk-17\\bin\\java.exe -Dorg.gradle.appname=gradlew -classpath C:\\repo\\gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain',
    '/opt/jdk/bin/java -cp /repo/gradle/wrapper/gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain test',
  ]) {
    const matched = matchDaemonBuildFamilies([], { processArgs: [posProc] }).map(f => f.id);
    assert.deepEqual(matched, ['gradle'], `Expected Java Gradle wrapper process to match gradle: ${posProc}`);
  }
  assert.deepEqual(
    matchDaemonBuildFamilies([], { processArgs: ['/opt/jdk/bin/java --add-opens java.base/java.lang=ALL-UNNAMED -Dorg.gradle.appname=gradlew -cp /repo/gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain'] }).map(f => f.id),
    ['gradle'],
  );
  for (const negProc of [
    'rg gradle-wrapper.jar src/',
    '/Users/demo/bin/rg /Applications/Android Studio.app/Contents/jbr/Contents/home/bin/java -Dorg.gradle.appname=gradlew',
    '/Users/demo/bin/rg Android Studio.app/Contents/jbr/bin/java -Dorg.gradle.appname=gradlew',
    'C:\\bin\\rg.exe C:\\Program Files\\jdk-17\\bin\\java.exe -Dorg.gradle.appname=gradlew',
    'java -jar myapp.jar --name gradlew',
    'java -jar scanner.jar --file gradle-wrapper.jar',
    'java -jar analyzer.jar --class org.gradle.wrapper.GradleWrapperMain',
    'java -jar inspector.jar --input gradle-wrapper.jar.backup',
    'java -cp app.jar com.example.App -Dorg.gradle.appname=gradlew',
    'java --module com.example.scanner/Main -Dorg.gradle.appname=gradlew',
    'java -m com.example.scanner/Main -Dorg.gradle.appname=gradlew',
  ]) {
    const matched = matchDaemonBuildFamilies([], { processArgs: [negProc] }).map(f => f.id);
    assert.deepEqual(matched, [], `Non-Gradle process must NOT match gradle: ${negProc}`);
  }

  // P2-04: Real inspectProcessTree preserves execPath + fullArgs (>240 chars) in childrenInspect for matching,
  // while keeping public childrenArgs capped at 240 chars.
  const longJvmFlags = '-Xmx4g -Dcustom.a=' + 'x'.repeat(230);
  const deepJavaExe = '/Users/demo/Library/Application Support/JetBrains/Toolbox/apps/Android Studio/Android Studio.app/Contents/jbr/Contents/home/bin/java';
  const deepFullArgs = `${deepJavaExe} ${longJvmFlags} -Dorg.gradle.appname=gradlew -classpath /repo/gradle/wrapper/gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain :shared:jvmTest`;
  const deepTree = await inspectProcessTree(100, {
    _snapshotProcesses: async () => ({
      ok: true,
      tree: [
        { pid: 100, ppid: 1, pgid: 100, cpu: 0, command: 'pi', execPath: '/usr/local/bin/node', args: 'pi -p', fullArgs: 'pi -p' },
        { pid: 101, ppid: 100, pgid: 100, cpu: 0, command: 'java', execPath: deepJavaExe, args: deepFullArgs.slice(0, 240), fullArgs: deepFullArgs },
      ],
      all: [
        { pid: 100, ppid: 1, pgid: 100, cpu: 0, command: 'pi', execPath: '/usr/local/bin/node', args: 'pi -p', fullArgs: 'pi -p' },
        { pid: 101, ppid: 100, pgid: 100, cpu: 0, command: 'java', execPath: deepJavaExe, args: deepFullArgs.slice(0, 240), fullArgs: deepFullArgs },
        { pid: 205, ppid: 1, pgid: 205, cpu: 140, command: 'java', execPath: deepJavaExe, args: 'java GradleDaemon', fullArgs: 'java org.gradle.launcher.daemon.bootstrap.GradleDaemon' },
      ],
    }),
  });
  assert(deepTree.childrenArgs[0].length <= 240);
  assert(!deepTree.childrenArgs[0].includes('gradle-wrapper.jar'), 'Sanity check: marker must sit past the 240-char public truncation');
  const deepSample = evaluateWatchdogSample({ activeToolCommands: ['scripts/run-shared-tests.sh'], tree: deepTree, idleSec: 700, idleTimeoutSec: 300, minBuildGraceSec: 600 });
  assert.equal(deepSample.hasBuildCommand, true, 'childrenInspect must recognize Gradle markers located past char 240');
  assert.equal(deepSample.busyBuild, true);
  assert.deepEqual(deepSample.matchedDaemons.map(d => d.command), ['GradleDaemon']);

  // P2-01 & P2-06: Deterministic thinking-priority & effective idle timeout matrix (model suffix takes precedence over role thinking, matching #launch)
  assert.equal(resolveEffectiveThinking('alternate:high', 'medium'), 'high');
  assert.equal(resolveEffectiveThinking('alternate:low', 'high'), 'low');
  assert.equal(resolveEffectiveThinking('openai/gpt-6.3-astra', 'persistent'), 'persistent');
  assert.equal(resolveEffectiveThinking('openai/gpt-6.3-astra', 'high'), 'high');
  assert.equal(resolveEffectiveIdleTimeoutSec({ model: 'alternate:high', thinking: 'medium', idleTimeoutSec: 240, inSilentReasoning: true }), 480);
  assert.equal(resolveEffectiveIdleTimeoutSec({ model: 'alternate:low', thinking: 'high', idleTimeoutSec: 240, inSilentReasoning: true }), 240);
  assert.equal(resolveEffectiveIdleTimeoutSec({ model: 'openai/gpt-6.3-astra', thinking: 'persistent', idleTimeoutSec: 600, inSilentReasoning: true }), 1200);
  assert.equal(resolveEffectiveIdleTimeoutSec({ model: 'openai/gpt-6.3-astra', thinking: 'persistent', idleTimeoutSec: 600, inSilentReasoning: false }), 600);
  assert.equal(resolveEffectiveIdleTimeoutSec({ model: 'openai/gpt-6.3-astra', thinking: 'persistent', idleTimeoutSec: 120, explicitIdleTimeout: true, inSilentReasoning: true }), 120);
  assert.equal(resolveEffectiveIdleTimeoutSec({ model: 'openai/gpt-6.3-astra', thinking: 'high', idleTimeoutSec: 240, explicitIdleTimeout: true, inSilentReasoning: true }), 240);

  // inspectProcessTree reports sampleFailed=true when process snapshot throws on POSIX
  const failedSample = await inspectProcessTree(999999, { _snapshotProcesses: async () => { throw new Error('ps timeout'); } });
  if (process.platform !== 'win32') {
    assert.equal(failedSample.sampleFailed, true);
    assert.equal(failedSample.ok, false);
  }
});
test('watchdog skips transient ps failures, debounces active-tool healthy->stalled blips, refreshes recovered sampleFailed, and grants reasoning idle grace', async t => {
  // 1. Active-tool healthy->stalled debounce: ensure run is STILL healthy (never busy_child) before first watchdog poll,
  //    then absorb 2 psFailSnap polls + 1 emptySnap blip before recovering to busy_child without ever stalling.
  let psPoll = 0;
  let activeRunId = null;
  let healthBeforeFirstEmpty = null;
  const busyGradle = {
    ok: true, sampleFailed: false, alive: true, rootCpu: 0.2, descendantCpu: 16.4, totalCpu: 16.6, childCount: 9,
    activeChildren: [{ pid: 901, cpu: 16.4, command: 'java' }],
    childrenArgs: ['/Applications/Android Studio.app/Contents/jbr/Contents/home/bin/java -Dorg.gradle.appname=gradlew -classpath /repo/gradle/wrapper/gradle-wrapper.jar org'],
    childrenInspect: [{ execPath: '/Applications/Android Studio.app/Contents/jbr/Contents/home/bin/java', fullArgs: '/Applications/Android Studio.app/Contents/jbr/Contents/home/bin/java -Dorg.gradle.appname=gradlew' }],
    externalBuildDaemons: [],
  };
  const emptySnap = { ok: true, sampleFailed: false, alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 0, activeChildren: [], childrenArgs: [], externalBuildDaemons: [] };
  const psFailSnap = { ok: false, sampleFailed: true, alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 0, activeChildren: [], childrenArgs: [], externalBuildDaemons: [] };
  const psSequence = [psFailSnap, psFailSnap, emptySnap, busyGradle];
  const { m: mPs, start: startPs } = fixture(t,
    `console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'g1',toolName:'bash',args:{command:'scripts/run-shared-tests.sh :shared:jvmTest'}})); setInterval(()=>{}, 1000);`,
    { inspectTree: async () => {
      const job = activeRunId ? mPs.jobs.get(activeRunId) : null;
      if (!job || (job.tracker?.activeTools?.size || 0) < 1) {
        if (job) job.run.lastActivityAt = Date.now();
        return emptySnap;
      }
      if (psPoll === 2) healthBeforeFirstEmpty = job.run.health;
      return psSequence[Math.min(psPoll++, psSequence.length - 1)];
    } });
  const psHealths = [];
  mPs.on('change', r => { if (r.health && psHealths.at(-1) !== r.health) psHealths.push(r.health); });
  const { run: psRun } = startPs({ role: 'implement_hard', idleTimeoutSec: 0.08 });
  activeRunId = psRun.runId;
  await until(() => psPoll >= 4 && mPs.getRun(psRun.runId).health === 'busy_child', 4000);
  assert.equal(healthBeforeFirstEmpty, 'healthy', 'Test must exercise active-tool healthy->stalled debounce (not pre-existing busy_child)');
  assert(!psHealths.includes('stalled'), `Transient ps timeouts and 1 empty blip during active tool must not stall, saw: ${psHealths.join(' -> ')}`);
  assert.equal(mPs.getRun(psRun.runId).processTree?.childrenInspect, undefined, 'Internal childrenInspect must not leak into persisted processTree');
  await mPs.cancelRun(psRun.runId);

  // 2. Persistent ps failure (>=3 polls) transitions to stalled with sampleFailed=true, then recovers to sampleFailed=false when ps resumes while still stalled (P2-05)
  let psRecovered = false;
  const { m: mPsBroken, start: startPsBroken } = fixture(t,
    `console.log(JSON.stringify({type:'turn_start'})); setInterval(()=>{}, 1000);`,
    { inspectTree: async () => (psRecovered ? emptySnap : psFailSnap) });
  const { run: brokenRun } = startPsBroken({ role: 'implement_logic', idleTimeoutSec: 0.06 });
  await until(() => mPsBroken.getRun(brokenRun.runId).health === 'stalled' && mPsBroken.getRun(brokenRun.runId).processTree?.sampleFailed === true, 2500);
  psRecovered = true;
  await until(() => mPsBroken.getRun(brokenRun.runId).health === 'stalled' && mPsBroken.getRun(brokenRun.runId).processTree?.sampleFailed === false, 2500);
  await mPsBroken.cancelRun(brokenRun.runId);

  // 3. high thinking (and model :high suffix) waiting silently stays healthy past role idleTimeoutSec, while explicit override stalls well before 5s reasoning grace
  const quietTree = async () => emptySnap;
  const { m: mHigh, start: startHigh } = fixture(t,
    `console.log(JSON.stringify({type:'turn_start'}));
     console.log(JSON.stringify({type:'message_start',message:{role:'assistant'}}));
     setInterval(()=>{}, 1000);`,
    { inspectTree: quietTree, highThinkingIdleSec: 5 });
  mHigh.roleRegistry.upsert({ id: 'explore_deep', model: 'alternate:high', thinking: 'medium', idleTimeoutSec: 0.12 });
  const { run: highRun } = startHigh({ role: 'explore_deep' });
  await until(() => mHigh.getRun(highRun.runId).turnCount >= 1 && mHigh.getRun(highRun.runId).health === 'healthy', 2000);
  await sleep(300);
  assert.equal(mHigh.getRun(highRun.runId).health, 'healthy', 'model :high suffix silent reasoning must stay healthy past role idleTimeoutSec (120ms) while under 5s grace');
  await mHigh.cancelRun(highRun.runId);

  // Explicit idleTimeoutSec=0.08 overrides 5s highThinkingIdleSec and stalls promptly (<1.2s)
  const tExp = Date.now();
  const { run: explicitRun } = startHigh({ role: 'explore_deep', idleTimeoutSec: 0.08 });
  await until(() => mHigh.getRun(explicitRun.runId).health === 'stalled', 1200);
  assert(Date.now() - tExp < 2000, 'Explicit idleTimeoutSec must override 5s reasoning grace');
  await mHigh.cancelRun(explicitRun.runId);

  // model :low suffix overrides role thinking=high so silent idle stalls promptly at role idleTimeoutSec (P2-01)
  mHigh.roleRegistry.upsert({ id: 'explore_deep', model: 'alternate:low', thinking: 'high', idleTimeoutSec: 0.08 });
  const { run: lowSuffixRun } = startHigh({ role: 'explore_deep' });
  await until(() => mHigh.getRun(lowSuffixRun.runId).health === 'stalled', 1500);
  await mHigh.cancelRun(lowSuffixRun.runId);

  // Active hung bash tool on high-thinking role must NOT receive 5s silent reasoning grace
  const { m: mHighTool, start: startHighTool } = fixture(t,
    `console.log(JSON.stringify({type:'turn_start'}));
     console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'ht1',toolName:'bash',args:{command:'sleep 999'}}));
     setInterval(()=>{}, 1000);`,
    { inspectTree: quietTree, highThinkingIdleSec: 10 });
  mHighTool.roleRegistry.upsert({ id: 'explore_deep', thinking: 'high', idleTimeoutSec: 0.08 });
  const { run: highToolRun } = startHighTool({ role: 'explore_deep' });
  await until(() => mHighTool.getRun(highToolRun.runId).health === 'stalled', 2000);
  await mHighTool.cancelRun(highToolRun.runId);
});
test('post-agent_settled teardown crash tolerates ONLY confirmed native teardown SIGABRT on a completed final turn and never masks real failures', async t => {
  // 1. Complete final report + agent_settled(aborted:false) + confirmed N-API SIGABRT -> completed & agy-pi wait exits 0
  const { dir: dirOk, m: mOk, start: startOk } = fixture(t, `
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'# Final Review\\nVerdict: APPROVE'}]}}));
    console.log(JSON.stringify({type:'agent_settled',aborted:false}));
    console.error('libc++abi: terminating due to uncaught exception of type Napi::Error:');
    process.kill(process.pid, 'SIGABRT');
  `);
  const rOk = await startOk({ role: 'review_deep' }).completion;
  assert.equal(rOk.status, 'completed');
  assert.equal(rOk.exitCode, 0);
  assert.equal(rOk.teardownSignal, 'SIGABRT');
  assert.equal(rOk.error, null);
  assert.match(readFileSync(rOk.resultPath, 'utf8'), /^# Final Review\nVerdict: APPROVE$/);
  assert(rOk.timeline.some(ev => ev.type === 'teardown_warning' && /Napi::Error/.test(ev.detail)));
  assert.match(rOk.stderrTail || '', /Napi::Error/);
  const waitOk = spawnSync(process.execPath, [agyPiCli, 'wait', rOk.runId, '--state-dir', dirOk], { encoding: 'utf8' });
  assert.equal(waitOk.status, 0, `agy-pi wait must exit 0 for settled native teardown crash, got ${waitOk.status}: ${waitOk.stdout}${waitOk.stderr}`);

  // 2. Ordinary non-zero exit(1) AFTER agent_settled (e.g. session persistence error) MUST still fail & agy-pi wait exits 1
  const { dir: dirErr, m: mErr, start: startErr } = fixture(t, `
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Review complete'}]}}));
    console.log(JSON.stringify({type:'agent_settled',aborted:false}));
    console.error('Error: failed to persist session state');
    process.exit(1);
  `);
  const rErr = await startErr({ role: 'review_deep' }).completion;
  assert.equal(rErr.status, 'failed');
  assert.equal(rErr.exitCode, 1);
  assert.match(rErr.error || '', /failed to persist session state/);
  const waitErr = spawnSync(process.execPath, [agyPiCli, 'wait', rErr.runId, '--state-dir', dirErr], { encoding: 'utf8' });
  assert.equal(waitErr.status, 1, `agy-pi wait must exit 1 for post-settle exit(1) failure, got ${waitErr.status}`);

  // 3. External SIGTERM after agent_settled MUST still fail (not mistaken for native teardown SIGABRT)
  const { start: startTerm } = fixture(t, `
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Review complete'}]}}));
    console.log(JSON.stringify({type:'agent_settled',aborted:false}));
    console.error('libc++abi: terminating due to uncaught exception of type Napi::Error:');
    process.kill(process.pid, 'SIGTERM');
  `);
  const rTerm = await startTerm({ role: 'review_deep' }).completion;
  assert.equal(rTerm.status, 'failed');

  // 4. Stale Turn-1 report followed by incomplete Turn-2 + agent_settled + N-API SIGABRT MUST fail (finalMessageEndedAt cleared on turn_start)
  const { start: startStale } = fixture(t, `
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Old turn 1 report'}]}}));
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'agent_settled',aborted:false}));
    console.error('libc++abi: terminating due to uncaught exception of type Napi::Error:');
    process.kill(process.pid, 'SIGABRT');
  `);
  const rStale = await startStale({ role: 'review_deep' }).completion;
  assert.equal(rStale.status, 'failed');

  // 5. Unfinished active tool in turn + agent_settled + N-API SIGABRT MUST fail
  const { start: startOpenTool } = fixture(t, `
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Draft'}]}}));
    console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'open1',toolName:'bash',args:{command:'echo hi'}}));
    console.log(JSON.stringify({type:'agent_settled',aborted:false}));
    console.error('libc++abi: terminating due to uncaught exception of type Napi::Error:');
    process.kill(process.pid, 'SIGABRT');
  `);
  const rOpenTool = await startOpenTool({ role: 'review_deep' }).completion;
  assert.equal(rOpenTool.status, 'failed');

  // 6. Crash BEFORE agent_settled and agent_settled(aborted:true) MUST still fail
  const { start: startPre } = fixture(t, `
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Partial output'}]}}));
    console.error('libc++abi: terminating due to uncaught exception of type Napi::Error:');
    process.kill(process.pid, 'SIGABRT');
  `);
  assert.equal((await startPre({ role: 'review_deep' }).completion).status, 'failed');

  const { start: startAbort } = fixture(t, `
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Aborted output'}]}}));
    console.log(JSON.stringify({type:'agent_settled',aborted:true}));
    console.error('libc++abi: terminating due to uncaught exception of type Napi::Error:');
    process.kill(process.pid, 'SIGABRT');
  `);
  assert.equal((await startAbort({ role: 'review_deep' }).completion).status, 'failed');
});
test('review_routine defaults to persistent sessions for resumeRunId while keeping read-only --no-mcp', async t => {
  const { dir, m } = fixture(t, `const fs=require('fs');const args=process.argv.slice(2);
    fs.appendFileSync('rev.log', JSON.stringify(args)+'\\n');
    const sid = args.includes('--session-id') ? args[args.indexOf('--session-id')+1] : null;
    if (sid) console.error("Warning: No project session found with id '" + sid + "'; creating a new session with that id.");
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Verdict: NEEDS_FIX sid='+sid}]}}));`);
  const r1 = await m.startRun({ role: 'review_routine', cwd: dir, prompt: 'initial review' }).completion;
  assert.equal(r1.status, 'completed');
  // Typo'd UUID tail sharing the 8-char prefix surfaces an explicit char-level diff + did-you-mean hint without silently resuming
  const flippedChar = r1.runId[30] === '4' ? '7' : '4';
  const typoId = r1.runId.slice(0, 30) + flippedChar + r1.runId.slice(31);
  assert.throws(
    () => m.validateRunParams({ resumeRunId: typoId, prompt: 'retry' }),
    err => err.message.includes(`Unknown resumeRunId: ${typoId}`)
      && err.message.includes('diff at char 31:')
      && err.message.includes(`did you mean: ${r1.runId}`),
  );
  assert.throws(
    () => m.validateRunParams({ resumeRunId: 'no-such-prefix-1234', prompt: 'retry' }),
    err => err.message === 'Unknown resumeRunId: no-such-prefix-1234',
  );
  assert.ok(r1.sessionId);
  assert.equal(r1.stderrTail, '');
  const argv1 = JSON.parse(readFileSync(join(dir, 'rev.log'), 'utf8').trim().split('\n')[0]);
  assert(argv1.includes('--no-mcp'));
  assert(argv1.includes('--session-id'));

  const r2 = await m.startRun({ resumeRunId: r1.runId, prompt: 're-review after fix' }).completion;
  assert.equal(r2.status, 'completed');
  assert.equal(r2.sessionId, r1.sessionId);
  assert.equal(r2.resumedFrom, r1.runId);
  // On a resumed run, a missing-session warning is NOT benign and must remain visible.
  assert.match(r2.stderrTail, /No project session found/);
});
test('hard timeout synthesizes structured recovery summary even when interim text or partial deltas exist', async t => {
  const { dir, m } = fixture(t, `const fs=require('fs');const path=require('path');
    const args=process.argv.slice(2);
    const sid=args[args.indexOf('--session-id')+1];
    console.error("Warning: No project session found with id '" + sid + "'; creating a new session with that id.");
    const shot=path.join(process.cwd(),'captured_step1.png');
    fs.writeFileSync(shot,'png-payload');
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Step 1 verified on screen; moving to step 2.'}]}}));
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'t1',toolName:'bash',args:{command:'xcrun simctl io booted screenshot ' + shot}}));
    console.log(JSON.stringify({type:'tool_execution_end',toolCallId:'t1',toolName:'bash',durationMs:42,isError:false}));
    console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'t2',toolName:'desk_progress',args:{percent:80,title:'Mobile QA',note:'8/10 shots captured'}}));
    console.log(JSON.stringify({type:'tool_execution_end',toolCallId:'t2',toolName:'desk_progress',durationMs:2,isError:false}));
    console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'Checking step 2...'}}));
    setInterval(()=>{},1000);`);
  const oldShot = join(dir, 'preexisting_old.png');
  writeFileSync(oldShot, 'old');
  const r = await m.startRun({ role: 'accept_mobile', cwd: dir, deviceSerial: 'emu-timeout', prompt: 'long qa', hardTimeoutSec: 0.45 }).completion;
  assert.equal(r.status, 'failed');
  assert.equal(r.error, 'Hard timeout exceeded');
  assert.equal(r.stderrTail, '');
  const expectedShot = join(realpathSync(dir), 'captured_step1.png');
  assert.deepEqual(r.screenshotPaths, [expectedShot]);
  const md = readFileSync(r.resultPath, 'utf8');
  assert.match(md, /# Run interrupted \(failed\): Hard timeout exceeded/);
  assert.match(md, /resumeRunId=/);
  assert.match(md, /80% — Mobile QA — 8\/10 shots captured/);
  assert.match(md, /Checking step 2\.\.\./);
  assert.match(md, /captured_step1\.png/);
  assert(!md.includes('No project session found'));
});
test('hard timeout preserves full >10KB report on disk and grants bounded exit/stream finish grace without extending tool calls', async t => {
  // 1. Completed message_end(stop) + agent_settled just before hardTimeoutSec finishes cleanly during exit grace
  const longReport = 'Verdict: NEEDS_FIX\n# P1-01 Head Marker\n' + 'B'.repeat(11000) + '\n# P2-99 Tail Marker';
  const { m: mSettled } = fixture(t, `const report = ${JSON.stringify(longReport)};
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_start',message:{role:'assistant'}}));
    for (let i = 0; i < report.length; i += 2000) {
      console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:report.slice(i,i+2000)}}));
    }
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:report}]}}));
    console.log(JSON.stringify({type:'agent_settled',aborted:false}));
    setTimeout(() => process.exit(0), 1050);`, { settledExitGraceSec: 2.5 });
  const rSettled = await mSettled.startRun({ role: 'review_routine', cwd: mSettled.stateDir, prompt: 'review big diff', hardTimeoutSec: 0.8 }).completion;
  assert.equal(rSettled.status, 'completed');
  assert(rSettled.durationMs >= 800, `Expected run to survive past hardTimeoutSec during exit grace, elapsed=${rSettled.durationMs}ms`);
  assert.equal(readFileSync(rSettled.resultPath, 'utf8'), longReport);

  // 2. Active text-only streaming at hardTimeoutSec gets bounded finish grace and completes cleanly
  const { m: mStream } = fixture(t, `const report = ${JSON.stringify(longReport)};
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_start',message:{role:'assistant'}}));
    let pos = 0;
    const emit = () => {
      const chunk = report.slice(pos, pos + 1500);
      pos += 1500;
      if (chunk) console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:chunk}}));
      if (pos >= report.length) {
        clearInterval(iv);
        console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:report}]}}));
        console.log(JSON.stringify({type:'agent_settled',aborted:false}));
        setTimeout(() => process.exit(0), 60);
      }
    };
    emit();
    const iv = setInterval(emit, 130);`, { minHardTimeoutForStreamGraceSec: 0, streamFinishGraceSec: 3, streamFinishGraceRatio: 10, streamDeltaStaleSec: 1.5, settledExitGraceSec: 1.5 });
  const rStream = await mStream.startRun({ role: 'review_deep', cwd: mStream.stateDir, prompt: 'stream finish', hardTimeoutSec: 0.8 }).completion;
  assert.equal(rStream.status, 'completed');
  assert(rStream.durationMs >= 800, `Expected run to finish past hardTimeoutSec via stream grace, elapsed=${rStream.durationMs}ms`);
  assert.equal(readFileSync(rStream.resultPath, 'utf8'), longReport);

  // 3. Streaming >10KB interrupted at hardTimeoutSec (grace=0) preserves full head-to-tail text in result.md while excerpt stays capped
  const { m: mPartial } = fixture(t, `const report = ${JSON.stringify(longReport)};
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_start',message:{role:'assistant'}}));
    for (let i = 0; i < report.length; i += 2500) {
      console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:report.slice(i,i+2500)}}));
    }
    setInterval(() => {}, 1000);`, { minHardTimeoutForStreamGraceSec: 30, settledExitGraceSec: 0.1 });
  const rPartial = await mPartial.startRun({ role: 'review_routine', cwd: mPartial.stateDir, prompt: 'cut mid-stream', hardTimeoutSec: 0.55 }).completion;
  assert.equal(rPartial.status, 'failed');
  assert.equal(rPartial.error, 'Hard timeout exceeded');
  const partialMd = readFileSync(rPartial.resultPath, 'utf8');
  assert(partialMd.includes('# P1-01 Head Marker'), 'Expected result.md to retain report head');
  assert(partialMd.includes('# P2-99 Tail Marker'), 'Expected result.md to retain report tail');
  assert(partialMd.length > 11000, 'Expected full report persisted in result.md');
  assert(rPartial.excerpt.length <= 2500, 'Expected excerpt to stay bounded at 2500 chars');

  // 4. toolcall_delta does NOT receive text-finish grace and terminates promptly at hardTimeoutSec
  const t0 = Date.now();
  const { m: mTool } = fixture(t, `console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_start',message:{role:'assistant'}}));
    setInterval(() => {
      console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'toolcall_delta',contentIndex:0,delta:'{"cmd":"echo hi"}'}}));
    }, 50);`, { minHardTimeoutForStreamGraceSec: 0, streamFinishGraceSec: 5, streamFinishGraceRatio: 10, streamDeltaStaleSec: 2 });
  const rTool = await mTool.startRun({ role: 'implement_hard', cwd: mTool.stateDir, prompt: 'tool loop', hardTimeoutSec: 0.45 }).completion;
  assert.equal(rTool.status, 'failed');
  assert.equal(rTool.error, 'Hard timeout exceeded');
  assert(Date.now() - t0 < 2000, 'Expected toolcall_delta not to trigger stream finish grace');

  // 5. message_end(stop) alone (without agent_settled) still gets bounded exit grace
  const { m: mStopOnly } = fixture(t, `const report = ${JSON.stringify(longReport)};
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_start',message:{role:'assistant'}}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:report}]}}));
    setTimeout(() => process.exit(0), 650);`, { settledExitGraceSec: 2 });
  const rStopOnly = await mStopOnly.startRun({ role: 'review_routine', cwd: mStopOnly.stateDir, prompt: 'stop only exit', hardTimeoutSec: 0.5 }).completion;
  assert.equal(rStopOnly.status, 'completed');
  assert(rStopOnly.durationMs >= 500, `Expected message_end(stop) exit grace, elapsed=${rStopOnly.durationMs}ms`);
  assert.equal(readFileSync(rStopOnly.resultPath, 'utf8'), longReport);

  // 6. Settled process that hangs past settledExitGraceSec first receives grace then is killed while preserving full finalText
  const { m: mHungSettled } = fixture(t, `const report = ${JSON.stringify(longReport)};
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_start',message:{role:'assistant'}}));
    for (let i = 0; i < report.length; i += 2500) {
      console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:report.slice(i,i+2500)}}));
    }
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:report}]}}));
    console.log(JSON.stringify({type:'agent_settled',aborted:false}));
    setInterval(() => {}, 1000);`, { settledExitGraceSec: 1.2 });
  const rHung = await mHungSettled.startRun({ role: 'review_routine', cwd: mHungSettled.stateDir, prompt: 'hung after settle', hardTimeoutSec: 0.9 }).completion;
  assert.equal(rHung.status, 'failed');
  assert(rHung.durationMs >= 1100, `Expected grace before forced kill, elapsed=${rHung.durationMs}ms`);
  const hungMd = readFileSync(rHung.resultPath, 'utf8');
  assert(hungMd.includes('# P1-01 Head Marker'), 'Expected full finalText head preserved on forced kill');
  assert(hungMd.includes('# P2-99 Tail Marker'), 'Expected full finalText tail preserved on forced kill');
});
test('hard timeout grace blocks post-deadline fallback, enforces cap, and terminates immediately on new turn or tool call', async t => {
  const longReport = 'Verdict: NEEDS_FIX\n# P1-01 Preserved Head\n' + 'C'.repeat(9500) + '\n# P2-99 Preserved Tail';

  // 1. Provider 503 during stream grace must NOT relaunch fallbackModel or wipe preserved report
  const { dir: fbDir, m: mFb } = fixture(t, `const fs = require('fs');
    const report = ${JSON.stringify(longReport)};
    fs.appendFileSync('launches.log', 'launch\\n');
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_start',message:{role:'assistant'}}));
    let sent = 0;
    const iv = setInterval(() => {
      const chunk = report.slice(sent, sent + 3200);
      sent += 3200;
      if (chunk) console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:chunk}}));
      if (sent >= report.length) {
        clearInterval(iv);
        setTimeout(() => { console.error('503 service overloaded'); process.exit(1); }, 350);
      }
    }, 80);`, { minHardTimeoutForStreamGraceSec: 0, streamFinishGraceSec: 3, streamFinishGraceRatio: 10, streamDeltaStaleSec: 2 });
  mFb.roleRegistry.upsert({ id: 'review_routine', model: 'openai/primary', fallbackModel: 'other/fallback' });
  const rFb = await mFb.startRun({ role: 'review_routine', cwd: fbDir, prompt: 'review with fallback', hardTimeoutSec: 0.45 }).completion;
  assert.equal(rFb.status, 'failed');
  assert.equal(rFb.fallbackUsed, undefined);
  assert.equal(readFileSync(join(fbDir, 'launches.log'), 'utf8').trim().split('\n').length, 1, 'Must not relaunch fallback after hardTimeoutSec');
  const fbMd = readFileSync(rFb.resultPath, 'utf8');
  assert(fbMd.includes('# P1-01 Preserved Head'));
  assert(fbMd.includes('# P2-99 Preserved Tail'));

  // 2. Continuous fresh streaming past streamFinishGraceSec absolute cap must terminate and preserve output
  const { m: mCap } = fixture(t, `console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_start',message:{role:'assistant'}}));
    let n = 0;
    setInterval(() => {
      console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'chunk-' + (++n) + '\\n'}}));
    }, 50);`, { minHardTimeoutForStreamGraceSec: 0, streamFinishGraceSec: 0.35, streamFinishGraceRatio: 10, streamDeltaStaleSec: 1 });
  const rCap = await mCap.startRun({ role: 'review_routine', cwd: mCap.stateDir, prompt: 'infinite stream', hardTimeoutSec: 0.65 }).completion;
  assert.equal(rCap.status, 'failed');
  assert.equal(rCap.error, 'Hard timeout exceeded');
  assert(rCap.durationMs >= 900, `Expected run to consume stream grace cap before stopping, elapsed=${rCap.durationMs}ms`);
  assert(readFileSync(rCap.resultPath, 'utf8').includes('chunk-1'));

  // 3. Starting a tool call or new turn after entering grace terminates immediately
  const { m: mEscape } = fixture(t, `console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_start',message:{role:'assistant'}}));
    let n = 0;
    const iv = setInterval(() => {
      n++;
      if (n <= 7) {
        console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'part-' + n + '\\n'}}));
      } else {
        clearInterval(iv);
        console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'late1',toolName:'read',args:{path:'README.md'}}));
      }
    }, 70);`, { minHardTimeoutForStreamGraceSec: 0, streamFinishGraceSec: 5, streamFinishGraceRatio: 10, streamDeltaStaleSec: 2 });
  const rEscape = await mEscape.startRun({ role: 'review_routine', cwd: mEscape.stateDir, prompt: 'late tool escape', hardTimeoutSec: 0.35, softTimeoutSec: 999 }).completion;
  assert.equal(rEscape.status, 'failed');
  assert.equal(rEscape.error, 'Hard timeout exceeded');
  assert.equal(rEscape.softTimeoutExceeded, undefined, 'Stream grace must not fabricate softTimeoutExceeded when softTimeoutSec was not reached');
  assert(rEscape.durationMs < 2000, `Expected immediate termination on late tool call, elapsed=${rEscape.durationMs}ms`);
});
test('settling runs avoid false stall and finish cleanly via startAndWait short settle buffer', async t => {
  const { dir, m } = fixture(t, `console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'## 第二轮增量复审结论：Approve\\nDone.'}]}}));
    console.log(JSON.stringify({type:'agent_settled',aborted:false}));
    setTimeout(() => process.exit(0), 950);`, { settledExitGraceSec: 4, inspectTree: async () => ({ alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 0, activeChildren: [], childrenArgs: [], externalBuildDaemons: [] }) });
  const postSettleHealths = [];
  let sawSettledWhileRunning = false;
  m.on('change', r => {
    if (r.status === 'running' && r.settled) sawSettledWhileRunning = true;
    if (sawSettledWhileRunning && postSettleHealths.at(-1) !== r.health) postSettleHealths.push(r.health);
  });
  const res = await startAndWait(m, { role: 'review_routine', cwd: dir, prompt: 'check settle', mode: 'auto', syncWaitSec: 0.9, idleTimeoutSec: 0.25 });
  assert.equal(res.run.status, 'completed');
  assert(sawSettledWhileRunning, 'Expected run.settled=true while waiting for Pi process cleanup');
  assert(!postSettleHealths.includes('stalled'), `Settling process must not trigger stalled, saw: ${postSettleHealths.join(' -> ')}`);
  assert.match(res.run.verdict, /第二轮增量复审结论：Approve/);

  // message_end(stop) alone (without agent_settled) also suppresses false stall during exit cleanup
  const { dir: d2, m: m2 } = fixture(t, `console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Verdict: APPROVE'}]}}));
    setTimeout(() => process.exit(0), 650);`, { settledExitGraceSec: 4, inspectTree: async () => ({ alive: true, rootCpu: 0, descendantCpu: 0, totalCpu: 0, childCount: 0, activeChildren: [], childrenArgs: [], externalBuildDaemons: [] }) });
  const stopHealths = [];
  let sawStopSettled = false;
  m2.on('change', r => {
    if (r.status === 'running' && r.settled) sawStopSettled = true;
    if (sawStopSettled && stopHealths.at(-1) !== r.health) stopHealths.push(r.health);
  });
  const r2 = await m2.startRun({ role: 'review_routine', cwd: d2, prompt: 'stop only settle', idleTimeoutSec: 0.2 }).completion;
  assert.equal(r2.status, 'completed');
  assert(sawStopSettled, 'Expected message_end(stop) to mark run as settled');
  assert(!stopHealths.includes('stalled'), `message_end(stop) exit cleanup must not stall, saw: ${stopHealths.join(' -> ')}`);
});
test('pruneHistory enforces run count and events.jsonl byte caps while protecting active and recent runs', t => {
  const { dir, m } = fixture(t, `console.log('{"type":"agent_settled"}')`, { autoPrune: false });
  const now = Date.now();
  const seed = (id, { status = 'completed', ageMs = 3600_000, evBytes = 4096 } = {}) => {
    const rd = join(dir, 'runs', id);
    mkdirSync(rd, { recursive: true });
    const ts = now - ageMs;
    writeFileSync(join(rd, 'result.md'), `report-${id}`);
    writeFileSync(join(rd, 'events.jsonl'), 'x'.repeat(evBytes));
    writeFileSync(join(rd, 'meta.json'), JSON.stringify({
      runId: id, role: 'review_routine', status, health: status === 'running' ? 'healthy' : 'ended',
      startedAt: ts - 1000, endedAt: status === 'running' ? undefined : ts, ownerPid: process.pid,
      resultPath: join(rd, 'result.md'), eventsPath: join(rd, 'events.jsonl'),
    }));
  };
  seed('run-active', { status: 'running', ageMs: 7200_000, evBytes: 8000 });
  seed('run-old-1', { ageMs: 7200_000, evBytes: 5000 });
  seed('run-old-2', { ageMs: 5400_000, evBytes: 5000 });
  seed('run-old-3', { ageMs: 3600_000, evBytes: 5000 });
  seed('run-recent', { ageMs: 30_000, evBytes: 5000 });

  const before = m.getStorageStats();
  assert.equal(before.runCount, 5);
  assert.equal(before.finishedCount, 4);
  assert.equal(before.eventsBytes, 28000);

  const p1 = m.pruneHistory({ maxHistoryRuns: 3, maxEventsBytes: 6000, preserveRecentEventsMs: 15 * 60 * 1000 });
  assert.equal(p1.removedRuns, 1);
  assert(!existsSync(join(dir, 'runs', 'run-old-1')));
  assert(existsSync(join(dir, 'runs', 'run-active', 'events.jsonl')), 'Must never prune active run');
  assert.equal(p1.prunedEvents, 2);
  assert(!existsSync(join(dir, 'runs', 'run-old-2', 'events.jsonl')));
  assert(!existsSync(join(dir, 'runs', 'run-old-3', 'events.jsonl')));
  assert.equal(readFileSync(join(dir, 'runs', 'run-old-2', 'result.md'), 'utf8'), 'report-run-old-2', 'Must preserve result.md when pruning events.jsonl');
  assert(existsSync(join(dir, 'runs', 'run-recent', 'events.jsonl')), 'Must protect recently finished events.jsonl');

  const p2 = m.pruneHistory({ maxHistoryRuns: 80, maxEventsBytes: 0, preserveRecentEventsMs: 0, pruneAllEvents: true });
  assert.equal(p2.prunedEvents, 1);
  assert(!existsSync(join(dir, 'runs', 'run-recent', 'events.jsonl')));
  assert(existsSync(join(dir, 'runs', 'run-active', 'events.jsonl')));
  const prunedMeta = m.getRun('run-recent');
  assert.equal(prunedMeta.eventsPath, null);
  assert.equal(prunedMeta.eventsPruned, true);

  // Safety checks: default autoPrune keeps >80 finished reports intact, never follows external eventsPath or mismatched runId
  const externalFile = join(dir, 'outside-events.jsonl');
  writeFileSync(externalFile, 'precious-outside-data');
  const spoofDir = join(dir, 'runs', 'spoof-dir');
  mkdirSync(spoofDir, { recursive: true });
  writeFileSync(join(spoofDir, 'events.jsonl'), 'spoof-local');
  writeFileSync(join(spoofDir, 'meta.json'), JSON.stringify({
    runId: 'run-active', status: 'completed', endedAt: now - 9000_000,
    eventsPath: externalFile,
  }));
  const extRefDir = join(dir, 'runs', 'ext-ref-dir');
  mkdirSync(extRefDir, { recursive: true });
  writeFileSync(join(extRefDir, 'events.jsonl'), 'local-ev');
  writeFileSync(join(extRefDir, 'meta.json'), JSON.stringify({
    runId: 'ext-ref-dir', status: 'completed', endedAt: now - 9000_000,
    eventsPath: externalFile,
  }));
  for (let i = 0; i < 90; i++) seed(`bulk-${i}`, { ageMs: 7200_000 + i * 1000, evBytes: 100 });
  const mAuto = new PiRunManager({ stateDir: dir, autoPrune: true });
  t.after(() => mAuto.shutdown());
  assert(existsSync(join(dir, 'runs', 'bulk-89', 'result.md')), 'Default autoPrune must NOT delete finished report directories');
  assert(existsSync(join(dir, 'runs', 'run-active', 'events.jsonl')), 'Mismatched meta.runId must never touch active run');
  const pExt = mAuto.pruneHistory({ maxEventsBytes: 0, preserveRecentEventsMs: 0, pruneAllEvents: true });
  assert.equal(pExt.removedRuns, 0, 'pruneAllEvents must never remove run directories');
  assert(existsSync(externalFile), 'Prune must never delete external eventsPath outside the run directory');
  assert(!existsSync(join(extRefDir, 'events.jsonl')), 'Prune must delete the canonical local events.jsonl');
});
test('completed run with empty final text does not fabricate an interrupted report or republish prior interim verdicts', async t => {
  const { dir, m } = fixture(t, `console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Verdict: APPROVE (interim)'}]}}));
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'toolCall',name:'read'}]}}));
    console.log(JSON.stringify({type:'agent_settled',aborted:false}));`);
  const r = await m.startRun({ role: 'explore_fast', cwd: dir, prompt: 'quiet' }).completion;
  assert.equal(r.status, 'completed');
  assert.equal(r.verdict, '');
  assert.equal(readFileSync(r.resultPath, 'utf8'), '');
});
test('allowMcp and allowedMcpServers enable read-only MCP while blocking node_repl and survive resumeRunId', async t => {
  const { dir, m } = fixture(t, `const fs=require('fs');const args=process.argv.slice(2);
    fs.appendFileSync('mcp-argv.log', JSON.stringify(args)+'\\n');
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'triage ok'}]}}));`);
  const r1 = await m.startRun({ role: 'review_routine', cwd: dir, prompt: 'check crashlytics', allowedMcpServers: ['firebase', 'app-store-connect'] }).completion;
  assert.equal(r1.status, 'completed');
  assert.equal(r1.allowMcp, true);
  assert.deepEqual(r1.allowedMcpServers, ['firebase', 'app-store-connect']);
  const argv1 = JSON.parse(readFileSync(join(dir, 'mcp-argv.log'), 'utf8').trim().split('\n')[0]);
  assert(!argv1.includes('--no-mcp'));
  const excl1 = argv1[argv1.indexOf('--exclude-tools') + 1].split(',');
  assert(excl1.includes('edit') && excl1.includes('write') && excl1.includes('bash') && excl1.includes('codemode'));
  assert(excl1.includes('mcp__node_repl') && excl1.includes('mcp__node_repl__*'));
  assert(!excl1.includes('mcp') && !excl1.includes('mcp__*'));
  assert.match(argv1[argv1.indexOf('--append-system-prompt') + 1], /firebase, app-store-connect/);

  // Resuming inherits allowMcp + allowedMcpServers automatically
  const r2 = await m.startRun({ resumeRunId: r1.runId, prompt: 'follow up' }).completion;
  assert.equal(r2.allowMcp, true);
  assert.deepEqual(r2.allowedMcpServers, ['firebase', 'app-store-connect']);
  const argv2 = JSON.parse(readFileSync(join(dir, 'mcp-argv.log'), 'utf8').trim().split('\n')[1]);
  assert(!argv2.includes('--no-mcp'));

  // Explicitly disabling MCP on a non-readOnly role passes --no-mcp and excludes mcp__*
  const r3 = await m.startRun({ role: 'implement_logic', cwd: dir, prompt: 'offline edit', allowMcp: false }).completion;
  assert.equal(r3.allowMcp, false);
  const argv3 = JSON.parse(readFileSync(join(dir, 'mcp-argv.log'), 'utf8').trim().split('\n')[2]);
  assert(argv3.includes('--no-mcp'));
  assert(argv3[argv3.indexOf('--exclude-tools') + 1].split(',').includes('mcp__*'));

  // Resuming a no-MCP run with whitespace-only allowedMcpServers keeps MCP disabled
  const r3b = await m.startRun({ resumeRunId: r3.runId, prompt: 'still no mcp', allowedMcpServers: ['  '] }).completion;
  assert.equal(r3b.allowMcp, false);
  assert.deepEqual(r3b.allowedMcpServers, []);
  const argv3b = JSON.parse(readFileSync(join(dir, 'mcp-argv.log'), 'utf8').trim().split('\n')[3]);
  assert(argv3b.includes('--no-mcp'));

  // Resuming a no-MCP run with explicit allowedMcpServers enables MCP and passes scope prompt
  const r4 = await m.startRun({ resumeRunId: r3.runId, prompt: 'now inspect firebase', allowedMcpServers: ['firebase'] }).completion;
  assert.equal(r4.allowMcp, true);
  assert.deepEqual(r4.allowedMcpServers, ['firebase']);
  const argv4 = JSON.parse(readFileSync(join(dir, 'mcp-argv.log'), 'utf8').trim().split('\n')[4]);
  assert(!argv4.includes('--no-mcp'));
  assert.match(argv4[argv4.indexOf('--append-system-prompt') + 1], /firebase/);
});
test('mid-run quota error seamlessly falls back on persistent sessions while preserving session and progress; ephemeral mid-run does not replay', async t => {
  const { dir, m } = fixture(t, `const fs=require('fs');const args=process.argv.slice(2);
    fs.appendFileSync('fb.log', JSON.stringify(args)+'\\n');
    const model = args[args.indexOf('--model')+1];
    const sid = args.includes('--session-id') ? args[args.indexOf('--session-id')+1] : null;
    if (model === 'primary/quota-mid') {
      console.log(JSON.stringify({type:'turn_start'}));
      console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'t1',toolName:'read',args:{path:'a.js'}}));
      console.log(JSON.stringify({type:'tool_execution_end',toolCallId:'t1',toolName:'read',durationMs:12,isError:false}));
      console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'The ChatGPT user has reached their Subscription Sharing usage limit.',content:[]}}));
      process.exit(0);
    }
    if (model.startsWith('primary/quota-zero')) {
      console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'This model is no longer available for your account.',content:[]}}));
      process.exit(0);
    }
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Verdict: APPROVE via='+model+' sid='+sid}]}}));`);
  m.roleRegistry.upsert({ id: 'review_deep', model: 'primary/quota-mid', fallbackModel: 'backup/model-b', sessionMode: 'persistent' });
  const rMid = await m.startRun({ role: 'review_deep', cwd: dir, prompt: 'deep review diff' }).completion;
  assert.equal(rMid.status, 'completed');
  assert.equal(rMid.fallbackUsed, 'backup/model-b');
  assert.equal(rMid.model, 'backup/model-b');
  assert.equal(rMid.toolCount, 1, 'Expected carried-over toolCount from primary run');
  assert.equal(rMid.turnCount, 2, 'Expected accumulated turnCount across fallback');
  assert(rMid.timeline.some(ev => ev.type === 'bridge_fallback'));
  const [a1, a2] = readFileSync(join(dir, 'fb.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(a1[a1.indexOf('--session-id') + 1], a2[a2.indexOf('--session-id') + 1], 'Mid-run fallback must reuse the exact persistent sessionId');
  assert.match(a2.at(-1), /Continue from the existing session context/);
  assert(!a2.at(-1).includes('Subscription Sharing'), 'Mid-run fallback prompt must not interpolate raw upstream error text');
  assert.match(readFileSync(rMid.resultPath, 'utf8'), /APPROVE via=backup\/model-b/);

  // Turn-0 discontinued model on fresh persistent session rotates to a clean session and preserves original prompt
  m.roleRegistry.upsert({ id: 'review_routine', model: 'primary/quota-zero', fallbackModel: 'backup/model-b', sessionMode: 'persistent' });
  const rZero = await m.startRun({ role: 'review_routine', cwd: dir, prompt: 'initial prompt text' }).completion;
  assert.equal(rZero.status, 'completed');
  assert.equal(rZero.fallbackUsed, 'backup/model-b');
  const allCalls = readFileSync(join(dir, 'fb.log'), 'utf8').trim().split('\n').map(JSON.parse);
  const [z1, z2] = allCalls.slice(2, 4);
  assert.notEqual(z1[z1.indexOf('--session-id') + 1], z2[z2.indexOf('--session-id') + 1], 'Turn-0 fresh persistent fallback should use a clean session');
  assert.match(z2.at(-1), /initial prompt text/);

  // Ephemeral session mid-run failure (toolCount > 0, no session) must NOT replay from scratch
  m.roleRegistry.upsert({ id: 'explore_fast', model: 'primary/quota-mid', fallbackModel: 'backup/model-b', sessionMode: 'ephemeral' });
  const rEph = await m.startRun({ role: 'explore_fast', cwd: dir, prompt: 'ephemeral scan' }).completion;
  assert.equal(rEph.status, 'failed');
  assert.equal(rEph.fallbackUsed, undefined);

  // Same-model fallback target (including :thinking suffix differences) must not loop
  m.roleRegistry.upsert({ id: 'review_deep', model: 'primary/quota-zero:high', fallbackModel: 'primary/quota-zero', sessionMode: 'persistent' });
  const rSame = await m.startRun({ role: 'review_deep', cwd: dir, prompt: 'same model' }).completion;
  assert.equal(rSame.status, 'failed');
  assert.equal(rSame.fallbackUsed, undefined);

  // Mid-run non-provider failure with unrelated stderr containing "429" or "Disk quota exceeded" must NOT trigger fallback
  const { dir: dirNeg, m: mNeg } = fixture(t, `const fs=require('fs');const args=process.argv.slice(2);
    fs.appendFileSync('neg.log', JSON.stringify(args)+'\\n');
    console.error('Previous tool saw HTTP 429 and Disk quota exceeded');
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'n1',toolName:'bash',args:{command:'echo hi'}}));
    console.log(JSON.stringify({type:'tool_execution_end',toolCallId:'n1',toolName:'bash',durationMs:5,isError:false}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'Worker reached its execution limit',content:[]}}));
    process.exit(1);`);
  mNeg.roleRegistry.upsert({ id: 'implement_logic', model: 'primary/a', fallbackModel: 'backup/b', sessionMode: 'persistent' });
  const rNeg = await mNeg.startRun({ role: 'implement_logic', cwd: dirNeg, prompt: 'do work' }).completion;
  assert.equal(rNeg.status, 'failed');
  assert.equal(rNeg.fallbackUsed, undefined);
  assert.equal(readFileSync(join(dirNeg, 'neg.log'), 'utf8').trim().split('\n').length, 1);

  // Mid-run fallback preserves missing-session warning on stderr (isResumed=true) and respects pending cancel.json
  const { dir: dirWarn, m: mWarn } = fixture(t, `const fs=require('fs');const args=process.argv.slice(2);
    const model = args[args.indexOf('--model')+1];
    const sid = args[args.indexOf('--session-id')+1];
    if (model === 'primary/warn') {
      console.log(JSON.stringify({type:'turn_start'}));
      console.log(JSON.stringify({type:'tool_execution_start',toolCallId:'w1',toolName:'read',args:{path:'a.js'}}));
      console.log(JSON.stringify({type:'tool_execution_end',toolCallId:'w1',toolName:'read',durationMs:5,isError:false}));
      console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'The ChatGPT user has reached their Subscription Sharing usage limit.',content:[]}}));
      process.exit(0);
    }
    console.error("Warning: No project session found with id '" + sid + "'; creating a new session with that id.");
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Verdict: PASS'}]}}));`);
  mWarn.roleRegistry.upsert({ id: 'review_deep', model: 'primary/warn', fallbackModel: 'backup/warn', sessionMode: 'persistent' });
  const rWarn = await mWarn.startRun({ role: 'review_deep', cwd: dirWarn, prompt: 'check warn' }).completion;
  assert.equal(rWarn.status, 'completed');
  assert.match(rWarn.stderrTail || '', /No project session found/, 'Mid-run fallback must keep missing-session warning visible');

  // Pending cancel.json blocks fallback relaunch if primary exits right after cancel request is written
  const { dir: dirCan, m: mCan } = fixture(t, `const fs=require('fs');const path=require('path');const args=process.argv.slice(2);
    fs.appendFileSync('can.log', JSON.stringify(args)+'\\n');
    const runsDir = path.join(process.cwd(), 'runs');
    const runDir = fs.readdirSync(runsDir)[0];
    fs.writeFileSync(path.join(runsDir, runDir, 'cancel.json'), JSON.stringify({reason:'External cancel before fallback'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'The ChatGPT user has reached their Subscription Sharing usage limit.',content:[]}}));
    process.exit(0);`, { watchdogIntervalMs: 5000 });
  mCan.roleRegistry.upsert({ id: 'review_deep', model: 'primary/can', fallbackModel: 'backup/can', sessionMode: 'persistent' });
  const rCan = await mCan.startRun({ role: 'review_deep', cwd: dirCan, prompt: 'cancel race' }).completion;
  assert.equal(rCan.status, 'cancelled');
  assert.equal(rCan.fallbackUsed, undefined);
  assert.equal(readFileSync(join(dirCan, 'can.log'), 'utf8').trim().split('\n').length, 1);
});
test('consecutive auto_retry_start triggers stalled, heals on thinking_delta, and ignores bare attempt number after progress', async t => {
  // 1. Same run transitions healthy -> stalled (3 consecutive retries) -> healthy (thinking_delta) -> completed
  const { m: mHeal, start: startHeal } = fixture(t, `
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'an internal error occurred (1)',content:[]}}));
    console.log(JSON.stringify({type:'auto_retry_start',attempt:1,maxAttempts:5,delayMs:60000,errorMessage:'an internal error occurred (1)'}));
    setTimeout(()=>console.log(JSON.stringify({type:'auto_retry_start',attempt:2,maxAttempts:5,delayMs:60000,errorMessage:'an internal error occurred (2)'})), 40);
    setTimeout(()=>console.log(JSON.stringify({type:'auto_retry_start',attempt:3,maxAttempts:5,delayMs:60000,errorMessage:'an internal error occurred (3)'})), 80);
    setTimeout(()=>{
      console.log(JSON.stringify({type:'message_start',message:{role:'assistant'}}));
      console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'thinking_delta',contentIndex:0,delta:'reasoning resumed'}}));
    }, 320);
    setTimeout(()=>{
      console.log(JSON.stringify({type:'auto_retry_end',attempt:3,success:true}));
      console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Verdict: PASS'}]}}));
      process.exit(0);
    }, 650);
  `);
  const healHealths = [];
  let stalledSnap = null;
  let healedBeforeRetryEnd = false;
  mHeal.on('change', r => {
    if (r.health && healHealths.at(-1) !== r.health) healHealths.push(r.health);
    if (r.health === 'stalled' && !stalledSnap) stalledSnap = structuredClone(r);
    if (stalledSnap && r.health === 'healthy' && !(r.timeline || []).some(ev => ev.type === 'auto_retry_end')) {
      healedBeforeRetryEnd = true;
    }
  });
  const healed = await startHeal({ role: 'review_deep', idleTimeoutSec: 300 }).completion;
  assert.equal(healed.status, 'completed');
  assert.ok(stalledSnap, 'Expected run to enter stalled on 3rd consecutive retry');
  assert.equal(healedBeforeRetryEnd, true, 'Expected thinking_delta to heal stalled -> healthy before auto_retry_end arrives');
  assert.equal(stalledSnap.retrying, true);
  assert.equal(stalledSnap.consecutiveRetries, 3);
  assert.equal(stalledSnap.retryAttempt, 3);
  assert.equal(stalledSnap.retryMaxAttempts, 5);
  assert.match(stalledSnap.lastRetryError, /an internal error occurred \(3\)/);
  assert.deepEqual(healHealths.slice(0, 3), ['healthy', 'stalled', 'healthy'], `Expected healthy -> stalled -> healthy healing, saw: ${healHealths.join(' -> ')}`);
  assert.equal(healed.retrying, false);
  assert.equal(healed.consecutiveRetries, 0);

  // 2. Progress (text_delta) resets consecutiveRetries so a subsequent attempt:3 from Pi does NOT falsely trigger stalled
  const { m: mSeq, start: startSeq } = fixture(t, `
    console.log(JSON.stringify({type:'turn_start'}));
    console.log(JSON.stringify({type:'auto_retry_start',attempt:1,maxAttempts:5,delayMs:15000,errorMessage:'err 1'}));
    setTimeout(()=>console.log(JSON.stringify({type:'auto_retry_start',attempt:2,maxAttempts:5,delayMs:15000,errorMessage:'err 2'})), 40);
    setTimeout(()=>console.log(JSON.stringify({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'real progress'}})), 80);
    setTimeout(()=>console.log(JSON.stringify({type:'auto_retry_start',attempt:3,maxAttempts:5,delayMs:15000,errorMessage:'err 3'})), 120);
    setTimeout(()=>{
      console.log(JSON.stringify({type:'auto_retry_end',attempt:3,success:true}));
      console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'Verdict: PASS'}]}}));
      process.exit(0);
    }, 320);
  `);
  const seqHealths = [];
  mSeq.on('change', r => { if (r.health && seqHealths.at(-1) !== r.health) seqHealths.push(r.health); });
  const seqDone = await startSeq({ role: 'review_deep', idleTimeoutSec: 300 }).completion;
  assert.equal(seqDone.status, 'completed');
  assert(!seqHealths.includes('stalled'), `Bare Pi attempt:3 after real progress must not trigger stalled, saw: ${seqHealths.join(' -> ')}`);
});
test('readOnly PiRunManager reports orphaned runs as failed in memory without killing processes or mutating disk', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-ro-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const orphanDir = join(dir, 'runs', 'orphan-ro-1');
  mkdirSync(orphanDir, { recursive: true });
  const metaPath = join(orphanDir, 'meta.json');
  const origMeta = JSON.stringify({
    runId: 'orphan-ro-1', role: 'accept_mobile', status: 'running', health: 'healthy',
    startedAt: Date.now() - 5000, ownerPid: 99999999, pid: process.pid, deviceSerial: 'emu-ro-1', sessionId: 'sess-ro-1',
    resultPath: join(orphanDir, 'result.md'),
  });
  writeFileSync(metaPath, origMeta);
  const { createHash } = await import('node:crypto');
  const lockPath = join(dir, 'device-' + createHash('sha256').update('emu-ro-1').digest('hex'));
  const sessLockPath = join(dir, 'session-' + createHash('sha256').update('sess-ro-1').digest('hex'));
  writeFileSync(lockPath, JSON.stringify({ pid: 99999999, runId: 'orphan-ro-1' }));
  writeFileSync(sessLockPath, JSON.stringify({ pid: 99999999, runId: 'orphan-ro-1' }));

  let killCalled = false;
  const ro = new PiRunManager({
    stateDir: dir, readOnly: true, autoPrune: false,
    killTree: async () => { killCalled = true; },
  });
  const snap = ro.getRun('orphan-ro-1');
  assert.equal(snap.status, 'failed');
  assert.equal(snap.error, 'Previous bridge process exited');
  assert.equal(killCalled, false, 'readOnly getRun must never call killTree');
  assert.equal(readFileSync(metaPath, 'utf8'), origMeta, 'readOnly getRun must not rewrite meta.json');
  assert.equal(existsSync(join(orphanDir, 'result.md')), false, 'readOnly getRun must not write result.md');
  assert.equal(existsSync(lockPath), true, 'readOnly getRun must not delete device lock');
  assert.equal(existsSync(sessLockPath), true, 'readOnly getRun must not delete session lock');
});
test('hard timeout, cancel, and cancel.json race reclaim true reparented orphans while sparing daemon subtrees, daemon-named prompts, argv-only bystanders, Windows roots, and completed runs', { skip: process.platform === 'win32' }, async t => {
  const { execFileSync, spawn } = await import('node:child_process');
  const readPsIds = pid => {
    const out = execFileSync('ps', ['-o', 'ppid=,pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    const [ppid, pgid] = out.split(/\s+/).map(Number);
    return { ppid, pgid };
  };
  const extraCleanupPids = new Set();
  const trackPid = p => { if (Number.isInteger(p) && p > 1) extraCleanupPids.add(p); };
  const cleanupPidLog = logPath => {
    try {
      for (const line of readFileSync(logPath, 'utf8').split('\n')) {
        const p = Number(line.trim());
        if (Number.isInteger(p) && p > 1) { try { process.kill(p, 'SIGKILL'); } catch {} }
      }
    } catch {}
  };
  t.after(() => {
    for (const p of extraCleanupPids) { try { process.kill(p, 'SIGKILL'); } catch {} }
  });

  // Verify shared daemon matcher distinguishes real daemons (including spaced Android Studio JBR paths) from prompts/commands mentioning them
  assert.equal(isSharedDaemonCommand('/Library/Java/bin/java -Xmx4g -cp ' + 'x'.repeat(280) + ' org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.10'), true);
  assert.equal(isSharedDaemonCommand('/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/java -Xmx4g -cp ' + 'x'.repeat(260) + ' org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.10'), true);
  assert.equal(isSharedDaemonCommand('/Applications/Android Studio Preview.app/Contents/jbr/Contents/Home/bin/java -Xmx2g org.jetbrains.kotlin.daemon.KotlinCompileDaemon'), true);
  assert.equal(isSharedDaemonCommand('/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/java -version'), false);
  assert.equal(isSharedDaemonCommand('/opt/homebrew/bin/adb -L tcp:5037 fork-server server'), true);
  assert.equal(isSharedDaemonCommand('/Applications/Xcode 16.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator'), true);
  assert.equal(isSharedDaemonCommand('/usr/local/bin/node /opt/pi -p -- "Inspect /Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/java GradleDaemon, CoreSimulatorService, Simulator.app/Contents/MacOS/Simulator and adb fork-server"'), false);
  assert.equal(isSharedDaemonCommand('/usr/local/bin/rg foo/java GradleDaemon'), false);
  assert.equal(isSharedDaemonCommand('/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild -scheme App'), false);

  // 1. Hard timeout: true reparented orphan + Xcode.app xcodebuild reclaimed;
  //    spaced-path Android Studio JBR >300-char java GradleDaemon (detached + child worker inheriting AGY_PI_RUN_ID + same-PGID) & argv-only bystander spared;
  //    Pi root whose prompt mentions GradleDaemon & CoreSimulatorService is STILL terminated!
  const { dir, m } = fixture(t, `
    const fs = require('fs');
    const path = require('path');
    const { spawn, execFileSync } = require('child_process');
    if (!process.env.AGY_PI_RUN_ID) { console.error('MISSING_RUN_TAG'); process.exit(2); }
    const logPid = p => fs.appendFileSync('pids.log', String(p) + '\\n');
    const javaBin = path.join(process.cwd(), 'Android Studio.app', 'Contents', 'jbr', 'Contents', 'Home', 'bin', 'java');
    const spawnReparented = (bin, codeStr, extraArgs) => {
      const helper = 'const { spawn } = require("child_process"); const [bin, codeStr, argsJson] = process.argv.slice(1); const w = spawn(bin, ["-e", codeStr, "--", ...JSON.parse(argsJson)], { detached: true, stdio: "ignore" }); w.unref(); process.stdout.write(String(w.pid));';
      const p = Number(execFileSync(process.execPath, ['-e', helper, bin, codeStr, JSON.stringify(extraArgs)], { encoding: 'utf8' }).trim());
      logPid(p);
      return p;
    };
    const longClasspath = '-cp ' + 'x'.repeat(280) + ' org.gradle.launcher.daemon.bootstrap.GradleDaemon';
    const orphanWorkerPid = spawnReparented(process.execPath, 'setInterval(()=>{}, 1000)', ['detached-build-worker']);
    const fakeXcodebuildPid = spawnReparented(process.execPath, 'setInterval(()=>{}, 1000)', ['/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild', '-scheme', 'App']);
    // Detached GradleDaemon (launched via spaced Android Studio JBR path) spawns its own plain worker (no GradleDaemon in worker args, inherits AGY_PI_RUN_ID)
    const daemonCode = 'const fs=require("fs"); const { spawn }=require("child_process"); const w=spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)", "--", "plain-gradle-worker"], { detached: false, stdio: "ignore" }); w.unref(); fs.appendFileSync("pids.log", w.pid + String.fromCharCode(10)); fs.writeFileSync("daemon-worker.pid", String(w.pid)); setInterval(()=>{}, 1000);';
    const detachedGradlePid = spawnReparented(javaBin, daemonCode, [longClasspath]);
    // Same-PGID shared GradleDaemon tests that killProcessTree guards -pgid when a shared daemon shares the group
    const samePgidGradle = spawn(javaBin, ['-e', 'setInterval(()=>{}, 1000)', '--', longClasspath], { detached: false, stdio: 'ignore' });
    samePgidGradle.unref();
    logPid(samePgidGradle.pid);
    fs.writeFileSync('pids.json', JSON.stringify({
      piPid: process.pid, orphanWorkerPid, fakeXcodebuildPid, detachedGradlePid,
      samePgidGradlePid: samePgidGradle.pid, tag: process.env.AGY_PI_RUN_ID,
    }));
    console.log(JSON.stringify({ type: 'turn_start' }));
    setInterval(() => {}, 1000);
  `);
  const jbrBinDir = join(dir, 'Android Studio.app', 'Contents', 'jbr', 'Contents', 'Home', 'bin');
  mkdirSync(jbrBinDir, { recursive: true });
  symlinkSync(process.execPath, join(jbrBinDir, 'java'));
  t.after(() => cleanupPidLog(join(dir, 'pids.log')));
  const daemonPrompt = 'Inspect GradleDaemon, KotlinCompileDaemon, CoreSimulatorService, Simulator.app/Contents/MacOS/Simulator, and adb fork-server memory usage';
  const { run, completion } = m.startRun({ role: 'implement_hard', cwd: dir, prompt: daemonPrompt, hardTimeoutSec: 2.0 });
  await until(() => existsSync(join(dir, 'pids.json')) && existsSync(join(dir, 'daemon-worker.pid')));
  const pids = JSON.parse(readFileSync(join(dir, 'pids.json'), 'utf8'));
  const daemonWorkerPid = Number(readFileSync(join(dir, 'daemon-worker.pid'), 'utf8').trim());
  for (const p of [pids.orphanWorkerPid, pids.fakeXcodebuildPid, pids.detachedGradlePid, daemonWorkerPid, pids.samePgidGradlePid]) trackPid(p);
  assert.equal(pids.tag, run.runId);
  // Spawn an unrelated bystander passing literal AGY_PI_RUN_ID=<runId> ONLY in CLI args (not env)
  const bystander = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)', '--', `AGY_PI_RUN_ID=${run.runId}`], { detached: true, stdio: 'ignore' });
  bystander.unref();
  trackPid(bystander.pid);
  await sleep(100);
  for (const [name, p] of [
    ['orphanWorkerPid', pids.orphanWorkerPid],
    ['fakeXcodebuildPid', pids.fakeXcodebuildPid],
    ['detachedGradlePid', pids.detachedGradlePid],
    ['daemonWorkerPid', daemonWorkerPid],
    ['samePgidGradlePid', pids.samePgidGradlePid],
    ['bystander', bystander.pid],
  ]) {
    assert.equal(pidAlive(p), true, `${name} must be alive before hard timeout`);
  }
  const orphanPs = readPsIds(pids.orphanWorkerPid);
  assert.notEqual(orphanPs.ppid, pids.piPid, 'orphanWorker must be reparented away from Pi');
  assert.notEqual(orphanPs.pgid, pids.piPid, 'orphanWorker must be in its own PGID');
  const samePgidPs = readPsIds(pids.samePgidGradlePid);
  assert.equal(samePgidPs.pgid, pids.piPid, 'samePgidGradle must share Pi PGID to exercise -pgid daemon guard');

  const final = await completion;
  assert.equal(final.status, 'failed');
  assert.equal(final.error, 'Hard timeout exceeded');
  assert.equal(pidAlive(pids.piPid), false, 'Pi root whose prompt mentions GradleDaemon must still be terminated on hard timeout');
  await until(() => !pidAlive(pids.orphanWorkerPid) && !pidAlive(pids.fakeXcodebuildPid), 4000);
  assert.equal(pidAlive(pids.orphanWorkerPid), false, 'Truly reparented detached worker must be reclaimed via AGY_PI_RUN_ID');
  assert.equal(pidAlive(pids.fakeXcodebuildPid), false, 'Xcode.app/xcodebuild worker must be reclaimed (not exempted as shared daemon)');
  assert.equal(pidAlive(pids.detachedGradlePid), true, 'Detached >300-char java GradleDaemon must be spared');
  assert.equal(pidAlive(daemonWorkerPid), true, 'Child worker spawned by GradleDaemon must be spared even when inheriting AGY_PI_RUN_ID');
  assert.equal(pidAlive(pids.samePgidGradlePid), true, 'Same-PGID >300-char java GradleDaemon must be spared by -pgid guard');
  assert.equal(pidAlive(bystander.pid), true, 'Argv-only bystander without AGY_PI_RUN_ID env must NEVER be killed');

  // 2. cancelRun terminates Pi with daemon-named prompt AND reclaims truly reparented orphan
  const { dir: dirCan, m: mCan } = fixture(t, `
    const fs = require('fs');
    const { execFileSync } = require('child_process');
    const code = 'const { spawn } = require("child_process"); const w = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)", "--", "cancel-orphan"], { detached: true, stdio: "ignore" }); w.unref(); process.stdout.write(String(w.pid));';
    const orphanPid = Number(execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' }).trim());
    fs.appendFileSync('cancel.log', orphanPid + '\\n');
    fs.writeFileSync('cancel-pid.txt', String(orphanPid));
    console.log(JSON.stringify({ type: 'turn_start' }));
    setInterval(() => {}, 1000);
  `);
  t.after(() => cleanupPidLog(join(dirCan, 'cancel.log')));
  const canJob = mCan.startRun({ role: 'implement_hard', cwd: dirCan, prompt: daemonPrompt });
  await until(() => existsSync(join(dirCan, 'cancel-pid.txt')));
  const canOrphanPid = Number(readFileSync(join(dirCan, 'cancel-pid.txt'), 'utf8').trim());
  trackPid(canOrphanPid);
  assert.equal(pidAlive(canOrphanPid), true);
  const canFinal = await mCan.cancelRun(canJob.run.runId, 'User cancelled');
  assert.equal(canFinal.status, 'cancelled');
  await until(() => !pidAlive(canOrphanPid), 3000);
  assert.equal(pidAlive(canOrphanPid), false, 'cancelRun must reclaim detached reparented orphan');

  // 3. #closed() direct cancel.json compensation path deterministically invokes killTree(0, 0, { verifyPidOwner: true }) and sweeps detached orphan
  const raceKillCalls = [];
  const { dir: dirRace, m: mRace } = fixture(t, `
    const fs = require('fs');
    const { execFileSync } = require('child_process');
    const code = 'const { spawn } = require("child_process"); const w = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)", "--", "race-orphan"], { detached: true, stdio: "ignore" }); w.unref(); process.stdout.write(String(w.pid));';
    const orphanPid = Number(execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' }).trim());
    fs.appendFileSync('race.log', orphanPid + '\\n');
    fs.writeFileSync('race-pid.txt', String(orphanPid));
    const iv = setInterval(() => {
      if (fs.existsSync('go-exit')) { clearInterval(iv); process.exit(0); }
    }, 20);
  `, {
    watchdogIntervalMs: 5000,
    killTree: async (pid, pgid, opts) => {
      raceKillCalls.push({ pid, pgid, opts });
      return killProcessTree(pid, pgid, opts);
    },
  });
  t.after(() => cleanupPidLog(join(dirRace, 'race.log')));
  const raceJob = mRace.startRun({ role: 'implement_hard', cwd: dirRace, prompt: 'race bg' });
  await until(() => existsSync(join(dirRace, 'race-pid.txt')));
  const raceOrphanPid = Number(readFileSync(join(dirRace, 'race-pid.txt'), 'utf8').trim());
  trackPid(raceOrphanPid);
  // Close fs.watch so cancel.json is guaranteed to be handled by #closed() rather than cancelWatcher
  mRace.jobs.get(raceJob.run.runId)?.cancelWatcher?.close();
  writeFileSync(join(dirRace, 'runs', raceJob.run.runId, 'cancel.json'), JSON.stringify({ reason: 'Late cancel.json on exit' }));
  writeFileSync(join(dirRace, 'go-exit'), '1');
  const raceFinal = await raceJob.completion;
  assert.equal(raceFinal.status, 'cancelled');
  assert.equal(raceKillCalls.length, 1);
  assert.equal(raceKillCalls[0].pid, 0);
  assert.equal(raceKillCalls[0].pgid, 0);
  assert.equal(raceKillCalls[0].opts?.runId, raceJob.run.runId);
  assert.equal(raceKillCalls[0].opts?.verifyPidOwner, true);
  await until(() => !pidAlive(raceOrphanPid), 3000);
  assert.equal(pidAlive(raceOrphanPid), false, 'Direct cancel.json path in #closed() must reclaim detached orphan');

  // 4. Windows code path terminates directly-owned root PID and spares unverified historical PIDs
  const winOwn = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { detached: true, stdio: 'ignore' });
  winOwn.unref();
  trackPid(winOwn.pid);
  const winHistoric = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { detached: true, stdio: 'ignore' });
  winHistoric.unref();
  trackPid(winHistoric.pid);
  await sleep(60);
  await killProcessTree(winOwn.pid, winOwn.pid, { graceMs: 120, platform: 'win32' });
  await until(() => !pidAlive(winOwn.pid), 2000);
  assert.equal(pidAlive(winOwn.pid), false, 'Windows path must terminate directly-owned Pi root PID');
  await killProcessTree(winHistoric.pid, winHistoric.pid, { graceMs: 80, verifyPidOwner: true, platform: 'win32' });
  assert.equal(pidAlive(winHistoric.pid), true, 'Windows path must not kill unverified historical PID');

  // 5. Snapshot failure fault injection: if the pre-SIGKILL (or initial) process topology snapshot fails,
  //    killProcessTree must NOT widen targets via env scan to kill a shared daemon's plain worker, while still terminating verified/owned targets.
  const faultTag = 'fault-snap-run-' + Date.now();
  const faultWorkerFile = join(dir, 'fault-daemon-worker.pid');
  const faultDaemon = spawn(join(jbrBinDir, 'java'), [
    '-e',
    `const fs=require('fs'),{spawn}=require('child_process');const w=spawn(process.execPath,['-e','setInterval(()=>{},1000)','--','fault-plain-worker'],{stdio:'ignore'});w.unref();fs.writeFileSync(${JSON.stringify(faultWorkerFile)},String(w.pid));setInterval(()=>{},1000);`,
    '--',
    'org.gradle.launcher.daemon.bootstrap.GradleDaemon',
  ], { detached: true, stdio: 'ignore', env: { ...process.env, AGY_PI_RUN_ID: faultTag } });
  faultDaemon.unref();
  trackPid(faultDaemon.pid);
  const stubbornOrphan = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)', '--', 'stubborn-orphan'], {
    detached: true, stdio: 'ignore', env: { ...process.env, AGY_PI_RUN_ID: faultTag },
  });
  stubbornOrphan.unref();
  trackPid(stubbornOrphan.pid);
  await until(() => existsSync(faultWorkerFile));
  const faultDaemonWorkerPid = Number(readFileSync(faultWorkerFile, 'utf8').trim());
  trackPid(faultDaemonWorkerPid);
  await sleep(80);
  assert.equal(pidAlive(faultDaemon.pid), true);
  assert.equal(pidAlive(faultDaemonWorkerPid), true);
  assert.equal(pidAlive(stubbornOrphan.pid), true);
  // Pass 1 succeeds (sparing daemon + worker, targeting stubbornOrphan), Pass 2 (pre-SIGKILL) fails!
  let snapCalls = 0;
  await killProcessTree(0, 0, {
    graceMs: 120,
    runId: faultTag,
    _snapshotProcesses: (p, defaultSnap) => {
      snapCalls++;
      if (snapCalls === 1) return defaultSnap(p);
      return Promise.resolve({ tree: [], all: [], children: new Map(), ok: false });
    },
  });
  assert.equal(snapCalls, 2);
  await until(() => !pidAlive(stubbornOrphan.pid), 2000);
  assert.equal(pidAlive(stubbornOrphan.pid), false, 'Previously verified SIGTERM-ignoring orphan must still receive SIGKILL even if second snapshot fails');
  assert.equal(pidAlive(faultDaemon.pid), true, 'GradleDaemon must survive when second snapshot fails');
  assert.equal(pidAlive(faultDaemonWorkerPid), true, 'Plain worker under GradleDaemon must NOT be added to SIGKILL targets when second snapshot fails');

  // If even the FIRST snapshot fails, directly-owned root PID is still killed while tagged daemon worker is untouched
  const ownRootFailSnap = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    detached: true, stdio: 'ignore', env: { ...process.env, AGY_PI_RUN_ID: faultTag },
  });
  ownRootFailSnap.unref();
  trackPid(ownRootFailSnap.pid);
  await sleep(60);
  await killProcessTree(ownRootFailSnap.pid, ownRootFailSnap.pid, {
    graceMs: 120,
    runId: faultTag,
    _snapshotProcesses: () => Promise.resolve({ tree: [], all: [], children: new Map(), ok: false }),
  });
  await until(() => !pidAlive(ownRootFailSnap.pid), 2000);
  assert.equal(pidAlive(ownRootFailSnap.pid), false, 'Directly-owned root PID must still be killed when snapshot fails');
  assert.equal(pidAlive(faultDaemonWorkerPid), true, 'Tagged worker under GradleDaemon must NOT be killed when first snapshot fails');

  // 6. Normal completed run must NEVER invoke killTree
  let killCalls = 0;
  const { dir: dirOk, m: mOk } = fixture(t, `
    console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done cleanly' }] } }));
  `, { killTree: async () => { killCalls++; } });
  const okFinal = await mOk.startRun({ role: 'implement_hard', cwd: dirOk, prompt: 'clean run' }).completion;
  assert.equal(okFinal.status, 'completed');
  assert.equal(killCalls, 0, 'Normal completed run must not call killTree');
});
test('sessionId mutex enforces atomic cross-process locking, rollback, guard safety, corrupt fail-closed, fallback rotation, and batch pre-checks', async t => {
  const { createHash } = await import('node:crypto');
  const { spawn } = await import('node:child_process');
  const { dir, m } = fixture(t, `
    const args = process.argv.slice(2);
    const prompt = args.at(-1) || '';
    console.log(JSON.stringify({ type: 'turn_start' }));
    if (prompt.includes('hold-open')) {
      setInterval(() => {}, 1000);
    } else {
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Verdict: PASS' }] } }));
      process.exit(0);
    }
  `, { lockGuardTimeoutMs: 150 });
  const r1 = await m.startRun({ role: 'review_deep', cwd: dir, prompt: 'initial pass' }).completion;
  assert.equal(r1.status, 'completed');
  assert.ok(r1.sessionId);

  // Start an active resumed run holding r1.sessionId
  const activeResume = m.startRun({ resumeRunId: r1.runId, prompt: 'hold-open' });
  await until(() => m.getRun(activeResume.run.runId)?.turnCount >= 1);

  // Concurrent resumeRunId & explicit sessionId rejected with 409
  assert.throws(
    () => m.startRun({ resumeRunId: r1.runId, prompt: 'concurrent resume' }),
    err => err.status === 409 && err.message.includes(r1.sessionId) && err.message.includes(activeResume.run.runId),
  );
  assert.throws(
    () => m.startRun({ role: 'review_deep', cwd: dir, sessionId: r1.sessionId, prompt: 'explicit dup' }),
    err => err.status === 409 && err.message.includes(r1.sessionId),
  );

  // Dual-lock partial failure REALLY exercises #reserve() rollback:
  // validateRunParams passes first, then a concurrent holder takes the session lock right before #reserve() acquires device then fails on session.
  const raceSessId = 'dual-rollback-sess';
  const raceSessLock = join(dir, 'session-' + createHash('sha256').update(raceSessId).digest('hex'));
  const devLockPath = join(dir, 'device-' + createHash('sha256').update('emu-rollback').digest('hex'));
  const origValidate = m.validateRunParams.bind(m);
  let injectedConflict = false;
  m.validateRunParams = p => {
    const out = origValidate(p);
    if (!injectedConflict && p.deviceSerial === 'emu-rollback') {
      injectedConflict = true;
      writeFileSync(raceSessLock, JSON.stringify({ pid: process.pid, runId: 'late-session-holder' }));
    }
    return out;
  };
  try {
    assert.throws(
      () => m.startRun({ role: 'accept_mobile', cwd: dir, deviceSerial: 'emu-rollback', sessionId: raceSessId, prompt: 'dual-conflict' }),
      err => err.status === 409 && err.message.includes('late-session-holder'),
    );
  } finally {
    m.validateRunParams = origValidate;
    rmSync(raceSessLock, { force: true });
  }
  assert.equal(injectedConflict, true, 'Expected conflict to be injected strictly after validateRunParams');
  assert.equal(existsSync(devLockPath), false, 'Device lock acquired in #reserve() must be rolled back after session lock 409');

  // Lock guard safety: dead-PID stale guard recovers; live-PID guard & non-directory corrupted guard fail closed without infinite loop
  const staleGuardSess = 'guard-stale-sess';
  const staleGuardDir = join(dir, 'session-' + createHash('sha256').update(staleGuardSess).digest('hex') + '.guard');
  mkdirSync(staleGuardDir, { mode: 0o700 });
  writeFileSync(join(staleGuardDir, 'pid'), '2147483647:dead-token');
  const recoveredGuardRun = await m.startRun({ role: 'review_deep', cwd: dir, sessionId: staleGuardSess, prompt: 'recover guard' }).completion;
  assert.equal(recoveredGuardRun.status, 'completed');
  assert.equal(existsSync(staleGuardDir), false);

  const liveGuardSess = 'guard-live-sess';
  const liveGuardDir = join(dir, 'session-' + createHash('sha256').update(liveGuardSess).digest('hex') + '.guard');
  mkdirSync(liveGuardDir, { mode: 0o700 });
  writeFileSync(join(liveGuardDir, 'pid'), `${process.pid}:live-token`);
  assert.throws(
    () => m.startRun({ role: 'review_deep', cwd: dir, sessionId: liveGuardSess, prompt: 'blocked by live guard' }),
    err => err.status === 409,
  );
  assert.equal(readFileSync(join(liveGuardDir, 'pid'), 'utf8'), `${process.pid}:live-token`, 'Live guard must not be stolen');
  rmSync(liveGuardDir, { recursive: true, force: true });

  const fileGuardSess = 'guard-file-sess';
  const fileGuardPath = join(dir, 'session-' + createHash('sha256').update(fileGuardSess).digest('hex') + '.guard');
  writeFileSync(fileGuardPath, 'not-a-directory');
  assert.throws(
    () => m.startRun({ role: 'review_deep', cwd: dir, sessionId: fileGuardSess, prompt: 'corrupt guard' }),
    err => err.status === 409,
  );
  assert.equal(readFileSync(fileGuardPath, 'utf8'), 'not-a-directory', 'Corrupted non-directory guard must fail closed without deletion or infinite loop');

  // Corrupt/unreadable lock file fails closed with 409 and is NOT deleted
  const corruptLockPath = join(dir, 'session-' + createHash('sha256').update('corrupt-sess').digest('hex'));
  writeFileSync(corruptLockPath, '{broken json');
  assert.throws(
    () => m.startRun({ role: 'review_deep', cwd: dir, sessionId: 'corrupt-sess', prompt: 'touch corrupt' }),
    err => err.status === 409,
  );
  assert.equal(readFileSync(corruptLockPath, 'utf8'), '{broken json', 'Unreadable lock must fail closed without deletion');

  // Cancelling active resume releases the session lock so subsequent resume succeeds
  await m.cancelRun(activeResume.run.runId);
  const r3 = await m.startRun({ resumeRunId: r1.runId, prompt: 'follow up after cancel' }).completion;
  assert.equal(r3.status, 'completed');
  assert.equal(r3.sessionId, r1.sessionId);

  // startBatch & startBatchAsync reject duplicate sessions before spawning any run
  assert.throws(
    () => startBatch(m, { cwd: dir, tasks: [{ resumeRunId: r1.runId, prompt: 'b1' }, { resumeRunId: r1.runId, prompt: 'b2' }] }),
    err => err.status === 400 && err.message.includes(`Duplicate sessionId in batch: ${r1.sessionId}`),
  );
  assert.throws(
    () => startBatch(m, { cwd: dir, tasks: [{ role: 'review_deep', sessionId: 'shared-sess-1', prompt: 'b1' }, { role: 'review_deep', sessionId: 'shared-sess-1', prompt: 'b2' }] }),
    err => err.status === 400 && err.message.includes('Duplicate sessionId in batch: shared-sess-1'),
  );
  const mDetached = new PiRunManager({ stateDir: dir, piBin: join(dir, 'pi.cjs'), detachedRuns: true, autoPrune: false });
  t.after(() => mDetached.shutdown());
  await assert.rejects(
    () => startBatchAsync(mDetached, { cwd: dir, tasks: [{ resumeRunId: r1.runId, prompt: 'd1' }, { resumeRunId: r1.runId, prompt: 'd2' }] }),
    err => err.status === 400 && err.message.includes(`Duplicate sessionId in batch: ${r1.sessionId}`),
  );

  // Turn-0 fallback rotates session lock cleanly: old lock freed, new lock held during fallback, both freed on completion
  const { dir: dirFb, m: mFb } = fixture(t, `
    const fs = require('fs');
    const args = process.argv.slice(2);
    const model = args[args.indexOf('--model') + 1];
    const sid = args[args.indexOf('--session-id') + 1];
    fs.appendFileSync('sids.log', sid + '\\n');
    if (model === 'primary/rot') {
      console.error('Model not found');
      process.exit(1);
    }
    console.log(JSON.stringify({ type: 'turn_start' }));
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Verdict: PASS' }] } }));
      process.exit(0);
    }, 250);
  `);
  mFb.roleRegistry.upsert({ id: 'review_deep', model: 'primary/rot', fallbackModel: 'backup/rot', sessionMode: 'persistent' });
  const fbJob = mFb.startRun({ role: 'review_deep', cwd: dirFb, prompt: 'rotate lock' });
  await until(() => existsSync(join(dirFb, 'sids.log')) && readFileSync(join(dirFb, 'sids.log'), 'utf8').trim().split('\n').length >= 2);
  const [oldSid, newSid] = readFileSync(join(dirFb, 'sids.log'), 'utf8').trim().split('\n');
  assert.notEqual(oldSid, newSid);
  const oldLock = join(dirFb, 'session-' + createHash('sha256').update(oldSid).digest('hex'));
  const newLock = join(dirFb, 'session-' + createHash('sha256').update(newSid).digest('hex'));
  assert.equal(existsSync(oldLock), false, 'Old session lock must be released after turn-0 rotation');
  assert.equal(existsSync(newLock), true, 'New session lock must be held while fallback is running');
  assert.throws(
    () => mFb.startRun({ role: 'review_deep', cwd: dirFb, sessionId: newSid, prompt: 'collide rotated' }),
    err => err.status === 409,
  );
  const fbFinal = await fbJob.completion;
  assert.equal(fbFinal.status, 'completed');
  assert.equal(existsSync(newLock), false, 'Rotated session lock must be released on completion');

  // Real cross-process stale-lock race: two OS processes race to claim a stale lock -> strictly 1 wins, 1 gets 409, loser never deletes winner's lock
  const raceSession = 'cross-proc-stale-session';
  const raceLockPath = join(dir, 'session-' + createHash('sha256').update(raceSession).digest('hex'));
  writeFileSync(raceLockPath, JSON.stringify({ pid: 2147483647, runId: 'dead-holder' }));
  const runManagerUrl = new URL('../lib/run-manager.mjs', import.meta.url).href;
  const racerScript = `
    import { PiRunManager } from ${JSON.stringify(runManagerUrl)};
    const m = new PiRunManager({ stateDir: process.env.STATE_DIR, piBin: process.env.PI_BIN, autoPrune: false, watchdogIntervalMs: 500 });
    try {
      const { run } = m.startRun({ role: 'review_deep', cwd: process.env.STATE_DIR, sessionId: process.env.SESS_ID, prompt: 'hold-open' });
      process.send?.({ ok: true, runId: run.runId, pid: run.pid });
      process.on('message', async msg => {
        if (msg === 'stop') { await m.shutdown(); process.exit(0); }
      });
    } catch (e) {
      process.send?.({ ok: false, status: e.status || 0, message: e.message });
      process.exit(0);
    }
  `;
  const racerPath = join(dir, 'racer.mjs');
  writeFileSync(racerPath, racerScript);
  const spawnRacer = () => new Promise(resolve => {
    const child = spawn(process.execPath, [racerPath], {
      env: { ...process.env, STATE_DIR: dir, PI_BIN: join(dir, 'pi.cjs'), SESS_ID: raceSession },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    child.once('message', msg => resolve({ child, msg, stderr }));
    child.once('exit', code => resolve({ child, msg: null, code, stderr }));
  });
  const racers = await Promise.all([spawnRacer(), spawnRacer()]);
  t.after(async () => {
    for (const r of racers) {
      if (r.msg?.runId) {
        await killProcessTree(r.msg.pid || 0, r.msg.pid || 0, { graceMs: 100, runId: r.msg.runId, verifyPidOwner: true }).catch(() => {});
      }
      try { r.child.kill('SIGKILL'); } catch {}
    }
  });
  const winners = racers.filter(r => r.msg?.ok === true);
  const losers = racers.filter(r => r.msg?.ok === false);
  assert.equal(winners.length, 1, `Expected strictly 1 cross-process lock winner, got: ${JSON.stringify(racers.map(r => r.msg || r.stderr))}`);
  assert.equal(losers.length, 1, `Expected strictly 1 cross-process lock loser, got: ${JSON.stringify(racers.map(r => r.msg || r.stderr))}`);
  assert.equal(losers[0].msg.status, 409);
  // Wait for loser process to exit fully, then verify winner's lock is STILL intact on disk
  await new Promise(res => { if (losers[0].child.exitCode !== null) res(); else losers[0].child.once('exit', res); });
  assert.equal(existsSync(raceLockPath), true, 'Loser process must NEVER unlink winner lock');
  assert.equal(JSON.parse(readFileSync(raceLockPath, 'utf8')).runId, winners[0].msg.runId);
  winners[0].child.send('stop');
  await new Promise(res => winners[0].child.once('exit', res));
  assert.equal(existsSync(raceLockPath), false, 'Winner lock must be released after winner shuts down');
});
test('spawnDetachedRun surfaces bounded stderr diagnostics on startup crash, preserves IPC error status, and avoids EPIPE/temp leaks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-det-err-'));
  const errTempDir = join(dir, 'errtmp');
  mkdirSync(errTempDir, { recursive: true });
  const discPidPath = join(dir, 'disc-alive.pid');
  let holder = null;
  t.after(async () => {
    try {
      const p = Number(readFileSync(discPidPath, 'utf8').trim());
      if (Number.isInteger(p) && p > 1) process.kill(p, 'SIGKILL');
    } catch {}
    if (holder) await holder.shutdown().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. ESM missing export / syntax error during startup surfaces exact stderr tail and cleans temp file
  const modFile = join(dir, 'empty-mod.mjs');
  const brokenCli = join(dir, 'broken-import.mjs');
  writeFileSync(modFile, 'export const ok = 1;\n');
  writeFileSync(brokenCli, `import { missingWaitHelper } from './empty-mod.mjs';\nconsole.log(missingWaitHelper);\n`);
  await assert.rejects(
    () => spawnDetachedRun({ role: 'review_routine', cwd: dir, prompt: 'test' }, { stateDir: dir, cliPath: brokenCli, errTempDir }),
    err => err.status === 500
      && /Detached run owner exited before start: 1/.test(err.message)
      && /missingWaitHelper/.test(err.message)
      && /SyntaxError/.test(err.message),
  );
  assert.deepEqual(readdirSync(errTempDir), [], 'Temp stderr log must be cleaned up after startup crash');

  // 2. Large (>20 KiB) 3-byte UTF-8 (offset intentionally mid-character) and 4-byte emoji stderr tails stay well-formed and bounded
  const noisyCli = join(dir, 'noisy-crash.mjs');
  // 8000*3 + 26 = 24026 bytes -> 24026 - 16384 = 7642 -> 7642 % 3 === 1 (cuts mid-3-byte UTF-8 char!)
  writeFileSync(noisyCli, `process.stderr.write('汉'.repeat(8000) + '\\nFATAL_TAIL_MARKER: boom!\\n'); process.exit(2);\n`);
  let noisyErr;
  await assert.rejects(
    () => spawnDetachedRun({ role: 'review_routine', cwd: dir, prompt: 'noisy' }, { stateDir: dir, cliPath: noisyCli, errTempDir }),
    err => { noisyErr = err; return err.status === 500; },
  );
  assert.match(noisyErr.message, /Detached run owner exited before start: 2/);
  assert.match(noisyErr.message, /FATAL_TAIL_MARKER: boom!/);
  assert.ok(noisyErr.message.length <= 1700, `Expected bounded stderr message, got ${noisyErr.message.length} chars`);
  assert.ok(!noisyErr.message.includes('\uFFFD'), 'Bounded UTF-8 tail must not contain replacement char');
  assert.equal(noisyErr.message.isWellFormed(), true, 'Bounded UTF-8 tail must be well-formed UTF-16');
  assert.deepEqual(readdirSync(errTempDir), []);

  const emojiCli = join(dir, 'emoji-crash.mjs');
  writeFileSync(emojiCli, `process.stderr.write('x' + '😀'.repeat(6000) + '\\nEMOJI_TAIL_OK\\n'); process.exit(2);\n`);
  let emojiErr;
  await assert.rejects(
    () => spawnDetachedRun({ role: 'review_routine', cwd: dir, prompt: 'emoji' }, { stateDir: dir, cliPath: emojiCli, errTempDir }),
    err => { emojiErr = err; return err.status === 500; },
  );
  assert.match(emojiErr.message, /EMOJI_TAIL_OK/);
  assert.ok(!emojiErr.message.includes('\uFFFD'));
  assert.equal(emojiErr.message.isWellFormed(), true, '4-byte emoji tail slice must not leave orphaned UTF-16 surrogate');
  assert.deepEqual(readdirSync(errTempDir), []);

  // 3. Signal termination before start reports signal name rather than null
  if (process.platform !== 'win32') {
    const sigCli = join(dir, 'sig-crash.mjs');
    writeFileSync(sigCli, `console.error('killed during boot'); process.kill(process.pid, 'SIGTERM');\n`);
    await assert.rejects(
      () => spawnDetachedRun({ role: 'review_routine', cwd: dir, prompt: 'sig' }, { stateDir: dir, cliPath: sigCli, errTempDir }),
      err => err.status === 500
        && /Detached run owner exited before start: signal SIGTERM/.test(err.message)
        && /killed during boot/.test(err.message),
    );
    assert.deepEqual(readdirSync(errTempDir), []);
  }

  // 4. IPC disconnect before startup reply while owner stays alive settles promptly with 500 instead of hanging (and does not kill owner)
  const discCli = join(dir, 'disconnect-alive.mjs');
  writeFileSync(discCli, `
    import { writeFileSync } from 'node:fs';
    process.once('message', () => {
      writeFileSync(${JSON.stringify(discPidPath)}, String(process.pid));
      process.stderr.write('ipc dropped before reply\\n');
      process.disconnect();
      setTimeout(() => process.exit(0), 15000);
    });
  `);
  await assert.rejects(
    () => Promise.race([
      spawnDetachedRun({ role: 'review_routine', cwd: dir, prompt: 'disc' }, { stateDir: dir, cliPath: discCli, errTempDir }),
      sleep(3000).then(() => { throw new Error('TEST_TIMEOUT: spawnDetachedRun hung after IPC disconnect'); }),
    ]),
    err => err.status === 500
      && /Detached run owner disconnected before start/.test(err.message)
      && /ipc dropped before reply/.test(err.message),
  );
  const discOwnerPid = Number(readFileSync(discPidPath, 'utf8').trim());
  assert.equal(pidAlive(discOwnerPid), true, 'Parent must not kill detached owner solely on IPC disconnect');
  try { process.kill(discOwnerPid, 'SIGKILL'); } catch {}
  if (process.platform !== 'win32') assert.deepEqual(readdirSync(errTempDir), []);

  // 5. Owner startup error without explicit HTTP status defaults to 500 (not Sidecar 400); unwritable errTempDir degrades gracefully
  const noStatusCli = join(dir, 'nostatus-err.mjs');
  writeFileSync(noStatusCli, `
    process.once('message', () => {
      process.send({ error: 'EACCES: permission denied' }, () => process.exit(1));
    });
  `);
  await assert.rejects(
    () => spawnDetachedRun({ role: 'review_routine', cwd: dir, prompt: 'eacces' }, { stateDir: dir, cliPath: noStatusCli, errTempDir }),
    err => err.status === 500 && /EACCES: permission denied/.test(err.message),
  );
  // Passing a regular file path as errTempDir forces openSync failure -> must degrade gracefully without crashing
  const notADir = join(dir, 'not-a-dir.txt');
  writeFileSync(notADir, 'x');
  await assert.rejects(
    () => spawnDetachedRun({ role: 'review_routine', cwd: dir, prompt: 'degrade' }, { stateDir: dir, cliPath: brokenCli, errTempDir: notADir }),
    err => err.status === 500 && /Detached run owner exited before start: 1/.test(err.message),
  );

  // 6. Real bin/agy-pi.mjs --own-run preserves application error message & HTTP status (400 / 409) via IPC flush before exit(1)
  const piBin = join(dir, 'pi.cjs');
  writeFileSync(piBin, '#!/usr/bin/env node\nconsole.log(JSON.stringify({type:"turn_start"})); setInterval(()=>{}, 1000);\n', { mode: 0o755 });
  await assert.rejects(
    () => spawnDetachedRun({ role: 'nonexistent_role_xyz', cwd: dir, prompt: 'bad role' }, { stateDir: dir, piBin, errTempDir }),
    err => err.status === 400 && /Unknown role: nonexistent_role_xyz/.test(err.message),
  );
  holder = new PiRunManager({ stateDir: dir, piBin, autoPrune: false });
  const held = holder.startRun({ role: 'review_deep', cwd: dir, sessionId: 'ipc-flush-sess', prompt: 'hold' });
  await until(() => holder.getRun(held.run.runId)?.turnCount >= 1);
  await assert.rejects(
    () => spawnDetachedRun({ role: 'review_deep', cwd: dir, sessionId: 'ipc-flush-sess', prompt: 'dup' }, { stateDir: dir, piBin, errTempDir }),
    err => err.status === 409 && /ipc-flush-sess/.test(err.message),
  );
  await holder.cancelRun(held.run.runId);
  assert.deepEqual(readdirSync(errTempDir), []);

  // 7. Healthy detached owner survives writing late stderr strictly AFTER IPC disconnect (callback-verified, no EPIPE/SIGPIPE) and leaves 0 temp files
  const lateErrCli = join(dir, 'late-stderr-owner.mjs');
  const markerPath = join(dir, 'late-stderr-ok.txt');
  const latePidPath = join(dir, 'late-stderr.pid');
  writeFileSync(lateErrCli, `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(latePidPath)}, String(process.pid));
    process.once('disconnect', () => {
      process.stderr.write('late warning after parent disconnect\\n', err => {
        if (!err) writeFileSync(${JSON.stringify(markerPath)}, 'survived');
        process.exit(err ? 1 : 0);
      });
    });
    process.once('message', () => {
      process.send({ data: { ok: true } });
    });
  `);
  const res = await spawnDetachedRun({ role: 'review_routine', cwd: dir, prompt: 'ok' }, { stateDir: dir, cliPath: lateErrCli, errTempDir });
  assert.deepEqual(res, { ok: true });
  if (process.platform !== 'win32') {
    assert.deepEqual(readdirSync(errTempDir), [], 'POSIX must unlink startup stderr temp file immediately on success');
  }
  await until(() => existsSync(markerPath), 3000);
  assert.equal(readFileSync(markerPath, 'utf8'), 'survived');
  const latePid = Number(readFileSync(latePidPath, 'utf8').trim());
  await until(() => !pidAlive(latePid), 3000);
  assert.deepEqual(readdirSync(errTempDir), [], 'Temp stderr dir must be empty after detached owner exits');
});
test('transient network errors retry on the same primary model without downgrading to fallbackModel, preserve session & persistent effort, and abort cleanly', async t => {
  const { createHash } = await import('node:crypto');

  await t.test('mid-run ECONNRESET retries on primary model and preserves session & --persistent effort', async st => {
    const { dir, m } = fixture(st, `
      const fs = require('fs');
      const args = process.argv.slice(2);
      const model = args[args.indexOf('--model') + 1];
      const sid = args.includes('--session-id') ? args[args.indexOf('--session-id') + 1] : null;
      const isPersistent = args.includes('--persistent');
      const prompt = args.at(-1);
      const count = fs.existsSync('launches.log') ? fs.readFileSync('launches.log', 'utf8').trim().split('\\n').length : 0;
      fs.appendFileSync('launches.log', JSON.stringify({ model, sid, isPersistent, prompt }) + '\\n');
      console.log(JSON.stringify({ type: 'turn_start' }));
      if (count === 0) {
        console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.kt' } }));
        console.log(JSON.stringify({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', durationMs: 5, isError: false }));
        console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Connection error.: Client network socket disconnected before secure TLS connection was established (ECONNRESET)', content: [] } }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'edit', args: { path: 'a.kt' } }));
      console.log(JSON.stringify({ type: 'tool_execution_end', toolCallId: 't2', toolName: 'edit', durationMs: 5, isError: false }));
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Recovered on primary 6.3' }] } }));
      process.exit(0);
    `, { maxTransientRetries: 2, transientRetryDelayMs: 40 });
    m.roleRegistry.upsert({ id: 'implement_complex', model: 'openai/gpt-6.3-astra', thinking: 'medium', fallbackModel: 'grok-cli/grok-4.7', sessionMode: 'persistent' });
    const r1 = await m.startRun({ role: 'implement_complex', cwd: dir, prompt: 'fix sync bug', thinking: 'persistent' }).completion;
    assert.equal(r1.status, 'completed');
    assert.equal(r1.model, 'openai/gpt-6.3-astra');
    assert.equal(r1.thinking, 'persistent', 'Same-model transient retry must preserve persistent effort');
    assert.equal(r1.fallbackUsed, undefined, 'ECONNRESET must NOT downgrade to fallbackModel');
    assert.equal(r1.transientRetryCount, 1);
    assert.equal(r1.toolCount, 2);
    const l1 = readFileSync(join(dir, 'launches.log'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(l1.length, 2);
    assert.equal(l1[0].model, 'openai/gpt-6.3-astra');
    assert.equal(l1[1].model, 'openai/gpt-6.3-astra');
    assert.equal(l1[1].sid, l1[0].sid);
    assert.equal(l1[1].isPersistent, true);
    assert.match(l1[1].prompt, /transient network or upstream error/i);
    assert.match(readFileSync(r1.eventsPath, 'utf8'), /"type":"bridge_retry"/);
  });

  await t.test('turn-0 fresh persistent session keeps identical sessionId and lock across same-model retries, preserving all retry timeline entries', async st => {
    const { dir, m } = fixture(st, `
      const fs = require('fs');
      const args = process.argv.slice(2);
      const sid = args[args.indexOf('--session-id') + 1];
      const prompt = args.at(-1);
      const count = fs.existsSync('launches.log') ? fs.readFileSync('launches.log', 'utf8').trim().split('\\n').length : 0;
      fs.appendFileSync('launches.log', JSON.stringify({ sid, prompt }) + '\\n');
      console.log(JSON.stringify({ type: 'session', id: sid, cwd: process.cwd() }));
      console.log(JSON.stringify({ type: 'turn_start' }));
      if (count < 2) {
        console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Connection error.: ECONNRESET', content: [] } }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Recovered on turn 0' }] } }));
      process.exit(0);
    `, { maxTransientRetries: 2, transientRetryDelayMs: 60 });
    m.roleRegistry.upsert({ id: 'review_deep', model: 'openai/gpt-6.3-astra', fallbackModel: 'grok-cli/grok-4.7', sessionMode: 'persistent' });
    const started = m.startRun({ role: 'review_deep', cwd: dir, prompt: 'initial deep review' });
    const initialSid = started.run.sessionId;
    assert.ok(initialSid);
    const lockPath = join(dir, 'session-' + createHash('sha256').update(initialSid).digest('hex'));
    await until(() => m.getRun(started.run.runId)?.retrying === true);
    assert.equal(existsSync(lockPath), true, 'Original session lock must remain held during cooldown retry');
    const final = await started.completion;
    assert.equal(final.status, 'completed');
    assert.equal(final.sessionId, initialSid, 'Same-model turn-0 retry must keep initial persistent sessionId');
    assert.equal(final.transientRetryCount, 2);
    assert.equal(final.fallbackUsed, undefined);
    const retriesInTimeline = (final.timeline || []).filter(ev => ev.type === 'bridge_retry');
    assert.equal(retriesInTimeline.length, 2, 'Both turn-0 retry attempts must remain visible in timeline');
    const calls = readFileSync(join(dir, 'launches.log'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(c => c.sid), [initialSid, initialSid, initialSid]);
    assert.match(calls[1].prompt, /transient network or upstream error/i, 'Persisted turn-0 session should continue instead of duplicating initial prompt');
    assert.equal(existsSync(lockPath), false);
  });

  await t.test('mixed auth-context fetch failed and stack-trace :429:12 ECONNRESET never downgrade to fallbackModel (both exhausted and tight-budget)', async st => {
    for (const [label, errMsg] of [
      ['auth-fetch', 'Authentication request failed: fetch failed'],
      ['stack-429', 'Connection error: ECONNRESET\\n    at client.js:429:12'],
    ]) {
      // Exhausted retries
      const { dir, m } = fixture(st, `
        const fs = require('fs');
        const args = process.argv.slice(2);
        fs.appendFileSync('launches.log', args[args.indexOf('--model') + 1] + '\\n');
        console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: ${JSON.stringify(errMsg)}, content: [] } }));
        process.exit(1);
      `, { maxTransientRetries: 1, transientRetryDelayMs: 25 });
      m.roleRegistry.upsert({ id: 'implement_complex', model: 'openai/gpt-6.3-astra', fallbackModel: 'grok-cli/grok-4.7', sessionMode: 'persistent' });
      const rEx = await m.startRun({ role: 'implement_complex', cwd: dir, prompt: label }).completion;
      assert.equal(rEx.status, 'failed');
      assert.equal(rEx.model, 'openai/gpt-6.3-astra');
      assert.equal(rEx.fallbackUsed, undefined, `${label} must NEVER downgrade after exhausting retries`);
      assert.equal(rEx.transientRetryCount, 1);
      assert.deepEqual(readFileSync(join(dir, 'launches.log'), 'utf8').trim().split('\n'), ['openai/gpt-6.3-astra', 'openai/gpt-6.3-astra']);

      // Tight budget (insufficient time for retry) must ALSO not fall back
      const { dir: dirT, m: mT } = fixture(st, `
        const fs = require('fs');
        const args = process.argv.slice(2);
        fs.appendFileSync('launches.log', args[args.indexOf('--model') + 1] + '\\n');
        console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: ${JSON.stringify(errMsg)}, content: [] } }));
        process.exit(1);
      `, { maxTransientRetries: 2, transientRetryDelayMs: 600 });
      mT.roleRegistry.upsert({ id: 'implement_complex', model: 'openai/gpt-6.3-astra', fallbackModel: 'grok-cli/grok-4.7', sessionMode: 'persistent' });
      const rT = await mT.startRun({ role: 'implement_complex', cwd: dirT, prompt: label, hardTimeoutSec: 0.45 }).completion;
      assert.equal(rT.status, 'failed');
      assert.equal(rT.fallbackUsed, undefined, `${label} must NEVER downgrade when retry budget is insufficient`);
      assert.equal(rT.transientRetryCount, 0);
      assert.deepEqual(readFileSync(join(dirT, 'launches.log'), 'utf8').trim().split('\n'), ['openai/gpt-6.3-astra']);
    }
  });

  await t.test('ephemeral mid-run ECONNRESET must not replay after tools already ran', async st => {
    const { dir, m } = fixture(st, `
      require('fs').appendFileSync('launches.log', '1\\n');
      console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'ep1', toolName: 'read', args: {} }));
      console.log(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'ep1', toolName: 'read', durationMs: 2, isError: false }));
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Connection error.: ECONNRESET', content: [] } }));
      process.exit(1);
    `, { maxTransientRetries: 2, transientRetryDelayMs: 20 });
    const rEph = await m.startRun({ role: 'explore_fast', cwd: dir, prompt: 'ephemeral check' }).completion;
    assert.equal(rEph.status, 'failed');
    assert.equal(rEph.transientRetryCount, 0);
    assert.equal(readFileSync(join(dir, 'launches.log'), 'utf8').trim().split('\n').length, 1);
  });

  await t.test('turn-0 503 retries primary first, preserves retry entries in timeline, then falls back after exhausting retries', async st => {
    const { dir, m } = fixture(st, `
      const fs = require('fs');
      const args = process.argv.slice(2);
      const model = args[args.indexOf('--model') + 1];
      fs.appendFileSync('launches.log', model + '\\n');
      if (model === 'primary/503') {
        console.error('503: {"message":"Temporarily down"}');
        process.exit(1);
      }
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'backup ok' }] } }));
    `, { maxTransientRetries: 2, transientRetryDelayMs: 20 });
    m.roleRegistry.upsert({ id: 'review_routine', model: 'primary/503', fallbackModel: 'backup/ok', sessionMode: 'persistent' });
    const r503 = await m.startRun({ role: 'review_routine', cwd: dir, prompt: 'check 503' }).completion;
    assert.equal(r503.status, 'completed');
    assert.equal(r503.transientRetryCount, 2);
    assert.equal(r503.fallbackUsed, 'backup/ok');
    assert.deepEqual(readFileSync(join(dir, 'launches.log'), 'utf8').trim().split('\n'), ['primary/503', 'primary/503', 'primary/503', 'backup/ok']);
    assert.equal((r503.timeline || []).filter(ev => ev.type === 'bridge_retry').length, 2, 'Prior retry entries must survive subsequent turn-0 fallback');
    assert.equal((r503.timeline || []).filter(ev => ev.type === 'bridge_fallback').length, 1);
  });

  await t.test('cancelRun, external cancel.json, and shutdown abort cooldown immediately with safe killTree(0, 0, verifyPidOwner: true)', async st => {
    const killCalls = [];
    const { dir, m } = fixture(st, `
      require('fs').appendFileSync('launches.log', '1\\n');
      console.error('Connection error.: ECONNRESET');
      process.exit(1);
    `, {
      maxTransientRetries: 2,
      transientRetryDelayMs: 10000,
      killTree: async (pid, pgid, opts) => { killCalls.push({ pid, pgid, opts }); },
    });
    const job1 = m.startRun({ role: 'review_routine', cwd: dir, prompt: 'cancel during backoff' });
    await until(() => m.getRun(job1.run.runId)?.retrying === true && m.getRun(job1.run.runId)?.transientRetryCount === 1, 3000);
    const tCancel = Date.now();
    const rCan = await m.cancelRun(job1.run.runId, 'Stop during backoff');
    assert.ok(Date.now() - tCancel < 1000, 'cancelRun must abort cooldown wait immediately');
    assert.equal(rCan.status, 'cancelled');
    assert.equal(rCan.error, 'Stop during backoff');
    assert.equal(killCalls.at(-1)?.pid, 0);
    assert.equal(killCalls.at(-1)?.pgid, 0);
    assert.equal(killCalls.at(-1)?.opts?.verifyPidOwner, true);
    assert.equal(readFileSync(join(dir, 'launches.log'), 'utf8').trim().split('\n').length, 1);

    // External cancel.json written during cooldown
    const job2 = m.startRun({ role: 'review_routine', cwd: dir, prompt: 'external cancel' });
    await until(() => m.getRun(job2.run.runId)?.retrying === true, 3000);
    writeFileSync(join(dir, 'runs', job2.run.runId, 'cancel.json'), JSON.stringify({ reason: 'External cancel during backoff' }));
    const rExt = await job2.completion;
    assert.equal(rExt.status, 'cancelled');
    assert.equal(rExt.error, 'External cancel during backoff');

    // shutdown() during cooldown releases session lock cleanly
    const job3 = m.startRun({ role: 'review_routine', cwd: dir, sessionId: 'shutdown-cooldown-sess', prompt: 'shutdown backoff' });
    await until(() => m.getRun(job3.run.runId)?.retrying === true, 3000);
    const lock3 = join(dir, 'session-' + createHash('sha256').update('shutdown-cooldown-sess').digest('hex'));
    assert.equal(existsSync(lock3), true);
    await m.shutdown();
    const rShut = await job3.completion;
    assert.equal(rShut.status, 'cancelled');
    assert.equal(existsSync(lock3), false);
  });

  await t.test('dead owner reconciliation during cooldown clears active retrying state and releases lock', async st => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-dead-cool-'));
    st.after(() => rmSync(dir, { recursive: true, force: true }));
    const id = 'dead-cooldown-1';
    const sess = 'dead-cooldown-sess';
    const lockPath = join(dir, 'session-' + createHash('sha256').update(sess).digest('hex'));
    writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, runId: id }));
    mkdirSync(join(dir, 'runs', id), { recursive: true });
    writeFileSync(join(dir, 'runs', id, 'meta.json'), JSON.stringify({
      runId: id, role: 'review_deep', status: 'running', health: 'healthy',
      ownerPid: 2147483647, pid: 2147483646, sessionId: sess,
      retrying: true, retryAttempt: 1, retryMaxAttempts: 2, retrySinceAt: Date.now() - 5000,
      transientRetryCount: 1, lastRetryError: 'Connection error: ECONNRESET',
      startedAt: Date.now() - 10000,
    }));
    const mDead = new PiRunManager({ stateDir: dir, autoPrune: false, killTree: async () => {} });
    st.after(() => mDead.shutdown());
    await mDead.waitForReconciliations();
    const reconciled = mDead.getRun(id);
    assert.equal(reconciled.status, 'failed');
    assert.equal(reconciled.retrying, false, 'Dead-owner terminal state must clear active retrying flag');
    assert.equal(reconciled.retrySinceAt, 0);
    assert.equal(reconciled.transientRetryCount, 1);
    assert.equal(existsSync(lockPath), false);
  });

  await t.test('consecutive retry budget resets after real post-retry forward progress while enforcing lifetime cap, and persistent mode allows 4 consecutive retries', async st => {
    // 1. Normal run with maxTransientRetries=1 recovers from outage #1 (runs tool t2 -> resets consecutive retries),
    //    then survives outage #2, and finally hits maxTotalTransientRetries=2 on outage #3.
    const { dir, m } = fixture(st, `
      const fs = require('fs');
      const count = fs.existsSync('launches.log') ? fs.readFileSync('launches.log', 'utf8').trim().split('\\n').length : 0;
      fs.appendFileSync('launches.log', String(count) + '\\n');
      console.log(JSON.stringify({ type: 'turn_start' }));
      if (count === 0) {
        console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: {} }));
        console.log(JSON.stringify({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', durationMs: 2, isError: false }));
        console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Connection error.: ECONNRESET', content: [] } }));
        process.exit(1);
      }
      if (count === 1) {
        // Real forward progress after retry #1 resets consecutive retry counter
        console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'read', args: {} }));
        console.log(JSON.stringify({ type: 'tool_execution_end', toolCallId: 't2', toolName: 'read', durationMs: 2, isError: false }));
        console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'OAuth refresh failed for openai: fetch failed', content: [] } }));
        process.exit(1);
      }
      if (count === 2) {
        console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 't3', toolName: 'read', args: {} }));
        console.log(JSON.stringify({ type: 'tool_execution_end', toolCallId: 't3', toolName: 'read', durationMs: 2, isError: false }));
        console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'OAuth refresh failed for openai: fetch failed', content: [] } }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'should not reach' }] } }));
    `, { maxTransientRetries: 1, maxTotalTransientRetries: 2, transientRetryDelayMs: 15 });
    m.roleRegistry.upsert({ id: 'implement_complex', model: 'openai/gpt-6.3-astra', fallbackModel: '', sessionMode: 'persistent' });
    const rCap = await m.startRun({ role: 'implement_complex', cwd: dir, prompt: 'multi outage' }).completion;
    assert.equal(rCap.status, 'failed');
    assert.equal(rCap.transientRetryCount, 2, 'Should survive 2 separated outages after progress reset, then stop at lifetime cap 2');
    assert.equal(readFileSync(join(dir, 'launches.log'), 'utf8').trim().split('\n').length, 3);

    // 2. Persistent mode survives 4 consecutive transient failures (5th launch succeeds)
    const { dir: dirP, m: mP } = fixture(st, `
      const fs = require('fs');
      const count = fs.existsSync('launches.log') ? fs.readFileSync('launches.log', 'utf8').trim().split('\\n').length : 0;
      fs.appendFileSync('launches.log', String(count) + '\\n');
      console.log(JSON.stringify({ type: 'turn_start' }));
      if (count < 4) {
        console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'OAuth refresh failed for openai: fetch failed', content: [] } }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Persistent recovered after 4 retries' }] } }));
      process.exit(0);
    `, { maxTransientRetries: 2, persistentMaxTransientRetries: 4, transientRetryDelayMs: 10 });
    mP.roleRegistry.upsert({ id: 'implement_hard', model: 'openai/gpt-6.3-astra', fallbackModel: '', sessionMode: 'persistent' });
    const rP = await mP.startRun({ role: 'implement_hard', cwd: dirP, prompt: 'long persistent outage', thinking: 'persistent' }).completion;
    assert.equal(rP.status, 'completed');
    assert.equal(rP.transientRetryCount, 4);
    assert.equal(rP.thinking, 'persistent');
    assert.equal(readFileSync(join(dirP, 'launches.log'), 'utf8').trim().split('\n').length, 5);

    // 3. Explicit maxTotalTransientRetries strictly caps retries even when lower than maxTransientRetries / persistentMaxTransientRetries (P2-02)
    for (const [label, opts, runExtra, expectedRetries] of [
      ['normal-cap-1', { maxTransientRetries: 2, maxTotalTransientRetries: 1, transientRetryDelayMs: 10 }, {}, 1],
      ['normal-cap-0', { maxTransientRetries: 2, maxTotalTransientRetries: 0, transientRetryDelayMs: 10 }, {}, 0],
      ['persistent-cap-2', { maxTransientRetries: 2, persistentMaxTransientRetries: 4, maxTotalTransientRetries: 2, transientRetryDelayMs: 10 }, { thinking: 'persistent' }, 2],
    ]) {
      const { dir: dCap, m: mCap } = fixture(st, `
        require('fs').appendFileSync('launches.log', '1\\n');
        console.log(JSON.stringify({ type: 'turn_start' }));
        console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Connection error.: ECONNRESET', content: [] } }));
        process.exit(1);
      `, opts);
      mCap.roleRegistry.upsert({ id: 'implement_hard', model: 'openai/gpt-6.3-astra', fallbackModel: '', sessionMode: 'persistent' });
      const r = await mCap.startRun({ role: 'implement_hard', cwd: dCap, prompt: label, ...runExtra }).completion;
      assert.equal(r.status, 'failed');
      assert.equal(r.transientRetryCount, expectedRetries, `${label} must honor explicit maxTotalTransientRetries=${expectedRetries}`);
      assert.equal(readFileSync(join(dCap, 'launches.log'), 'utf8').trim().split('\n').length, expectedRetries + 1);
    }
  });
});
