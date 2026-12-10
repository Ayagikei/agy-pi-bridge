import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlLineSplitter, PiEventTracker } from '../lib/jsonl-stream.mjs';
import { extractHighlights, formatRunSummaryText, stripBenignStderr } from '../lib/format.mjs';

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
});
test('summaries preserve evidence paths within UTF-8 byte budget and deduplicate identical error text',()=>{
  const h=extractHighlights('Verdict: pass\nP1: example\n`/tmp/my screen.png`');assert.equal(h.findingCount,1);assert.deepEqual(h.screenshotPaths,['/tmp/my screen.png']);
  const text=formatRunSummaryText({...h,resultPath:'/a/result.md',eventsPath:'/a/events.jsonl',excerpt:'🧪'.repeat(6000)});assert(Buffer.byteLength(text)<=8000);assert.match(text,/\/a\/result.md/);assert(!text.includes('\ufffd'));
  const dup=formatRunSummaryText({runId:'r1',role:'review_routine',status:'failed',health:'ended',startedAt:Date.now(),resultPath:'/a/r.md',eventsPath:'/a/e.jsonl',error:'boom',excerpt:'boom'});
  assert.equal(dup.split('boom').length-1,1);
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
  assert.match(stalled, /ProcessTree: alive=true, totalCpu=0\.0%, children=1/);
  assert.match(stalled, /Recent tools: read \(12ms\) -> bash \(450ms\) \[error\]/);

  const failed=formatRunSummaryText({
    runId:'r-fail', role:'implement_logic', status:'failed', health:'ended',
    startedAt:Date.now()-1000, resultPath:'/a/r.md', eventsPath:'/a/e.jsonl',
    error:'Pi exited: 1', stderrTail:'ECONNRESET upstream timeout',
    timeline:[{ toolName:'edit', durationMs:8 }],
  });
  assert.match(failed, /Recent tools: edit \(8ms\)/);
  assert.match(failed, /Stderr tail: ECONNRESET upstream timeout/);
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
