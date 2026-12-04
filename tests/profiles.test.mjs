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
