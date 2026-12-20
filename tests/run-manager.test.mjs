import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { PiRunManager, startAndWait, startBatch } from '../lib/run-manager.mjs';
import { pidAlive } from '../lib/bridge.mjs';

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
test('dead owner reconciliation kills orphaned child pid and clears stale device lock',async t=>{
  const {dir}=fixture(t,'');
  const killed=[];
  const { createHash } = await import('node:crypto');
  const lockPath=join(dir,'device-'+createHash('sha256').update('emu-dead').digest('hex'));
  writeFileSync(lockPath,JSON.stringify({pid:2147483647,runId:'orphan-run'}));
  mkdirSync(join(dir,'runs','orphan-run'),{recursive:true});
  writeFileSync(join(dir,'runs','orphan-run','meta.json'),JSON.stringify({runId:'orphan-run',status:'running',ownerPid:2147483647,pid:process.pid,deviceSerial:'emu-dead',sessionId:'sess-orphan',lastProgress:'60% — Mobile QA',partialText:'Checked step 3',startedAt:Date.now()-5000}));
  const m2=new PiRunManager({stateDir:dir,killTree:async(pid)=>{killed.push(pid);}});
  t.after(()=>m2.shutdown());
  const dead=m2.getRun('orphan-run');
  assert.equal(dead.status,'failed');
  assert.deepEqual(killed,[process.pid]);
  assert.throws(()=>readFileSync(lockPath),{code:'ENOENT'});
  const deadMd=readFileSync(join(dir,'runs','orphan-run','result.md'),'utf8');
  assert.match(deadMd,/# Run interrupted \(failed\): Previous bridge process exited/);
  assert.match(deadMd,/resumeRunId="orphan-run"/);
  assert.match(deadMd,/60% — Mobile QA/);
  assert.match(deadMd,/Checked step 3/);
  assert.match(dead.excerpt,/Previous bridge process exited/);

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
    startedAt: Date.now() - 5000, ownerPid: 99999999, pid: process.pid, deviceSerial: 'emu-ro-1',
    resultPath: join(orphanDir, 'result.md'),
  });
  writeFileSync(metaPath, origMeta);
  const lockPath = join(dir, 'device-' + (await import('node:crypto')).createHash('sha256').update('emu-ro-1').digest('hex'));
  writeFileSync(lockPath, JSON.stringify({ pid: 99999999, runId: 'orphan-ro-1' }));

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
});
