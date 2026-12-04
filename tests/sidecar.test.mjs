import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridgeSidecarServer } from '../sidecars/bridge/main.mjs';
import { readLiveBridgeInfo } from '../lib/bridge.mjs';

function makeMockPi(dir) {
  const bin = join(dir, 'mock-pi.mjs');
  writeFileSync(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.7.0-mock'); process.exit(0); }
if (args.includes('--list-models')) {
  console.log('provider   model');
  console.log('openai     gpt-5');
  console.log('openai     gpt-5-mini');
  process.exit(0);
}
console.log(JSON.stringify({ type: 'session', version: 3, id: 'sess-ui-1', cwd: process.cwd() }));
console.log(JSON.stringify({ type: 'turn_start' }));
console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc1', toolName: 'read', args: { path: 'README.md' } }));
console.log(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'tc1', toolName: 'read', durationMs: 12, isError: false }));
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Verdict: APPROVE\\nAll good.' }], stopReason: 'stop' } }));
console.log(JSON.stringify({ type: 'agent_settled', aborted: false }));
`);
  chmodSync(bin, 0o755);
  return bin;
}

test('sidecar serves UI HTML, enforces token auth, supports Role CRUD, SSE and live runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-pi-sidecar-'));
  const stateDir = join(root, 'state');
  const workDir = join(root, 'repo');
  const piBin = makeMockPi(root);
  writeFileSync(join(root, 'placeholder'), '');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(workDir, { recursive: true });

  const uiToken = 'test-ui-token-123';
  const app = await createBridgeSidecarServer({ port: 0, token: uiToken, stateDir, piBin });
  const base = `http://127.0.0.1:${app.port}`;
  const headers = { 'X-Sidecar-Token': uiToken, 'Content-Type': 'application/json' };

  try {
    // 1. HTML UI & preload.js are public, and inline JS compiles cleanly
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Pi Bridge/);
    assert.match(html, /Roles Studio/);
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Expected inline UI script');
    assert.doesNotThrow(() => new Function(scriptMatch[1]));

    // 2. Unauthorized API request is rejected with 401
    const unauth = await fetch(`${base}/api/state`);
    assert.equal(unauth.status, 401);

    // 3. Bridge discovery works
    const live = await readLiveBridgeInfo(process.env, stateDir);
    assert.equal(live?.port, app.port);

    // 4. Initial state, settings persistence & models discovery
    const st = await (await fetch(`${base}/api/state`, { headers })).json();
    assert.equal(st.piAvailable, true);
    assert.equal(st.piVersion, '1.7.0-mock');
    assert.equal(st.roles.length, 10);
    assert.equal(st.settings.language, 'en');
    assert.ok(st.profilesPath.endsWith('profiles.json'));

    const savedSet = await (await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ language: 'zh-CN', activePollMs: 2000, idlePollMs: 10000 }),
    })).json();
    assert.deepEqual(savedSet.settings, { language: 'zh-CN', activePollMs: 2000, idlePollMs: 10000 });
    const st2 = await (await fetch(`${base}/api/state`, { headers })).json();
    assert.equal(st2.settings.language, 'zh-CN');

    const modelsRes = await (await fetch(`${base}/api/models?force=1`, { headers })).json();
    assert.deepEqual(modelsRes.models, ['openai/gpt-5', 'openai/gpt-5-mini']);

    // 5. Subscribe to SSE and test Role upsert + import + reset + delete
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, { headers: { 'X-Sidecar-Token': uiToken }, signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    assert.match(Buffer.from(firstChunk.value).toString('utf8'), /: connected/);

    // Upsert custom role
    const up = await (await fetch(`${base}/api/roles/upsert`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        profile: {
          id: 'security_audit',
          label: 'Security Audit',
          description: 'Audit auth boundaries',
          category: 'custom',
          model: 'openai/gpt-5',
          thinking: 'high',
          readOnly: true,
          allowSubagents: false,
        },
      }),
    })).json();
    assert.equal(up.role.id, 'security_audit');
    assert.equal(up.role.builtin, false);
    assert.equal(up.roles.length, 11);

    // SSE received roles change event
    const evChunk = await reader.read();
    assert.match(Buffer.from(evChunk.value).toString('utf8'), /"kind":"roles"/);

    // Override built-in role and reset it
    const mod = await (await fetch(`${base}/api/roles/upsert`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profile: { id: 'review_routine', model: 'openai/gpt-5-mini', thinking: 'medium' } }),
    })).json();
    assert.equal(mod.role.overridden, true);
    assert.equal(mod.role.model, 'openai/gpt-5-mini');

    const rst = await (await fetch(`${base}/api/roles/reset`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'review_routine' }),
    })).json();
    assert.equal(rst.roles.find(r => r.id === 'review_routine').overridden, false);

    // Delete custom role
    const del = await (await fetch(`${base}/api/roles/delete`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'security_audit' }),
    })).json();
    assert.equal(del.deleted, 'security_audit');
    assert.equal(del.roles.length, 10);

    // 6. Start a live run via Sidecar API and verify detail + history cleanup
    const started = await (await fetch(`${base}/api/runs/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ role: 'review_routine', cwd: workDir, prompt: 'Check diff', mode: 'sync', syncWaitSec: 15 }),
    })).json();
    assert.equal(started.run.status, 'completed');
    assert.equal(started.run.lastTool, 'read');
    assert.equal(started.run.verdict, 'Verdict: APPROVE');

    const detail = await (await fetch(`${base}/api/runs/${started.run.runId}`, { headers })).json();
    assert.equal(detail.detail.timeline.length, 1);
    assert.match(detail.detail.resultText, /APPROVE/);

    const cleared = await (await fetch(`${base}/api/runs/clear-history`, { method: 'POST', headers, body: '{}' })).json();
    assert.equal(cleared.removed, 1);

    sseAbort.abort();
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
