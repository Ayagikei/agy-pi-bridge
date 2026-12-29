#!/usr/bin/env node
import { callSidecarBridge, getSharedStateDir, readLiveBridgeInfo } from '../lib/bridge.mjs';
import { PiRunManager, active, startAndWait, startBatchAsync } from '../lib/run-manager.mjs';
import { listAvailableModels, formatModelListText } from '../lib/profiles.mjs';
import { formatRunStatusLine, formatRunSummaryText, truncateText } from '../lib/format.mjs';

// Always use the shared plugin_state directory (same as Sidecar & CLI) unless explicitly overridden with --state-dir.
const dir=getSharedStateDir(process.env,process.argv.find(a=>a.startsWith('--state-dir='))?.slice(12));
let manager; const local=()=>manager ??= new PiRunManager({stateDir:dir,detachedRuns:true});
const requests=new Map();
const str={type:'string'}, num={type:'number'}, bool={type:'boolean'}, strings={type:'array',items:str};
const task={role:str,cwd:str,prompt:str,resumeRunId:str,mode:{enum:['auto','sync','async']},syncWaitSec:num,model:str,thinking:str,allowMcp:bool,allowedMcpServers:strings,deviceSerial:str,sessionId:str,extraSystemPrompt:str,whitelist:strings,label:str,idleTimeoutSec:num,softTimeoutSec:num,hardTimeoutSec:num};
function tool(name,description,properties,required=[]){return {name,description,inputSchema:{type:'object',properties,required}};}
const tools=[
  tool('pi_run','Start Pi or resume a retained session via resumeRunId. For 持续模式 use thinking="persistent", model="openai/gpt-6.3-astra", mode="async". Run waitCommand in background; on 124 inspect pi_status and reattach to the same run until terminal. Opt in again on resume.',task,['prompt']),
  tool('pi_batch_run','Start independent tasks and return one wait command.',{tasks:{type:'array',items:{type:'object',properties:task,required:['prompt']}},cwd:str},['tasks']),
  tool('pi_status','Inspect runs by ID or list active and recent runs.',{runId:str,runIds:strings}),
  tool('pi_result','Read the verdict, excerpts, errors or tool timeline; full output remains on disk.',{runId:str,section:{enum:['summary','full_excerpt','errors','timeline']},maxChars:num},['runId']),
  tool('pi_cancel','Cancel the run and its child processes.',{runId:str,reason:str},['runId']),
  tool('pi_roles','Inspect role defaults, save overrides, reset them or list/filter local Pi models.',{operation:{enum:['list','get','upsert','delete','reset','models']},id:str,roleId:str,profile:{type:'object'},provider:str,query:str,force:{type:'boolean'},includeCustom:{type:'boolean'}}),
];
function result(text,structuredContent={},isError=false){
  const value={content:[{type:'text',text}],structuredContent,isError};
  const size=()=>Buffer.byteLength(JSON.stringify(value));
  if(size()>8300 && Buffer.byteLength(JSON.stringify(structuredContent))>4000) delete value.structuredContent;
  while(size()>8300 && value.content[0].text.length>1) value.content[0].text=truncateText(value.content[0].text,Math.max(1,Math.floor(value.content[0].text.length*.8)));
  return value;
}
function compact(r){return {runId:r.runId,role:r.role,model:r.model,thinking:r.thinking,fallbackUsed:r.fallbackUsed,status:r.status,health:r.health,settled:Boolean(r.settled),elapsedMs:r.durationMs ?? (r.startedAt && (r.status==='running'||r.status==='queued') ? Math.max(0,Date.now()-r.startedAt) : (r.elapsedMs ?? 0)),turnCount:r.turnCount || 0,toolCount:r.toolCount || 0,lastTool:r.lastTool || null,lastProgress:r.lastProgress || null,softTimeoutExceeded:Boolean(r.softTimeoutExceeded),label:r.label || null,sessionId:r.sessionId || null,resumedFrom:r.resumedFrom || null,resultPath:r.resultPath,eventsPath:r.eventsPath || null,eventsPruned:Boolean(r.eventsPruned)};}
function parseJsonField(obj, key, expected) {
  const val = obj?.[key];
  if (typeof val !== 'string') return;
  const trimmed = val.trim();
  if (!trimmed) return;
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { throw Error(`Invalid JSON string for ${key}`); }
  if (expected === 'array' ? !Array.isArray(parsed) : (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw Error(`Expected ${expected} for ${key}`);
  }
  obj[key] = parsed;
}
function parseBoolField(obj, key) {
  const val = obj?.[key];
  if (typeof val !== 'string') return;
  const lower = val.trim().toLowerCase();
  if (lower === 'true') obj[key] = true;
  else if (lower === 'false') obj[key] = false;
}
function normalizeArgs(name, raw) {
  const a = raw && typeof raw === 'object' ? { ...raw } : {};
  if (name === 'pi_run') {
    parseJsonField(a, 'whitelist', 'array');
    parseJsonField(a, 'allowedMcpServers', 'array');
    parseBoolField(a, 'allowMcp');
  } else if (name === 'pi_batch_run') {
    parseJsonField(a, 'tasks', 'array');
    if (Array.isArray(a.tasks)) {
      a.tasks = a.tasks.map(t => {
        if (!t || typeof t !== 'object') return t;
        const copy = { ...t };
        parseJsonField(copy, 'whitelist', 'array');
        parseJsonField(copy, 'allowedMcpServers', 'array');
        parseBoolField(copy, 'allowMcp');
        return copy;
      });
    }
  } else if (name === 'pi_status') parseJsonField(a, 'runIds', 'array');
  else if (name === 'pi_roles') {
    parseJsonField(a, 'profile', 'object');
    if (a.profile && typeof a.profile === 'object') {
      parseJsonField(a.profile, 'allowedMcpServers', 'array');
      parseBoolField(a.profile, 'allowMcp');
    }
  }
  return a;
}
async function call(name,rawArgs,signal){
  const a=normalizeArgs(name,rawArgs);
  const info=await readLiveBridgeInfo(process.env,dir);
  const remote=(path,body)=>callSidecarBridge('/api/'+path,body,{info});
  const state=()=>remote('state');
  const get=async id=>{const r=info?(await remote('runs/'+encodeURIComponent(id))).run:local().getRun(id);if(!r)throw Error(local().unknownRunMessage(id));return r;};
  if(name==='pi_run' || name==='pi_cancel'){
    const data=name==='pi_run'?(info?await remote('runs/start',a):await startAndWait(local(),a,signal)):(info?await remote('runs/cancel',a):{run:await local().cancelRun(a.runId,a.reason)});
    return result(formatRunSummaryText(data.run,{waitCmd:data.waitCommand}),{...compact(data.run),waitCommand:data.waitCommand});
  }
  if(name==='pi_batch_run'){
    if(!Array.isArray(a.tasks) || a.tasks.length===0 || a.tasks.some(t=>!t || typeof t!=='object' || Array.isArray(t))){
      const bad=Array.isArray(a.tasks)?a.tasks.map((t,i)=>!t||typeof t!=='object'||Array.isArray(t)?`tasks[${i}]=${JSON.stringify(t)}`:null).filter(Boolean).slice(0,5).join(', '):`tasks=${JSON.stringify(a.tasks)}`;
      return result(`Invalid 'tasks' in pi_batch_run (${bad}): possible lazy call_mcp_tool nested-array serialization corruption. Pass 'tasks' as a JSON string (JSON.stringify([...])) or invoke parallel pi_run calls instead.`,{},true);
    }
    const b=info?await remote('runs/batch',a):await startBatchAsync(local(),a);return result(b.waitCommand,{runIds:b.runIds,waitCommand:b.waitCommand});
  }
  if(name==='pi_status'){
    const ids=a.runIds || (a.runId?[a.runId]:[]), runs=ids.length?await Promise.all(ids.map(get)):info?(await state()).runs:local().listRuns({limit:Infinity}).filter((r,i)=>i<30 || active(r));
    return result(runs.map(formatRunStatusLine).join('\n') || 'No runs.',{runs:runs.map(compact)});
  }
  if(name==='pi_result'){
    const r=info?(await remote('runs/'+encodeURIComponent(a.runId))).detail:local().getRunDetail(a.runId);if(!r)throw Error(local().unknownRunMessage(a.runId));
    const maxChars=Math.min(7500,a.maxChars ?? 6000), section=a.section || 'summary';
    const toolEvents=(r.timeline || []).filter(t=>t.type!=='assistant_message');
    const timeline=toolEvents.slice(-15).map(t=>`${t.toolName || t.type}${t.durationMs!=null?` (${t.durationMs}ms)`:''}${t.isError?' [error]':''}`).join('\n');
    let body;
    if(section==='timeline') body=timeline || 'No timeline events.';
    else if(section==='errors') body=[r.error && `Error: ${r.error}`, r.stderrTail && `Stderr:\n${r.stderrTail}`, `Result: ${r.resultPath}`].filter(Boolean).join('\n\n') || 'No errors recorded.';
    else if(section==='full_excerpt') body=[`Result: ${r.resultPath}`, r.resultText || r.excerpt || '(empty)'].join('\n\n');
    else body=[formatRunSummaryText(r,{maxChars}), timeline && 'Timeline:\n'+toolEvents.slice(-8).map(t=>`${t.toolName || t.type}${t.isError?' (error)':''}`).join(', ')].filter(Boolean).join('\n');
    return result(truncateText(body,maxChars),compact(r));
  }
  if(name!=='pi_roles')throw Error(`Unknown tool: ${name}`);
  const reg=info?null:local().roleRegistry, roleId=a.id ?? a.roleId;
  const list=async()=>info?(await state()).roles:reg.list();
  switch(a.operation || 'list'){
    case 'list':{const roles=(await list()).map(({id,description,model,thinking})=>({id,description,model,thinking}));return result(roles.map(r=>`${r.id}: ${r.description}${r.model?` [${r.model}${r.thinking?`:${r.thinking}`:''}]`:''}`).join('\n'),{roles});}
    case 'get':{const role=info?(await list()).find(r=>r.id===roleId):reg.get(roleId);if(!role)throw Error('Unknown role');return result(JSON.stringify(role),{role});}
    case 'models':{
      const qs=new URLSearchParams();
      if(a.force) qs.set('force','true');
      if(a.provider) qs.set('provider',a.provider);
      if(a.query) qs.set('query',a.query);
      const q=qs.toString();
      const data=info?await remote('models'+(q?'?'+q:'')):await listAvailableModels({force:a.force,provider:a.provider,query:a.query});
      const text=formatModelListText(data,{provider:a.provider,query:a.query});
      const compactData=(a.provider || a.query || data.models.length<=40)?data:{totalCount:data.totalCount,filteredCount:data.filteredCount,providers:data.providers,cachedAt:data.cachedAt,error:data.error};
      return result(text,compactData);
    }
    case 'upsert':{const role=info?(await remote('roles/upsert',a)).role:reg.upsert(a.profile);return result(JSON.stringify(role),{role});}
    case 'delete':if(info)await remote('roles/delete',{id:roleId});else reg.delete(roleId);return result(`Deleted ${roleId}`,{deleted:roleId});
    case 'reset':if(info)await remote('roles/reset',{id:roleId,includeCustom:a.includeCustom});else reg.reset(roleId,a);return result('Roles reset.');
    default:throw Error('Unknown role operation');
  }
}
function send(obj,framed) {
  const json=JSON.stringify({jsonrpc:'2.0',...obj});
  process.stdout.write(framed?`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`:json+'\n');
}
async function dispatch(text,framed) {
  let msg;
  try {msg=JSON.parse(text);} catch {return send({id:null,error:{code:-32700,message:'Parse error'}},framed);}
  if(msg?.jsonrpc!=='2.0' || typeof msg.method!=='string') return send({id:msg?.id ?? null,error:{code:-32600,message:'Invalid Request'}},framed);
  const {id,method,params={}}=msg;
  if(id===undefined) {
    if(method==='notifications/cancelled') requests.get(params.requestId)?.abort();
    return;
  }
  const controller=new AbortController(); requests.set(id,controller);
  try {
    let value;
    switch(method) {
      case 'initialize': value={protocolVersion:['2024-11-05','2025-03-26'].includes(params.protocolVersion)?params.protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'agy-pi-bridge',version:'0.2.14'}}; break;
      case 'ping': value={}; break;
      case 'tools/list': value={tools}; break;
      case 'tools/call':
        try {value=await call(params.name,params.arguments ?? {},controller.signal);} catch(e) {value=result(e.message,{},true);}
        break;
      default: return send({id,error:{code:-32601,message:'Method not found'}},framed);
    }
    send({id,result:value},framed);
  } finally { requests.delete(id); }
}
let buffer=Buffer.alloc(0);
process.stdin.on('data',chunk=>{
  buffer=Buffer.concat([buffer,chunk]);
  for(;;) {
    const nl=buffer.indexOf(10); if(nl<0) return;
    let data, framed=false;
    const first=buffer.subarray(0,nl).toString().trim();
    const length=/^Content-Length:\s*(\d+)$/i.exec(first);
    if(length) {
      const end=/\r?\n\r?\n/.exec(buffer.toString('latin1')); if(!end) return;
      const start=end.index+end[0].length, next=start+Number(length[1]);
      if(buffer.length<next) return;
      data=buffer.subarray(start,next); buffer=buffer.subarray(next); framed=true;
    } else {data=buffer.subarray(0,nl); buffer=buffer.subarray(nl+1); if(!first) continue;}
    dispatch(data.toString(),framed).catch(e=>console.error(e.message));
  }
});
async function shutdown() {
  for(const c of requests.values()) c.abort();
  // Detached run owners keep executing safely across idle MCP stdio teardown.
  if (manager && !manager.detachedRuns) await manager.shutdown();
  process.stdin.destroy();
}
for(const sig of ['SIGTERM','SIGINT']) process.once(sig,shutdown);
process.stdin.once('end',shutdown);
