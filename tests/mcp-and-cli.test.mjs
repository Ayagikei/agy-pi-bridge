import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { JsonlLineSplitter } from '../lib/jsonl-stream.mjs';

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
