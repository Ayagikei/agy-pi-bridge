import test from 'node:test';
import assert from 'node:assert/strict';
import { JsonlLineSplitter, PiEventTracker } from '../lib/jsonl-stream.mjs';
import { extractHighlights, formatRunSummaryText } from '../lib/format.mjs';

test('JSONL splits only LF, even across single-byte UTF-8 chunks',()=>{
  const values=[], parser=new JsonlLineSplitter(l=>values.push(JSON.parse(l)));
  for(const b of Buffer.from('"😀\u2028中\u2029"\r\n42')) parser.write(Buffer.from([b])); parser.end();assert.deepEqual(values,['😀\u2028中\u2029',42]);
});
test('tracker reconciles blocks with final message, tracks tools and bounds timeline',()=>{
  const t=new PiEventTracker(); const update=(type,contentIndex,value)=>t.consume({type:'message_update',assistantMessageEvent:{type,contentIndex,...value}});
  update('text_delta',1,{delta:'B'});update('text_delta',0,{delta:'a'});update('text_end',0,{content:'A'});assert.equal(t.partialText,'A\nB');
  for(let i=0;i<100;i++)t.consume({type:'compaction_start'});
  t.consume({type:'tool_execution_start',toolCallId:'x',toolName:'read',args:{path:'x'}});t.consume({type:'tool_execution_end',toolCallId:'x',durationMs:35,isError:true});
  assert.equal(t.timeline.length,80);assert.equal(t.timeline.at(-1).durationMs,35);assert(t.timeline.at(-1).isError);
  t.consume({type:'message_end',message:{role:'assistant',content:[{type:'thinking',thinking:'private'},{type:'text',text:'final'}],usage:{output:7}}});
  t.consume({type:'agent_settled',aborted:false});assert.equal(t.finalText,'final');assert.deepEqual(t.usage,{output:7});assert(t.settled);
});
test('summaries preserve evidence paths within UTF-8 byte budget and deduplicate identical error text',()=>{
  const h=extractHighlights('Verdict: pass\nP1: example\n`/tmp/my screen.png`');assert.equal(h.findingCount,1);assert.deepEqual(h.screenshotPaths,['/tmp/my screen.png']);
  const text=formatRunSummaryText({...h,resultPath:'/a/result.md',eventsPath:'/a/events.jsonl',excerpt:'🧪'.repeat(6000)});assert(Buffer.byteLength(text)<=8000);assert.match(text,/\/a\/result.md/);assert(!text.includes('\ufffd'));
  const dup=formatRunSummaryText({runId:'r1',role:'review_routine',status:'failed',health:'ended',startedAt:Date.now(),resultPath:'/a/r.md',eventsPath:'/a/e.jsonl',error:'boom',excerpt:'boom'});
  assert.equal(dup.split('boom').length-1,1);
});
