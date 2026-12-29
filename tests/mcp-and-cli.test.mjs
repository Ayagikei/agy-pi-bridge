import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { JsonlLineSplitter } from '../lib/jsonl-stream.mjs';
import { getSharedStateDir } from '../lib/bridge.mjs';
import { waitCommand } from '../lib/run-manager.mjs';

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'pi-cli-')), bin=join(dir,'pi');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(bin,`#!/usr/bin/env node\nsetTimeout(()=>console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Verdict: pass\\n'+'🔥'.repeat(6000)}]}})),250);`,{mode:0o755});
  const env={...process.env,AGY_PI_BIN:bin};
  return {dir,env,cli:(...args)=>promisify(execFile)(process.execPath,['bin/agy-pi.mjs',...args,'--state-dir',dir,'--json'],{env,timeout:10000})};
}
test('offline async CLI survives launcher exit and wakes a separate waiter',async t=>{
  const {dir,cli}=fixture(t);const {run,waitCommand}=JSON.parse((await cli('run','--role','explore_fast','--cwd',dir,'--prompt','demo','--mode','async')).stdout);
  assert.equal(run.status,'running');assert.match(waitCommand,/wait /);const {stdout}=await cli('wait',run.runId);assert(Buffer.byteLength(stdout)<=6000);assert.equal(JSON.parse(stdout).runs[0].status,'completed');
});
test('wait returns stalled, cancelled, failed and any/all outcomes without cancelling targets',async t=>{
  const {dir,cli}=fixture(t);
  for(const [id,status,health] of [['s','running','stalled'],['c','cancelled','ended'],['f','failed','ended'],['ok','completed','ended'],['busy','running','busy_child']]){
    const path=join(dir,'runs',id);mkdirSync(path,{recursive:true});writeFileSync(join(path,'meta.json'),JSON.stringify({runId:id,ownerPid:process.pid,status,health,exitCode:0}));
  }
  for(const [id,code] of [['s',124],['c',130],['f',1]])await assert.rejects(cli('wait',id),e=>e.code===code && JSON.parse(e.stdout).runs[0].runId===id);
  assert.equal(JSON.parse((await cli('status','s')).stdout).runs[0].status,'running');await cli('wait','busy','ok','--mode','any');await assert.rejects(cli('wait','busy','ok','--timeout','0'),e=>e.code===124);

  // Deterministic --mode all wait: keeps blocking while healthy sibling is running even though 'f' already failed, then exits 1 once both are terminal
  const dynDir = join(dir, 'runs', 'dyn-ok');
  mkdirSync(dynDir, { recursive: true });
  writeFileSync(join(dynDir, 'meta.json'), JSON.stringify({ runId: 'dyn-ok', ownerPid: process.pid, status: 'running', health: 'healthy' }));
  const waitProc = spawn(process.execPath, ['bin/agy-pi.mjs', 'wait', 'dyn-ok', 'f', '--mode', 'all', '--state-dir', dir, '--json'], { env: process.env });
  let waitOut = '', waitExited = false;
  waitProc.stdout.on('data', c => { waitOut += c; });
  const waitDone = once(waitProc, 'close').then(([code]) => { waitExited = true; return code; });
  await new Promise(ok => setTimeout(ok, 260));
  assert.equal(waitExited, false, '--mode all must keep waiting for healthy sibling after another run failed');
  writeFileSync(join(dynDir, 'meta.json'), JSON.stringify({ runId: 'dyn-ok', ownerPid: process.pid, status: 'completed', health: 'ended', exitCode: 0 }));
  assert.equal(await waitDone, 1);
  const waitParsed = JSON.parse(waitOut);
  assert.equal(waitParsed.runs.find(r => r.runId === 'dyn-ok')?.status, 'completed');
  assert.equal(waitParsed.runs.find(r => r.runId === 'f')?.status, 'failed');

  // --mode all with --fail-fast exits immediately on failed/cancelled sibling while 'busy' is still running (zero timing race)
  await assert.rejects(cli('wait', 'busy', 'f', '--mode', 'all', '--fail-fast'), e => e.code === 1 && JSON.parse(e.stdout).runs.find(r => r.runId === 'busy')?.status === 'running');
  await assert.rejects(cli('wait', 'busy', 'c', '--mode', 'all', '--fail-fast'), e => e.code === 130 && JSON.parse(e.stdout).runs.find(r => r.runId === 'busy')?.status === 'running');

  // Full exit-code matrix across --mode all / --mode any / --fail-fast / --no-stall-exit / --timeout / exitCode handling
  await assert.rejects(cli('wait', 'f', 's', '--mode', 'all'), e => e.code === 124);
  await assert.rejects(cli('wait', 'f', 's', '--mode', 'all', '--fail-fast'), e => e.code === 1);
  await assert.rejects(cli('wait', 'f', 'busy', '--mode', 'all', '--timeout', '0'), e => e.code === 124);
  await assert.rejects(cli('wait', 'c', 'busy', '--mode', 'all', '--timeout', '0'), e => e.code === 124);
  await assert.rejects(cli('wait', 'f', 'c', '--mode', 'all'), e => e.code === 1);
  await assert.rejects(cli('wait', 'f', 'busy', '--mode', 'any'), e => e.code === 1);
  await assert.rejects(cli('wait', 'f', 's', '--mode', 'any'), e => e.code === 1);
  await assert.rejects(cli('wait', 'c', 's', '--mode', 'any'), e => e.code === 130);
  await assert.rejects(cli('wait', 'ok', 's', '--mode', 'any'), e => e.code === 124);
  assert.equal(JSON.parse((await cli('wait', 'ok', 's', '--mode', 'any', '--no-stall-exit')).stdout).runs.length, 2);

  // Completed run with omitted/null exitCode returns 0; completed run with non-zero exitCode returns 1
  for (const [id, extra] of [['ok-null', { exitCode: null }], ['ok-omit', {}], ['ok-rc2', { exitCode: 2 }]]) {
    const p = join(dir, 'runs', id); mkdirSync(p, { recursive: true });
    writeFileSync(join(p, 'meta.json'), JSON.stringify({ runId: id, ownerPid: process.pid, status: 'completed', health: 'ended', ...extra }));
  }
  await cli('wait', 'ok-null', 'ok-omit', '--mode', 'all');
  await assert.rejects(cli('wait', 'ok-rc2', '--mode', 'all'), e => e.code === 1);

  // Multi-run text & json wait never clips trailing run headers or resultPaths under 6KB cap
  const cliText = (...args) => promisify(execFile)(process.execPath, ['bin/agy-pi.mjs', ...args, '--state-dir', dir], { env: process.env, timeout: 10000 });
  for (const n of [1, 2, 3]) {
    const id = `multi-${n}`, p = join(dir, 'runs', id);
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, 'meta.json'), JSON.stringify({
      runId: id, role: 'review_deep', status: 'completed', health: 'ended', exitCode: 0,
      startedAt: Date.now() - 120000, durationMs: 120000, turnCount: 30, toolCount: 200,
      sessionId: `msess-${n}`, verdict: `Verdict: APPROVE_${n}`,
      resultPath: join(p, 'result.md'), eventsPath: join(p, 'events.jsonl'),
      excerpt: `Verdict: APPROVE_${n}\n审查报告-${n}: ` + '详尽分析内容'.repeat(300),
    }));
  }
  const textWait = (await cliText('wait', 'multi-1', 'multi-2', 'multi-3', '--mode', 'all')).stdout;
  assert(Buffer.byteLength(textWait) <= 6000);
  for (const n of [1, 2, 3]) {
    assert(textWait.includes(`multi-${n} | review_deep`));
    assert(textWait.includes(join(dir, 'runs', `multi-${n}`, 'result.md')));
    assert(textWait.includes(`审查报告-${n}:`));
  }
  const jsonWait = JSON.parse((await cli('wait', 'multi-1', 'multi-2', 'multi-3', '--mode', 'all')).stdout);
  assert.equal(jsonWait.runs.length, 3);
  assert.equal(jsonWait.runs[2].resultPath, join(dir, 'runs', 'multi-3', 'result.md'));

  // 10 runs with long Chinese verdicts trigger JSON fallback tier while preserving all 10 resultPaths under 6KB
  const tenIds = [];
  for (let i = 0; i < 10; i++) {
    const id = `33333333-3333-4000-8000-${String(i).padStart(12, '0')}`, p = join(dir, 'runs', id);
    tenIds.push(id);
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, 'meta.json'), JSON.stringify({
      runId: id, role: 'review_deep', status: 'completed', health: 'ended', exitCode: 0,
      verdict: '审查结论：' + '超长中文复审说明'.repeat(20),
      resultPath: join(p, 'result.md'), eventsPath: join(p, 'events.jsonl'),
    }));
  }
  const tenJsonRaw = (await cli('wait', ...tenIds, '--mode', 'all')).stdout;
  assert(Buffer.byteLength(tenJsonRaw) <= 6000);
  const tenJson = JSON.parse(tenJsonRaw);
  assert.equal(tenJson.runs.length, 10);
  assert.equal(tenJson.runs[9].resultPath, join(dir, 'runs', tenIds[9], 'result.md'));
});
test('MCP sync deadline returns a usable run ID; result stays bounded and batch rejects duplicate devices',async t=>{
  const {dir,env,cli}=fixture(t);const proc=spawn(process.execPath,['bin/mcp-server.mjs','--state-dir='+dir],{env,stdio:['pipe','pipe','inherit']});
  t.after(async()=>{const ended=once(proc,'close');proc.stdin.end();await ended;});
  const waiting=new Map();let next=0;const lines=new JsonlLineSplitter(s=>{const r=JSON.parse(s);waiting.get(r.id)(r.result);waiting.delete(r.id);});proc.stdout.on('data',c=>lines.write(c));
  function rpc(method,params){const id=++next;return new Promise(ok=>{waiting.set(id,ok);proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});}
  const call=(name,args)=>rpc('tools/call',{name,arguments:args});assert.equal((await rpc('tools/list')).tools.length,6);
  const p={role:'explore_fast',prompt:'hi',cwd:dir};const started=await call('pi_run',{...p,mode:'sync',syncWaitSec:0});assert(!started.isError);const {runId,status,waitCommand}=started.structuredContent;assert.equal(status,'running');assert.match(waitCommand,new RegExp(runId));
  const bad=await call('pi_batch_run',{tasks:[{...p,deviceSerial:'x'},{...p,deviceSerial:'x'}]});assert(bad.isError);assert.equal((await call('pi_status',{})).structuredContent.runs.length,1);
  await cli('wait',runId);const result=await call('pi_result',{runId,maxChars:100000});assert(!result.isError);assert(Buffer.byteLength(JSON.stringify(result))<8500);assert.match(result.content[0].text,/Verdict: pass/);
  const batch=await call('pi_batch_run',{cwd:dir,tasks:[p,p]});await cli('wait',...batch.structuredContent.runIds);assert.match(batch.structuredContent.waitCommand,/--mode all/);
  const astra={...p,model:'openai/gpt-6.3-astra',thinking:'persistent'};
  const long=await call('pi_run',astra);
  assert(!long.isError);assert.equal(long.structuredContent.thinking,'persistent');
  assert.match(long.structuredContent.waitCommand,/--timeout 600\b/);
  const longId=long.structuredContent.runId;
  assert.match(long.structuredContent.waitCommand,new RegExp(longId));
  await cli('wait',longId,'--timeout','600');
  const mixed=await call('pi_batch_run',{tasks:[p,astra]});
  assert.match(mixed.structuredContent.waitCommand,/--timeout 600\b/);
  await cli('wait',...mixed.structuredContent.runIds);
  const mixedStatus=await call('pi_status',{runIds:mixed.structuredContent.runIds});
  assert.deepEqual(mixedStatus.structuredContent.runs.map(r=>r.thinking),['','persistent']);
  assert.doesNotMatch(waitCommand,/--timeout/);
  // MCP pi_run supports resumeRunId with only prompt
  const pers=await call('pi_run',{role:'implement_logic',cwd:dir,prompt:'round 1',mode:'sync',syncWaitSec:10});
  assert(!pers.isError);assert.ok(pers.structuredContent.sessionId);
  const resumed=await call('pi_run',{resumeRunId:pers.structuredContent.runId,prompt:'round 2',mode:'sync',syncWaitSec:10});
  assert(!resumed.isError);assert.equal(resumed.structuredContent.sessionId,pers.structuredContent.sessionId);assert.equal(resumed.structuredContent.resumedFrom,pers.structuredContent.runId);
  // Lazy call_mcp_tool compatibility: JSON-stringified nested fields (tasks, profile, runIds, whitelist) are parsed cleanly
  const strUpsert=await call('pi_roles',{operation:'upsert',profile:JSON.stringify({id:'lazy_custom',description:'custom via json string',model:'test/m'})});
  assert(!strUpsert.isError);assert.equal(strUpsert.structuredContent.role.id,'lazy_custom');
  const strBatch=await call('pi_batch_run',{cwd:dir,tasks:JSON.stringify([{role:'explore_fast',prompt:'s1',whitelist:JSON.stringify(['README.md'])}])});
  assert(!strBatch.isError);assert.equal(strBatch.structuredContent.runIds.length,1);
  await cli('wait',...strBatch.structuredContent.runIds);
  const strStatus=await call('pi_status',{runIds:JSON.stringify(strBatch.structuredContent.runIds)});
  assert(!strStatus.isError);assert.equal(strStatus.structuredContent.runs.length,1);
  assert.match(strStatus.content[0].text,/\d+\.\ds,\s*\d+t\/\d+ tools/);
  // Corrupted nested tasks array from lazy call_mcp_tool fails fast with actionable message
  const badTasks=await call('pi_batch_run',{cwd:dir,tasks:[-1]});
  assert(badTasks.isError);assert.match(badTasks.content[0].text,/nested-array serialization corruption/i);
  // pi_status surfaces elapsed, turns/tools, lastTool, soft-timeout, and live lastProgress
  const progId='status-diag-1';
  mkdirSync(join(dir,'runs',progId),{recursive:true});
  writeFileSync(join(dir,'runs',progId,'meta.json'),JSON.stringify({runId:progId,role:'explore_broad',status:'running',health:'healthy',startedAt:Date.now()-464000,lastActivityAt:Date.now()-20000,turnCount:22,toolCount:54,lastTool:'read',lastProgress:'8% — Sheet scan',softTimeoutExceeded:true,label:'scan-sheet',ownerPid:process.pid}));
  const diagStatus=await call('pi_status',{runId:progId});
  assert(!diagStatus.isError);
  assert.match(diagStatus.content[0].text,/46\d\.\ds, 22t\/54 tools/);
  assert.match(diagStatus.content[0].text,/last=read/);
  assert.match(diagStatus.content[0].text,/soft-timeout/);
  assert.match(diagStatus.content[0].text,/progress=8% — Sheet scan/);
  assert.equal(diagStatus.structuredContent.runs[0].lastProgress,'8% — Sheet scan');
  assert.equal(diagStatus.structuredContent.runs[0].softTimeoutExceeded,true);
  // allowMcp / allowedMcpServers work through lazy JSON-stringified MCP args and CLI flags
  const mcpRo=await call('pi_run',{role:'explore_fast',cwd:dir,prompt:'check mcp',allowMcp:'true',allowedMcpServers:JSON.stringify(['firebase']),mode:'sync',syncWaitSec:10});
  assert(!mcpRo.isError);
  const tlRes=await call('pi_result',{runId:mcpRo.structuredContent.runId,section:'timeline'});
  assert(!tlRes.isError);assert(!tlRes.content[0].text.includes('assistant'));
  const missingRes=await call('pi_result',{runId:'missing-run-id-mcp'});
  assert(missingRes.isError);assert.equal(missingRes.content[0].text,'Unknown run: missing-run-id-mcp');
  const typoRunId=pers.structuredContent.runId.slice(0,30)+'9999999';
  const typoResult=await call('pi_result',{runId:typoRunId});
  assert(typoResult.isError);assert.match(typoResult.content[0].text,new RegExp(`Unknown run: ${typoRunId}.*did you mean: ${pers.structuredContent.runId}`));
  const typoResume=await call('pi_run',{resumeRunId:typoRunId,prompt:'typo retry'});
  assert(typoResume.isError);assert.match(typoResume.content[0].text,new RegExp(`Unknown resumeRunId: ${typoRunId}.*did you mean: ${pers.structuredContent.runId}`));
  // Large (>10KB) interrupted result.md stays strictly bounded in MCP pi_result full_excerpt while preserving report head
  const bigId='interrupted-big-1';
  mkdirSync(join(dir,'runs',bigId),{recursive:true});
  const bigMd='# Run interrupted (failed): Hard timeout exceeded\n\n## Last Assistant Output\nVerdict: NEEDS_FIX\n# P1-01 Big Head\n' + 'X'.repeat(14000) + '\n# P2-99 Tail';
  writeFileSync(join(dir,'runs',bigId,'result.md'),bigMd);
  writeFileSync(join(dir,'runs',bigId,'meta.json'),JSON.stringify({runId:bigId,role:'review_routine',status:'failed',health:'ended',startedAt:Date.now()-900000,endedAt:Date.now(),durationMs:900000,turnCount:20,toolCount:100,resultPath:join(dir,'runs',bigId,'result.md'),eventsPath:join(dir,'runs',bigId,'events.jsonl'),error:'Hard timeout exceeded',excerpt:bigMd.slice(0,2500)}));
  const bigRes=await call('pi_result',{runId:bigId,section:'full_excerpt',maxChars:100000});
  assert(!bigRes.isError);assert(Buffer.byteLength(JSON.stringify(bigRes))<8500);assert.match(bigRes.content[0].text,/# P1-01 Big Head/);
  const cliMcp=JSON.parse((await cli('run','--role','explore_fast','--cwd',dir,'--prompt','cli mcp','--allowed-mcp-servers','firebase,asc','--mode','sync','--sync-wait-sec','10')).stdout);
  assert.equal(cliMcp.run.allowMcp,true);assert.deepEqual(cliMcp.run.allowedMcpServers,['firebase','asc']);
});
test('MCP framed request counts bytes, not Unicode code units',async t=>{
  const {dir,env}=fixture(t);const p=spawn(process.execPath,['bin/mcp-server.mjs','--state-dir='+dir],{env});const text=JSON.stringify({jsonrpc:'2.0',id:'🧪',method:'ping'});const out=[];p.stdout.on('data',c=>out.push(c));p.stdin.end(`Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);await once(p,'close');const [header,body]=Buffer.concat(out).toString().split('\r\n\r\n');assert.equal(header,'Content-Length: '+Buffer.byteLength(body));assert.equal(JSON.parse(body).id,'🧪');
});
test('bin/mcp-server.sh resolves Node >=22 under minimal/older PATH, prepends NODE_DIR, and rejects old Node',async t=>{
  const {dir}=fixture(t);
  // 1. Fake Node 18 ahead of valid Node on PATH must be skipped and valid Node prepended for child processes
  const oldBin=join(dir,'old-bin'), goodBin=join(dir,'good-bin');
  mkdirSync(oldBin,{recursive:true}); mkdirSync(goodBin,{recursive:true});
  writeFileSync(join(oldBin,'node'),`#!/bin/sh\nif [ "$1" = "-e" ]; then exit 1; fi\necho "WRONG_OLD_NODE" >&2\nexit 99\n`,{mode:0o755});
  const markerFile=join(dir,'good-node-used');
  writeFileSync(join(goodBin,'node'),`#!/bin/sh\nif [ "$1" != "-e" ]; then printf '%s' "$PATH" > "${markerFile}"; fi\nexec "${process.execPath}" "$@"\n`,{mode:0o755});
  const p=spawn('/bin/sh',['bin/mcp-server.sh','--state-dir='+dir],{env:{HOME:dir,PATH:`${oldBin}:${goodBin}:/usr/bin:/bin`}});
  const out=[], err=[]; p.stdout.on('data',c=>out.push(c)); p.stderr.on('data',c=>err.push(c));
  p.stdin.end(JSON.stringify({jsonrpc:'2.0',id:99,method:'ping'})+'\n');
  const [code]=await once(p,'close');
  assert.equal(code,0,Buffer.concat(err).toString());
  assert.deepEqual(JSON.parse(Buffer.concat(out).toString().trim()),{jsonrpc:'2.0',id:99,result:{}});
  assert(readFileSync(markerFile,'utf8').startsWith(goodBin + ':'), 'Expected goodBin prepended ahead of oldBin on PATH');

  // 2. Non-'node' runtime name (e.g. agy-node) must shim `node` ahead of oldBin so child `#!/usr/bin/env node` resolves >=22
  const agyBin=join(dir,'agy-bin'); mkdirSync(agyBin,{recursive:true});
  const agyNode=join(agyBin,'agy-node');
  const shimMarker=join(dir,'agy-node-path');
  writeFileSync(agyNode,`#!/bin/sh\nif [ "$1" != "-e" ]; then command -v node > "${shimMarker}"; fi\nexec "${process.execPath}" "$@"\n`,{mode:0o755});
  const pAgy=spawn('/bin/sh',['bin/mcp-server.sh','--state-dir='+dir],{env:{HOME:dir,AGY_PI_BRIDGE_STATE_DIR:dir,AGY_NODE_BIN:agyNode,PATH:`${oldBin}:/usr/bin:/bin`}});
  const outAgy=[], errAgy=[]; pAgy.stdout.on('data',c=>outAgy.push(c)); pAgy.stderr.on('data',c=>errAgy.push(c));
  pAgy.stdin.end(JSON.stringify({jsonrpc:'2.0',id:100,method:'ping'})+'\n');
  const [agyCode]=await once(pAgy,'close');
  assert.equal(agyCode,0,Buffer.concat(errAgy).toString());
  assert.deepEqual(JSON.parse(Buffer.concat(outAgy).toString().trim()),{jsonrpc:'2.0',id:100,result:{}});
  assert.equal(readFileSync(shimMarker,'utf8').trim(),join(dir,'.node-shim','node'));

  // 2b. Non-'node' runtime with no HOME / state dir must fail explicitly rather than falling back to shared /tmp
  const pNoHome=spawn('/bin/sh',['bin/mcp-server.sh','--state-dir='+dir],{env:{AGY_NODE_BIN:agyNode,PATH:`${oldBin}:/usr/bin:/bin`}});
  const errNoHome=[]; pNoHome.stderr.on('data',c=>errNoHome.push(c));
  pNoHome.stdin.end();
  const [noHomeCode]=await once(pNoHome,'close');
  assert.equal(noHomeCode,127);
  assert.match(Buffer.concat(errNoHome).toString(),/Cannot create private Node shim/);

  // 3. Explicit AGY_NODE_BIN pointing to Node <22 must fail clearly with exit 127
  const pOld=spawn('/bin/sh',['bin/mcp-server.sh','--state-dir='+dir],{env:{HOME:dir,PATH:'/usr/bin:/bin',AGY_NODE_BIN:join(oldBin,'node')}});
  const errOld=[]; pOld.stderr.on('data',c=>errOld.push(c));
  pOld.stdin.end();
  const [oldCode]=await once(pOld,'close');
  assert.equal(oldCode,127);
  assert.match(Buffer.concat(errOld).toString(),/older than Node\.js 22/);
});
test('CLI wait/status with wrong --state-dir does not pollute directory and points to default state dir',async t=>{
  const {dir,env,cli}=fixture(t);
  const wrongDir=join(dir,'wrong-repo-dir');
  mkdirSync(wrongDir,{recursive:true});
  const started=JSON.parse((await cli('run','--role','explore_fast','--cwd',dir,'--prompt','ok','--mode','sync','--sync-wait-sec','10')).stdout);
  const res=await new Promise(ok=>{
    const p=spawn(process.execPath,['bin/agy-pi.mjs','wait',started.run.runId,'--mode','all','--state-dir',wrongDir],{env:{...env,AGY_PI_BRIDGE_STATE_DIR:dir}});
    let out='',err='';p.stdout.on('data',c=>out+=c);p.stderr.on('data',c=>err+=c);p.once('close',code=>ok({code,out,err}));
  });
  assert.equal(res.code,1);
  assert.match(res.err,new RegExp(`Unknown run: ${started.run.runId}.*found in default --state-dir.*not in passed --state-dir`));
  assert.equal(existsSync(join(wrongDir,'runs')),false,'Read-only wait with wrong --state-dir must not create runs/ directory');

  // waitCommand omits redundant --state-dir only when dir matches both canonical default and current env default
  const prevEnvState = process.env.AGY_PI_BRIDGE_STATE_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    delete process.env.AGY_PI_BRIDGE_STATE_DIR;
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    const defaultDir = getSharedStateDir({});
    const defaultCmd = waitCommand(['r-def'], defaultDir);
    assert(!defaultCmd.includes('--state-dir'), `Expected default waitCommand to omit --state-dir, got: ${defaultCmd}`);
    assert(!waitCommand(['r-none']).includes('--state-dir'));
    const customCmd = waitCommand(['r-cust'], dir);
    assert(customCmd.includes(`--state-dir '${dir}'`), `Expected custom waitCommand to include --state-dir, got: ${customCmd}`);

    // When env overrides default state dir, explicit canonical default dir MUST keep --state-dir
    process.env.AGY_PI_BRIDGE_STATE_DIR = dir;
    const envOverrideCmd = waitCommand(['r-env'], defaultDir);
    assert(envOverrideCmd.includes(`--state-dir '${defaultDir}'`), `Expected --state-dir preserved under env override, got: ${envOverrideCmd}`);
  } finally {
    if (prevEnvState === undefined) delete process.env.AGY_PI_BRIDGE_STATE_DIR; else process.env.AGY_PI_BRIDGE_STATE_DIR = prevEnvState;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR; else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
  }
});
