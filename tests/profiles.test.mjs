import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoleRegistry, computeEffectiveExcludeTools, listAvailableModels, formatModelListText } from '../lib/profiles.mjs';

function fixture(t){ const dir=mkdtempSync(join(tmpdir(),'pi-profiles-')); t.after(()=>rmSync(dir,{recursive:true,force:true})); return dir; }
test('role policies preserve device shell access and reload overrides across registries',t=>{
  const dir=fixture(t), a=new RoleRegistry(dir), b=new RoleRegistry(dir);
  assert.equal(a.list().length,10);assert(a.list().every(r=>r.model===''));
  assert.deepEqual(computeEffectiveExcludeTools(a.get('accept_mobile')),['edit','write','subagent','subagent_wait']);
  assert.deepEqual(computeEffectiveExcludeTools(a.get('accept_orchestrator')),['edit','write']);
  assert(computeEffectiveExcludeTools(a.get('review_deep')).includes('bash'));
  assert(computeEffectiveExcludeTools(a.get('review_deep')).includes('codemode'));
  assert(computeEffectiveExcludeTools(a.get('review_deep')).includes('mcp__*'));
  assert(!computeEffectiveExcludeTools(a.get('accept_mobile')).includes('mcp__*'));
  assert.equal(a.get('review_routine').sessionMode,'persistent');
  assert.equal(a.get('review_deep').sessionMode,'persistent');
  assert.equal(a.get('review_deep').softTimeoutSec,900);
  assert.equal(a.get('review_deep').hardTimeoutSec,1800);
  assert.equal(a.get('review_routine').readOnly,true);
  assert.equal(a.get('review_routine').allowMcp,false);
  assert.equal(a.get('accept_mobile').allowMcp,true);
  assert.equal(a.get('explore_fast').sessionMode,'ephemeral');
  assert.equal(a.get('explore_broad').sessionMode,'ephemeral');
  assert.equal(a.get('explore_deep').sessionMode,'persistent');
  const roMcpExcludes=computeEffectiveExcludeTools(a.get('review_deep'),{allowedMcpServers:['firebase']});
  assert(roMcpExcludes.includes('bash'));
  assert(roMcpExcludes.includes('codemode'));
  assert(roMcpExcludes.includes('mcp__node_repl'));
  assert(roMcpExcludes.includes('mcp__node_repl__*'));
  assert(!roMcpExcludes.includes('mcp'));
  assert(!roMcpExcludes.includes('mcp__*'));
  const acceptNoMcp=computeEffectiveExcludeTools(a.get('accept_mobile'),{allowMcp:false});
  assert(acceptNoMcp.includes('mcp__*'));
  a.upsert({id:'custom_rw',readOnly:false});assert.equal(b.get('custom_rw').allowMcp,true);b.delete('custom_rw');
  // Explicit allowMcp: false clears stale allowedMcpServers on merge
  a.upsert({id:'review_routine',allowMcp:true,allowedMcpServers:['firebase']});
  assert.equal(b.get('review_routine').allowMcp,true);
  a.upsert({id:'review_routine',allowMcp:false});
  assert.equal(b.get('review_routine').allowMcp,false);
  assert.deepEqual(b.get('review_routine').allowedMcpServers,[]);
  assert(computeEffectiveExcludeTools(b.get('review_routine')).includes('mcp__*'));
  // Legacy built-in override setting readOnly: true without explicit allowMcp defaults MCP off
  a.upsert({id:'implement_logic',readOnly:true});
  assert.equal(b.get('implement_logic').allowMcp,false);
  assert(computeEffectiveExcludeTools(b.get('implement_logic')).includes('mcp__*'));
  b.reset('review_routine');b.reset('implement_logic');
  a.upsert({id:'review_deep',model:'provider/demo',syncWaitSec:300});assert.equal(b.get('review_deep').model,'provider/demo');assert.equal(b.get('review_deep').syncWaitSec,140);
  a.importProfiles({z:{},a:{sessionMode:'persistent'}});assert.deepEqual(b.list().slice(-2).map(r=>r.id),['a','z']);
  assert.throws(()=>a.delete('review_deep'),/reset/);assert.throws(()=>a.importProfiles([{id:'bad'},{id:'worse',thinking:'wrong'}]),/thinking/);assert.equal(b.get('bad'),null);
  b.reset();assert(!a.get('review_deep').overridden);assert(a.get('z'));b.delete('z');assert(!a.get('z'));
});
test('model discovery deduplicates table rows, supports provider/query filtering and provider-grouped summaries',async t=>{
  const bin=join(fixture(t),'pi');const write=body=>writeFileSync(bin,`#!/usr/bin/env node\nconsole.log(${JSON.stringify(body)})`,{mode:0o755});
  write('provider model context\ntest first 8k\ntest first 8k');assert.deepEqual((await listAvailableModels({piBin:bin})).models,['test/first']);
  write('provider model context\ntest second 8k\nopenai gpt-5-mini 128k\nopenai gpt-5 128k');
  assert.deepEqual((await listAvailableModels({piBin:bin})).models,['test/first']);
  assert.deepEqual((await listAvailableModels({piBin:bin,force:true})).models,['test/second','openai/gpt-5-mini','openai/gpt-5']);
  assert.deepEqual((await listAvailableModels({piBin:bin,provider:'openai'})).models,['openai/gpt-5-mini','openai/gpt-5']);
  assert.deepEqual((await listAvailableModels({piBin:bin,query:'mini'})).models,['openai/gpt-5-mini']);
  // Large unfiltered catalog groups by provider instead of silently cutting off later providers
  const many=['provider model context',...Array.from({length:120},(_,i)=>`cursor model-very-long-name-${i} 128k`),'openai gpt-5-mini 128k'].join('\n');
  write(many);
  const all=await listAvailableModels({piBin:bin,force:true});
  const text=formatModelListText(all);
  assert.match(text,/cursor \(120\)/);
  assert.match(text,/openai \(1\): openai\/gpt-5-mini/);
});
test('model discovery never caches failures, preserves prior cache on timeout, and surfaces stderr',async t=>{
  const bin=join(fixture(t),'pi');
  writeFileSync(bin,`#!/usr/bin/env node\nconsole.log('provider model\\nopenai gpt-5');`,{mode:0o755});
  const ok=await listAvailableModels({piBin:bin,force:true});
  assert.deepEqual(ok.models,['openai/gpt-5']);
  assert.equal(ok.error,null);

  // Timeout on forced refresh reuses cached models with a descriptive warning
  writeFileSync(bin,`#!/usr/bin/env node\nsetTimeout(()=>{}, 5000);`,{mode:0o755});
  const degraded=await listAvailableModels({piBin:bin,force:true,timeoutMs:120});
  assert.deepEqual(degraded.models,['openai/gpt-5']);
  assert.equal(degraded.error,null);
  assert.match(degraded.warning,/timed out after 120ms/);

  // Fresh binary with no prior cache reports stderr and does NOT poison subsequent retries
  const bin2=join(fixture(t),'pi2');
  writeFileSync(bin2,`#!/usr/bin/env node\nconsole.error('auth store locked'); process.exit(1);`,{mode:0o755});
  const fail=await listAvailableModels({piBin:bin2});
  assert.deepEqual(fail.models,[]);
  assert.match(fail.error,/auth store locked/);
  writeFileSync(bin2,`#!/usr/bin/env node\nconsole.log('provider model\\nopenai gpt-5-mini');`,{mode:0o755});
  const recovered=await listAvailableModels({piBin:bin2});
  assert.deepEqual(recovered.models,['openai/gpt-5-mini']);
  assert.equal(recovered.error,null);
});
