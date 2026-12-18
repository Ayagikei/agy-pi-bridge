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
    assert.match(html, /id="rfCodexFastMode"/);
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
    assert.ok(st.roles.every(role => role.codexFastMode === 'inherit'));
    assert.equal(st.settings.language, 'en');
    assert.equal(st.settings.showPrompt, true);
    assert.equal(st.settings.showAssistantOutput, true);
    assert.ok(st.profilesPath.endsWith('profiles.json'));

    const savedSet = await (await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ language: 'zh-CN', activePollMs: 2000, idlePollMs: 10000, showPrompt: false, showAssistantOutput: false }),
    })).json();
    assert.deepEqual(savedSet.settings, { language: 'zh-CN', activePollMs: 2000, idlePollMs: 10000, showPrompt: false, showAssistantOutput: false });
    const st2 = await (await fetch(`${base}/api/state`, { headers })).json();
    assert.equal(st2.settings.language, 'zh-CN');
    assert.equal(st2.settings.showPrompt, false);
    assert.equal(st2.settings.showAssistantOutput, false);
    const badSetRes = await fetch(`${base}/api/settings`, {
      method: 'POST', headers, body: JSON.stringify({ showPrompt: 'yes' }),
    });
    assert.equal(badSetRes.status, 400);

    const modelsRes = await (await fetch(`${base}/api/models?force=1`, { headers })).json();
    assert.deepEqual(modelsRes.models, ['openai/gpt-5', 'openai/gpt-5-mini']);

    // 5. Subscribe to SSE and test Role upsert + import + reset + delete
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, { headers: { 'X-Sidecar-Token': uiToken }, signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    assert.match(Buffer.from(firstChunk.value).toString('utf8'), /: connected/);

    // Upsert custom role (read-only with allowedMcpServers)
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
          codexFastMode: 'on',
          readOnly: true,
          allowMcp: true,
          allowedMcpServers: ['firebase'],
          allowSubagents: false,
        },
      }),
    })).json();
    assert.equal(up.role.id, 'security_audit');
    assert.equal(up.role.builtin, false);
    assert.equal(up.role.codexFastMode, 'on');
    assert.equal(up.role.allowMcp, true);
    assert.deepEqual(up.role.allowedMcpServers, ['firebase']);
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
    assert.equal(detail.detail.timeline.length, 2);
    assert.equal(detail.detail.timeline[0].toolName, 'read');
    assert.equal(detail.detail.timeline[1].type, 'assistant_message');
    assert.match(detail.detail.timeline[1].detail, /APPROVE/);
    assert.match(detail.detail.promptText, /Check diff/);
    assert.match(detail.detail.resultText, /APPROVE/);

    const missingRunRes = await fetch(`${base}/api/runs/missing-run-id-xyz`, { headers });
    assert.equal(missingRunRes.status, 404);
    assert.equal((await missingRunRes.json()).error, 'Unknown run: missing-run-id-xyz');

    const typoSidecarId = started.run.runId.slice(0, 30) + '8888888';
    const typoSidecarRes = await fetch(`${base}/api/runs/${typoSidecarId}`, { headers });
    assert.equal(typoSidecarRes.status, 404);
    assert.match((await typoSidecarRes.json()).error, new RegExp(`Unknown run: ${typoSidecarId}.*did you mean: ${started.run.runId}`));

    const stWithStorage = await (await fetch(`${base}/api/state`, { headers })).json();
    assert.equal(stWithStorage.storage.runCount, 1);
    assert(stWithStorage.storage.eventsBytes > 0);

    const pruned = await (await fetch(`${base}/api/runs/prune-events`, { method: 'POST', headers, body: '{}' })).json();
    assert.equal(pruned.removedRuns, 0);
    assert.equal(pruned.prunedEvents, 1);
    assert(pruned.freedBytes > 0);
    const detailAfterPrune = await (await fetch(`${base}/api/runs/${started.run.runId}`, { headers })).json();
    assert.match(detailAfterPrune.detail.resultText, /APPROVE/);
    assert.equal(detailAfterPrune.detail.eventsPath, null);
    assert.equal(detailAfterPrune.detail.eventsPruned, true);

    const cleared = await (await fetch(`${base}/api/runs/clear-history`, { method: 'POST', headers, body: '{}' })).json();
    assert.equal(cleared.removed, 1);

    sseAbort.abort();
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('detached run owners survive sidecar restart and respond quickly to cross-process cancel', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-pi-detached-'));
  const stateDir = join(root, 'state');
  const workDir = join(root, 'repo');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(workDir, { recursive: true });
  const piBin = join(root, 'slow-pi.mjs');
  writeFileSync(piBin, `#!/usr/bin/env node
const prompt = process.argv.at(-1) || '';
if (prompt.includes('stay-alive')) {
  console.log(JSON.stringify({ type: 'turn_start' }));
  setInterval(() => {}, 1000);
} else {
  console.log(JSON.stringify({ type: 'turn_start' }));
  setTimeout(() => {
    console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'survived restart!' }], stopReason: 'stop' } }));
    console.log(JSON.stringify({ type: 'agent_settled', aborted: false }));
    process.exit(0);
  }, 450);
}
`);
  chmodSync(piBin, 0o755);

  const token = 'restart-token';
  const headers = { 'X-Sidecar-Token': token, 'Content-Type': 'application/json' };
  const app1 = await createBridgeSidecarServer({ port: 0, token, stateDir, piBin, detachedRuns: true });
  let app2;
  try {
    // Launch async run via Sidecar 1, then immediately shut down Sidecar 1
    const started = await (await fetch(`http://127.0.0.1:${app1.port}/api/runs/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ role: 'explore_fast', cwd: workDir, prompt: 'finish-after-restart', mode: 'async' }),
    })).json();
    assert.equal(started.run.status, 'running');
    await app1.close();

    // Start Sidecar 2 on the same stateDir and verify the run finishes cleanly
    app2 = await createBridgeSidecarServer({ port: 0, token, stateDir, piBin, detachedRuns: true });
    let finalRun;
    for (let i = 0; i < 40; i++) {
      const res = await (await fetch(`http://127.0.0.1:${app2.port}/api/runs/${started.run.runId}`, { headers })).json();
      finalRun = res.run;
      if (finalRun.status !== 'running') break;
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(finalRun.status, 'completed');
    assert.match(finalRun.summary || finalRun.excerpt || '', /survived restart!/);

    // Verify fast cross-process cancellation via cancel.json watcher
    const longRun = await (await fetch(`http://127.0.0.1:${app2.port}/api/runs/start`, {
      method: 'POST', headers,
      body: JSON.stringify({ role: 'explore_fast', cwd: workDir, prompt: 'stay-alive', mode: 'async' }),
    })).json();
    const t0 = Date.now();
    const cancelled = await (await fetch(`http://127.0.0.1:${app2.port}/api/runs/cancel`, {
      method: 'POST', headers,
      body: JSON.stringify({ runId: longRun.run.runId, reason: 'user stop' }),
    })).json();
    assert.equal(cancelled.run.status, 'cancelled');
    assert.ok(Date.now() - t0 < 3000, 'Expected fast cross-process cancel');
  } finally {
    await app1.close().catch(() => {});
    if (app2) await app2.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
