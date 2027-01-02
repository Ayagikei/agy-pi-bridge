import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlLineSplitter, PiEventTracker, detectProviderModelError, detectTransientNetworkError } from '../lib/jsonl-stream.mjs';
import { buildInterruptedResult, extractHighlights, formatMultiRunJson, formatMultiRunReport, formatRunStatusLine, formatRunSummaryText, stripBenignStderr } from '../lib/format.mjs';

test('JSONL splits only LF, even across single-byte UTF-8 chunks',()=>{
  const values=[], parser=new JsonlLineSplitter(l=>values.push(JSON.parse(l)));
  for(const b of Buffer.from('"😀\u2028中\u2029"\r\n42')) parser.write(Buffer.from([b])); parser.end();assert.deepEqual(values,['😀\u2028中\u2029',42]);
});
test('tracker reconciles blocks with final message, tracks tools and bounds timeline',()=>{
  const t=new PiEventTracker(); const update=(type,contentIndex,value)=>t.consume({type:'message_update',assistantMessageEvent:{type,contentIndex,...value}});
  update('text_delta',1,{delta:'B'});update('text_delta',0,{delta:'a'});update('text_end',0,{content:'A'});assert.equal(t.partialText,'A\nB');
  for(let i=0;i<140;i++)t.consume({type:'compaction_start'});
  t.consume({type:'tool_execution_start',toolCallId:'x',toolName:'read',args:{path:'x'}});t.consume({type:'tool_execution_end',toolCallId:'x',durationMs:35,isError:true});
  assert.equal(t.timeline.length,120);assert.equal(t.timeline.at(-1).durationMs,35);assert(t.timeline.at(-1).isError);
  t.consume({type:'message_end',message:{role:'assistant',content:[{type:'thinking',thinking:'private'},{type:'text',text:'final'}],usage:{output:7}}});
  t.consume({type:'message_end',message:{role:'assistant',content:[{type:'toolCall',name:'bash'}],usage:{output:8}}});
  assert.equal(t.timeline.filter(ev=>ev.type==='assistant_message').length,1);
  assert.equal(t.timeline.find(ev=>ev.type==='assistant_message').detail,'final');
  t.consume({type:'tool_execution_start',toolCallId:'p1',toolName:'desk_progress',args:{percent:60,title:'QA',note:'step 6 done'}});
  t.consume({type:'tool_execution_start',toolCallId:'b1',toolName:'bash',args:{command:'adb exec-out screencap -p > /tmp/cap_01.png; ls -la'}});
  t.consume({type:'tool_execution_start',toolCallId:'b2',toolName:'bash',args:{command:'xcrun simctl io booted screenshot /tmp/sim_step.png'}});
  t.consume({type:'tool_execution_start',toolCallId:'b3',toolName:'bash',args:{command:'xcrun simctl io booted screenshot "/tmp/sim shot 2.png"'}});
  t.consume({type:'tool_execution_start',toolCallId:'r1',toolName:'read',args:{path:'/tmp/my shot.webp'}});
  t.consume({type:'tool_execution_start',toolCallId:'w1',toolName:'write',args:{path:'/tmp/out.txt',content:'A'.repeat(200000)}});
  t.consume({type:'tool_execution_start',toolCallId:'m1',toolName:'mcp_shot',args:{device:'sim'}});
  t.consume({type:'tool_execution_end',toolCallId:'m1',toolName:'mcp_shot',isError:false,result:{content:[{type:'text',text:'Saved /tmp/tool_ret.png'}],screenshotPath:'/tmp/tool_field.webp',details:{imagePath:'/tmp/tool_details.png'}}});
  t.consume({type:'agent_settled',aborted:false});
  assert.equal(t.finalText,'');assert.equal(t.lastAssistantText,'final');
  assert.match(t.lastProgress,/60% — QA — step 6 done/);
  assert(t.observedImages.has('/tmp/cap_01.png'));
  assert(t.observedImages.has('/tmp/sim_step.png'));
  assert(t.observedImages.has('/tmp/sim shot 2.png'));
  assert(t.observedImages.has('/tmp/my shot.webp'));
  assert(t.observedImages.has('/tmp/tool_ret.png'));
  assert(t.observedImages.has('/tmp/tool_field.webp'));
  assert(t.observedImages.has('/tmp/tool_details.png'));
  assert.deepEqual(t.usage,{output:8});assert(t.settled);
  const longText = 'X'.repeat(1500);
  t.consume({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'streaming'}});
  assert.equal(t.isStreaming,true);
  t.consume({type:'message_end',message:{role:'assistant',content:[{type:'text',text:longText}]}});
  assert.equal(t.isStreaming,false);
  const longEv = t.timeline.at(-1);
  assert.equal(longEv.type,'assistant_message');assert.equal(longEv.truncated,true);assert(longEv.detail.endsWith('…'));assert(longEv.detail.length<=1200);
  assert.equal(t.partialText,'');assert.equal(t.fullPartialText,'');

  // Streaming >8KB keeps full head-to-tail text in fullPartialText while partialText stays 8KB tail preview
  t.consume({type:'turn_start'});
  t.consume({type:'message_start',message:{role:'assistant'}});
  const head='HEAD-VERDICT-P1-01\n', mid='M'.repeat(10000), tail='\nTAIL-P2-06';
  t.consume({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:head}});
  t.consume({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:mid}});
  t.consume({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:tail}});
  assert.equal(t.partialText.length,8192);
  assert(!t.partialText.includes('HEAD-VERDICT-P1-01'));
  assert.equal(t.fullPartialText,head+mid+tail);
  assert.ok(t.lastTextDeltaAt > 0);
  assert.equal(t.hasToolCallInTurn,false);
  // toolcall_delta marks turn as tool-calling and clears text delta freshness
  t.consume({type:'message_update',assistantMessageEvent:{type:'toolcall_delta',contentIndex:1,delta:'{"cmd":"ls"}'}});
  assert.equal(t.hasToolCallInTurn,true);
  assert.equal(t.lastTextDeltaAt,0);
  // buildInterruptedResult preserves full lastAssistantText in result.md without 2KB truncation
  const interruptedMd = buildInterruptedResult({ run:{runId:'r-long',status:'failed',durationMs:900400,turnCount:5,toolCount:10}, reason:'Hard timeout exceeded', lastAssistantText:head+mid+tail });
  assert(interruptedMd.includes('HEAD-VERDICT-P1-01'));
  assert(interruptedMd.includes('TAIL-P2-06'));
  assert(interruptedMd.length > 10000);

  // >16 text blocks keep head blocks under shared 512Ki budget; empty/duplicate/missing-content text_end never fabricates freshness or wipes text
  t.consume({type:'turn_start'});
  t.consume({type:'message_start',message:{role:'assistant'}});
  for (let i = 0; i < 18; i++) {
    t.consume({type:'message_update',assistantMessageEvent:{type:'text_delta',contentIndex:i,delta:`BLK-${i}-`+'z'.repeat(100)}});
  }
  assert(t.fullPartialText.includes('BLK-0-'), 'Expected head block preserved past 16 blocks');
  assert(t.fullPartialText.includes('BLK-17-'));
  const prevDeltaAt = t.lastTextDeltaAt;
  t.lastTextDeltaAt = 12345;
  t.consume({type:'message_update',assistantMessageEvent:{type:'text_end',contentIndex:0,content:`BLK-0-`+'z'.repeat(100)}});
  assert.equal(t.lastTextDeltaAt, 12345, 'Duplicate text_end must not refresh delta freshness');
  t.consume({type:'message_update',assistantMessageEvent:{type:'text_end',contentIndex:0}});
  assert(t.fullPartialText.includes('BLK-0-'), 'Missing content in text_end must not wipe existing text');
  assert.equal(t.lastTextDeltaAt, 12345);
  assert.ok(prevDeltaAt > 0);
  // agent_end does not set settledAt; only true non-aborted agent_settled sets settledAt
  t.consume({type:'agent_end',willRetry:false});
  assert.equal(t.settled, true);
  assert.equal(t.settledAt, 0);
  t.consume({type:'agent_settled',aborted:false});
  assert.ok(t.settledAt > 0);
  // Non-assistant message_start does not wipe streaming state
  t.consume({type:'message_start',message:{role:'user'}});
  assert.equal(t.isStreaming, false);
});
test('summaries preserve evidence paths within UTF-8 byte budget and deduplicate identical error text',()=>{
  const h=extractHighlights('Verdict: pass\nP1: example\n`/tmp/my screen.png`');assert.equal(h.findingCount,1);assert.deepEqual(h.screenshotPaths,['/tmp/my screen.png']);
  const text=formatRunSummaryText({...h,resultPath:'/a/result.md',eventsPath:'/a/events.jsonl',excerpt:'🧪'.repeat(6000)});assert(Buffer.byteLength(text)<=8000);assert.match(text,/\/a\/result.md/);assert(!text.includes('\ufffd'));
  const dup=formatRunSummaryText({runId:'r1',role:'review_routine',status:'failed',health:'ended',startedAt:Date.now(),resultPath:'/a/r.md',eventsPath:'/a/e.jsonl',error:'boom',excerpt:'boom'});
  assert.equal(dup.split('boom').length-1,1);

  // Multi-run report fairly allocates bytes so every run keeps status header, session, resultPath, verdict, and body preview
  const longRuns = [1, 2, 3].map(n => ({
    runId: `run-${n}`, role: 'review_deep', model: 'openai/test', status: 'failed', health: 'ended',
    startedAt: Date.now() - 1200000, durationMs: 1200400, turnCount: 40 + n, toolCount: 250 + n,
    sessionId: `sess-${n}`, error: 'Hard timeout exceeded', verdict: `Verdict: NEEDS_FIX_${n}`,
    resultPath: `/tmp/runs/run-${n}/result.md`, eventsPath: `/tmp/runs/run-${n}/events.jsonl`,
    excerpt: `Verdict: NEEDS_FIX_${n}\n审查正文块-${n}-` + '中文内容'.repeat(400),
  }));
  const multi = formatMultiRunReport(longRuns, { maxBytes: 5999 });
  assert(Buffer.byteLength(multi) <= 5999);
  assert(!multi.includes('\ufffd'));
  for (const n of [1, 2, 3]) {
    assert(multi.includes(`run-${n} | review_deep`), `Missing header for run-${n}`);
    assert(multi.includes(`session=sess-${n}`), `Missing session for run-${n}`);
    assert(multi.includes(`/tmp/runs/run-${n}/result.md`), `Missing resultPath for run-${n}`);
    assert(multi.includes(`Verdict: NEEDS_FIX_${n}`), `Missing verdict for run-${n}`);
    assert(multi.includes(`审查正文块-${n}-`), `Missing body excerpt for run-${n}`);
    assert.equal(multi.split(`Verdict: NEEDS_FIX_${n}`).length - 1, 1, `Verdict should not duplicate for run-${n}`);
  }

  // Water-filling transfers unused budget from short runs to longer runs
  const mixed = formatMultiRunReport([
    { runId: 'short-1', role: 'explore_fast', status: 'completed', health: 'ended', durationMs: 1000, resultPath: '/tmp/s1/result.md', excerpt: 'tiny ok' },
    { runId: 'long-2', role: 'review_deep', status: 'completed', health: 'ended', durationMs: 5000, resultPath: '/tmp/l2/result.md', excerpt: 'HEAD-2 ' + 'A'.repeat(4000) },
  ], { maxBytes: 2400 });
  assert(Buffer.byteLength(mixed) <= 2400);
  assert(mixed.includes('tiny ok'));
  assert(mixed.includes('HEAD-2 ' + 'A'.repeat(1200)));

  // Partial-prefix verdict must NOT strip body text, and long truncated verdict must keep full tail in body
  const prefixOut = formatMultiRunReport([
    { runId: 'p1', role: 'review_routine', status: 'completed', health: 'ended', durationMs: 1000, verdict: 'Verdict: PASS', excerpt: 'Verdict: PASS_WITH_WARNINGS\nDetail body' },
    { runId: 'p2', role: 'review_routine', status: 'completed', health: 'ended', durationMs: 1000, verdict: '结论：' + '很长结论'.repeat(30) + 'TAIL_END', excerpt: '结论：' + '很长结论'.repeat(30) + 'TAIL_END\nMore details' },
  ], { maxBytes: 5999 });
  assert(prefixOut.includes('Verdict: PASS_WITH_WARNINGS'), 'Must not partially strip first line');
  assert(prefixOut.includes('TAIL_END'), 'Must not drop tail of truncated long verdict');

  // Realistic UUID + long paths trigger Tier 2 compact 2-line fallback while preserving all resultPaths
  const manyCompact = Array.from({ length: 24 }, (_, i) => {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    return {
      runId: id, role: 'review_routine', model: 'openai/test-model', status: 'completed', health: 'ended',
      durationMs: 10000, turnCount: 5, toolCount: 20, sessionId: `sess-${id}`,
      resultPath: `/home/user/.gemini/antigravity/plugin_state/agy-pi-bridge/runs/${id}/result.md`,
      eventsPath: `/home/user/.gemini/antigravity/plugin_state/agy-pi-bridge/runs/${id}/events.jsonl`,
      excerpt: 'Long report '.repeat(300),
    };
  });
  const compactOut = formatMultiRunReport(manyCompact, { maxBytes: 5999 });
  assert(Buffer.byteLength(compactOut) <= 5999);
  assert(compactOut.includes('00000000-0000-4000-8000-000000000023'));
  assert(compactOut.includes('/00000000-0000-4000-8000-000000000023/result.md'));

  // Tight maxBytes (64B) preserves all minimal status lines without fixed-floor overflow clipping
  const tight64 = formatMultiRunReport([
    { runId: 'a', status: 'completed', health: 'ended', resultPath: '/very/long/path/a/result.md' },
    { runId: 'b', status: 'completed', health: 'ended', resultPath: '/very/long/path/b/result.md' },
    { runId: 'c', status: 'completed', health: 'ended', resultPath: '/very/long/path/c/result.md' },
  ], { maxBytes: 64 });
  assert(Buffer.byteLength(tight64) <= 64);
  assert(tight64.includes('a completed/ended') && tight64.includes('b completed/ended') && tight64.includes('c completed/ended'));
  assert.equal(formatMultiRunReport(manyCompact, { maxBytes: 0 }), '');

  // formatMultiRunJson: 25 runs with realistic UUIDs & long Chinese verdicts genuinely force Tier 3 (verdict omitted, all resultPaths preserved)
  const tier3Runs = Array.from({ length: 25 }, (_, i) => {
    const id = `11111111-1111-4000-8000-${String(i).padStart(12, '0')}`;
    return {
      runId: id, role: 'review_deep', status: 'completed', health: 'ended', exitCode: 0,
      verdict: '审查结论：' + '详尽中文结论说明'.repeat(20),
      resultPath: `/home/user/.gemini/antigravity/plugin_state/agy-pi-bridge/runs/${id}/result.md`,
      eventsPath: `/home/user/.gemini/antigravity/plugin_state/agy-pi-bridge/runs/${id}/events.jsonl`,
    };
  });
  const jsonTier3 = formatMultiRunJson(tier3Runs, { maxBytes: 5999 });
  assert(Buffer.byteLength(jsonTier3) <= 5999);
  const parsedTier3 = JSON.parse(jsonTier3);
  assert.equal(parsedTier3.runs.length, 25);
  assert.equal(parsedTier3.runs[0].verdict, undefined, 'Expected Tier 3 essential payload without verdict');
  assert.equal(parsedTier3.runs[24].resultPath, tier3Runs[24].resultPath);

  // 120 runs (117 running/healthy + trailing stalled, cancelled, failed) genuinely force Tier 4 JSON truncation & Tier 3 text truncation with strict severity order
  const hugeBatch = Array.from({ length: 120 }, (_, i) => {
    const id = `22222222-2222-4000-8000-${String(i).padStart(12, '0')}`;
    const base = { runId: id, role: 'review_deep', resultPath: `/home/user/.gemini/antigravity/plugin_state/agy-pi-bridge/runs/${id}/result.md` };
    if (i === 117) return { ...base, status: 'running', health: 'stalled', exitCode: null };
    if (i === 118) return { ...base, status: 'cancelled', health: 'ended', exitCode: 130 };
    if (i === 119) return { ...base, status: 'failed', health: 'ended', exitCode: 1 };
    return { ...base, status: 'running', health: 'healthy', exitCode: null };
  });
  const jsonTier4 = formatMultiRunJson(hugeBatch, { maxBytes: 5999 });
  assert(Buffer.byteLength(jsonTier4) <= 5999);
  const parsedTier4 = JSON.parse(jsonTier4);
  assert.equal(parsedTier4.count, 120);
  assert.equal(parsedTier4.truncated, true, 'Expected Tier 4 JSON truncation for 120 UUID runs');
  assert(parsedTier4.omitted > 0);
  assert(parsedTier4.summary.startsWith(
    '22222222-2222-4000-8000-000000000119 failed/ended; 22222222-2222-4000-8000-000000000118 cancelled/ended; 22222222-2222-4000-8000-000000000117 running/stalled',
  ), 'Severity order must place failed > cancelled > stalled ahead of running');

  const textTier3 = formatMultiRunReport(hugeBatch, { maxBytes: 5999 });
  assert(Buffer.byteLength(textTier3) <= 5999);
  assert(textTier3.startsWith(
    '22222222-2222-4000-8000-000000000119 failed/ended\n22222222-2222-4000-8000-000000000118 cancelled/ended\n22222222-2222-4000-8000-000000000117 running/stalled',
  ), 'Text Tier 3 must keep intact severity-ordered lines ahead of running');
  assert.match(textTier3, /\.\.\. \(\+\d+ more\)$/);
});
test('stalled and failed summaries include self-contained recent tools and process diagnostics',()=>{
  const stalled=formatRunSummaryText({
    runId:'r-stall', role:'implement_logic', model:'test/m', status:'running', health:'stalled',
    startedAt:Date.now()-300000, lastActivityAt:Date.now()-245000, sessionId:'sess-9',
    resultPath:'/a/r.md', eventsPath:'/a/e.jsonl',
    processTree:{ alive:true, totalCpu:0, childCount:1, activeChildren:[] },
    timeline:[{ toolName:'read', durationMs:12 }, { type:'assistant_message', label:'assistant', detail:'thinking aloud' }, { toolName:'bash', durationMs:450, isError:true }],
  });
  assert.match(stalled, /session=sess-9/);
  assert.match(stalled, /Idle: \d+s since last event/);
  assert.match(stalled, /--no-stall-exit/);
  assert.match(stalled, /ProcessTree: alive=true, totalCpu=0\.0%, children=1/);
  assert.match(stalled, /Recent tools: read \(12ms\) -> bash \(450ms\) \[error\]/);

  const sshStalledRun = {
    runId: 'r-ssh-stall', role: 'accept_mobile', model: 'test/m', status: 'running', health: 'stalled',
    startedAt: Date.now() - 400000, lastActivityAt: Date.now() - 365000,
    resultPath: '/a/r.md', eventsPath: '/a/e.jsonl',
    processTree: {
      alive: true, totalCpu: 0, childCount: 5, activeChildren: [],
      childrenArgs: ['sh -c parent=$1', '/bin/bash -c ssh home-mini', 'caffeinate -dimsu', 'ssh -o BatchMode=yes home-mini bash -s', '(sleep)'],
    },
  };
  assert.match(formatRunSummaryText(sshStalledRun), /ProcessTree: alive=true, totalCpu=0\.0%, children=5, waiting=\[ssh\]/);
  assert.match(formatRunStatusLine(sshStalledRun), /children=5 cpu=0\.0% \[ssh\]/);

  // Failed process sampling must NOT report bogus 0.0% CPU / children=0
  const sampleFailedRun = {
    runId: 'r-ps-fail', role: 'implement_hard', model: 'test/m', status: 'running', health: 'stalled',
    startedAt: Date.now() - 400000, lastActivityAt: Date.now() - 365000,
    resultPath: '/a/r.md', eventsPath: '/a/e.jsonl',
    processTree: { ok: false, sampleFailed: true, alive: true, totalCpu: 0, childCount: 0, activeChildren: [], childrenArgs: [], externalBuildDaemons: [] },
  };
  const sampleFailedSummary = formatRunSummaryText(sampleFailedRun);
  assert.match(sampleFailedSummary, /ProcessTree: alive=true, process sampling unavailable/);
  assert(!sampleFailedSummary.includes('totalCpu=0.0%'), 'Failed sample summary must not fabricate totalCpu=0.0%');
  const sampleFailedLine = formatRunStatusLine(sampleFailedRun);
  assert.match(sampleFailedLine, /process-sampling=unavailable/);
  assert(!sampleFailedLine.includes('children=0 cpu=0.0%'), 'Failed sample status line must not fabricate children=0 cpu=0.0%');

  // Provider/quota error matcher covers Subscription Sharing usage limit, discontinued models, and internal errors without matching normal exit errors
  assert.equal(detectProviderModelError('The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.'), true);
  assert.equal(detectProviderModelError('This model is no longer available for your account. Please switch to a different model.'), true);
  assert.equal(detectProviderModelError('an internal error occurred (error ID: 5615b8e0714b4c89aef8d3ac0c467ef6)'), true);
  assert.equal(detectProviderModelError('Pi exited: 1'), false);
  assert.equal(detectProviderModelError('SyntaxError: Unexpected token'), false);
  assert.equal(detectProviderModelError('Disk quota exceeded'), false);
  assert.equal(detectProviderModelError('Failed to update quota configuration'), false);
  assert.equal(detectProviderModelError('Worker reached its execution limit'), false);
  assert.equal(detectProviderModelError('Extension initialization failed: Internal Server Error'), false);
  // Pure local network/TLS disconnects (including auth-endpoint fetch failures & stack line numbers) must NOT trigger cross-model fallback
  assert.equal(detectProviderModelError('Connection error.: Client network socket disconnected before secure TLS connection was established (ECONNRESET)'), false);
  assert.equal(detectProviderModelError('ETIMEDOUT connecting to api.openai.com'), false);
  assert.equal(detectProviderModelError('xAI token refresh failed: fetch failed'), false);
  assert.equal(detectProviderModelError('Authentication request failed: fetch failed'), false);
  assert.equal(detectProviderModelError('Connection error: ECONNRESET\n    at client.js:429:12'), false);
  assert.equal(detectProviderModelError('Authentication failed: invalid API key'), true);
  assert.equal(detectProviderModelError('401 Unauthorized'), true);
  // Real Pi `<status>: <body>` error format must match status codes while stack coordinates stay rejected
  assert.equal(detectProviderModelError('429: {"message":"Too many requests"}'), true);
  assert.equal(detectProviderModelError('403: {"message":"Forbidden"}'), true);
  assert.equal(detectProviderModelError('503: {"message":"Temporarily down"}'), true);
  assert.equal(detectTransientNetworkError('503: {"message":"Temporarily down"}'), true);
  assert.equal(detectTransientNetworkError('502: upstream connect failure'), true);
  assert.equal(detectTransientNetworkError('429: {"message":"Too many requests"}'), false);
  assert.equal(detectTransientNetworkError('Connection error.: Client network socket disconnected before secure TLS connection was established (ECONNRESET)'), true);
  assert.equal(detectTransientNetworkError('ETIMEDOUT connecting to upstream'), true);
  assert.equal(detectTransientNetworkError('UND_ERR_CONNECT_TIMEOUT'), true);
  assert.equal(detectTransientNetworkError('Connection timed out'), true);
  assert.equal(detectTransientNetworkError('NetworkError when attempting to fetch resource'), true);
  assert.equal(detectTransientNetworkError('socket hang up'), true);
  assert.equal(detectTransientNetworkError('xAI token refresh failed: fetch failed'), true);
  assert.equal(detectTransientNetworkError('Authentication request failed: fetch failed'), true);
  assert.equal(detectTransientNetworkError('503 Service Unavailable'), true);
  assert.equal(detectTransientNetworkError('an internal error occurred (error ID: abc)'), true);
  assert.equal(detectTransientNetworkError('TLS handshake failed: certificate has expired'), false);
  assert.equal(detectTransientNetworkError('SyntaxError at worker.js:502:10'), false);
  assert.equal(detectTransientNetworkError('The ChatGPT user has reached their Subscription Sharing usage limit.'), false);
  assert.equal(detectTransientNetworkError('429 rate limit exceeded'), false);
  assert.equal(detectTransientNetworkError('Model not found'), false);
  assert.equal(detectTransientNetworkError('Pi exited: 1'), false);
  assert.equal(detectTransientNetworkError('Disk quota exceeded'), false);

  // Retry-loop diagnostics surface clearly in both summary and status line
  const retryRun = {
    runId: 'r-retry', role: 'review_deep', model: 'provider/m', status: 'running', health: 'stalled',
    startedAt: Date.now() - 120000, lastActivityAt: Date.now() - 115000,
    retrying: true, consecutiveRetries: 3, retryAttempt: 3, retryMaxAttempts: 5,
    retrySinceAt: Date.now() - 90000, lastRetryError: 'an internal error occurred (error ID: abc)',
    resultPath: '/a/r.md', eventsPath: '/a/e.jsonl',
  };
  assert.match(formatRunStatusLine(retryRun), /retrying=3\/5: an internal error occurred/);
  assert.match(formatRunSummaryText(retryRun), /Retrying: attempt 3\/5 \(\d+s\) — an internal error occurred/);
  assert.match(formatRunSummaryText(retryRun), /Idle: \d+s since last progress/);
  assert.match(formatRunSummaryText({ ...retryRun, status: 'failed', health: 'ended', retrying: false }), /Retries exhausted: attempt 3\/5/);
  const coolingRetryRun = {
    ...retryRun, status: 'running', health: 'healthy', retrying: true, consecutiveRetries: 0,
    retryAttempt: 1, retryMaxAttempts: 2, transientRetryCount: 1, lastRetryError: 'Connection error: ECONNRESET',
  };
  assert.match(formatRunSummaryText(coolingRetryRun), /Retrying: attempt 1\/2 \(\d+s\) — Connection error: ECONNRESET/);
  const deadDuringCooldown = { ...coolingRetryRun, status: 'failed', health: 'ended', retrying: false, retrySinceAt: 0, error: 'Previous bridge process exited' };
  assert.doesNotMatch(formatRunSummaryText(deadDuringCooldown), /Retries exhausted/);
  const recoveredRetryRun = { ...retryRun, status: 'completed', health: 'ended', retrying: false, consecutiveRetries: 0, transientRetryCount: 1 };
  assert.match(formatRunStatusLine(recoveredRetryRun), /retries=1/);
  assert.match(formatRunSummaryText(recoveredRetryRun), /Retries: 1 \(same-model transient retry\)/);

  const failed=formatRunSummaryText({
    runId:'r-fail', role:'implement_logic', status:'failed', health:'ended',
    startedAt:Date.now()-1000, resultPath:'/a/r.md', eventsPath:'/a/e.jsonl',
    error:'Pi exited: 1', stderrTail:'ECONNRESET upstream timeout',
    timeline:[{ toolName:'edit', durationMs:8 }],
  });
  assert.match(failed, /Recent tools: edit \(8ms\)/);
  assert.match(failed, /Stderr tail: ECONNRESET upstream timeout/);

  const settling=formatRunSummaryText({
    runId:'r-settle', role:'review_routine', status:'running', health:'healthy', settled:true,
    startedAt:Date.now()-120000, resultPath:'/a/r.md', eventsPath:'/a/e.jsonl',
    summary:'## 第二轮增量复审结论：Approve\nAll good.',
  });
  assert.match(settling, /Settling: run finished; waiting for Pi process cleanup/);
  assert.match(settling, /Approve/);
  const prunedSummary = formatRunSummaryText({
    runId:'r-pruned', role:'review_routine', status:'completed', health:'ended',
    startedAt:Date.now()-5000, durationMs:5000, resultPath:'/a/r.md', eventsPath:null, eventsPruned:true, excerpt:'OK',
  });
  assert(!prunedSummary.includes('Events:'), 'Pruned eventsPath must not render Events: null');
});
test('extractHighlights filters extension literals, URLs, empty/missing files, and strips benign session warnings', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-fmt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const realShot = join(dir, 'real_shot.png');
  const multiExtShot = join(dir, 'capture.png.webp');
  const emptyShot = join(dir, 'empty.png');
  writeFileSync(realShot, 'png-bytes');
  writeFileSync(multiExtShot, 'webp-bytes');
  writeFileSync(emptyShot, '');
  const report = [
    '**结论：NEEDS_FIX。**',
    'Writes `.subject.webp` and `.subject.png` suffixes, ignores https://example.com/a.png.',
    `Missing: \`${join(dir, 'missing.png')}\`, Empty: \`${emptyShot}\`, Real: \`${realShot}\`, MultiExt: ${multiExtShot}.`,
  ].join('\n');
  const unverified = extractHighlights(report);
  assert.match(unverified.verdict, /结论：NEEDS_FIX/);
  assert.match(extractHighlights('## 第二轮增量复审结论：Approve\nOK').verdict, /第二轮增量复审结论：Approve/);
  assert.match(extractHighlights('上一轮结论：APPROVE\n\n本轮发现新回归。\n\n## 最终结论：REVISE').verdict, /最终结论：REVISE/);
  assert.equal(extractHighlights('上一轮结论：APPROVE\n本轮仍在检查中。').verdict, '');
  assert.match(extractHighlights('Previous verdict: APPROVE\nVerdict: REVISE').verdict, /^Verdict: REVISE$/);
  assert(!unverified.screenshotPaths.includes('.subject.webp'));
  assert(!unverified.screenshotPaths.includes('.subject.png'));
  assert(!unverified.screenshotPaths.some(p => p.startsWith('https://')));
  assert(unverified.screenshotPaths.includes(multiExtShot));

  const verified = extractHighlights(report, { cwd: dir, verifyExists: true });
  assert.deepEqual(verified.screenshotPaths, [realShot, multiExtShot]);

  // Linear-time guard against huge spaceless payloads (e.g. base64 blobs)
  const t0 = Date.now();
  assert.deepEqual(extractHighlights('A'.repeat(120000)).screenshotPaths, []);
  assert.ok(Date.now() - t0 < 200, 'Expected linear-time image extraction');

  const warn = "Warning: No project session found with id 'abc-123'; creating a new session with that id.\n";
  assert.equal(stripBenignStderr(warn, { isResumed: false }), '');
  assert.equal(stripBenignStderr(warn + 'Real error\n', { isResumed: false }), 'Real error');
  assert.match(stripBenignStderr(warn, { isResumed: true }), /No project session found/);
});
