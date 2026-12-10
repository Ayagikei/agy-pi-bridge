#!/usr/bin/env node
import { readFileSync, watch } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { callSidecarBridge, getSharedStateDir, readLiveBridgeInfo } from '../lib/bridge.mjs';
import { PiRunManager, active, spawnDetachedRun, startAndWait, waitCommand } from '../lib/run-manager.mjs';
import { listAvailableModels, formatModelListText } from '../lib/profiles.mjs';
import { byteCap, formatRunSummaryText } from '../lib/format.mjs';

// A short-lived CLI must not strand a running Pi with nobody draining its pipes.
async function background(params,stateDir){
  const started=await spawnDetachedRun(params,{stateDir});
  if(params.mode!=='async'){
    const m=new PiRunManager({stateDir});
    const wait=params.syncWaitSec ?? m.roleRegistry.get(started.run.role)?.syncWaitSec ?? 90;
    started.run=await m.waitForRun(started.run.runId,Math.min(140,Math.max(0,wait))*1000);
  }
  return started;
}
function report(runs,json,waitCmd){
  if(!json)return byteCap(runs.map(r=>formatRunSummaryText(r,{waitCmd})).join('\n\n'),5999);
  let out=JSON.stringify({runs:runs.map(r=>({runId:r.runId,role:r.role,status:r.status,health:r.health,exitCode:r.exitCode,error:r.error,verdict:r.verdict,resultPath:r.resultPath,eventsPath:r.eventsPath})),waitCommand:waitCmd});
  if(Buffer.byteLength(out)>5999)out=JSON.stringify({count:runs.length,summary:byteCap(runs.map(r=>`${r.runId} ${r.status}/${r.health}`).join('; '),4800)});
  return out;
}
async function wait(ids,options,dir,info,get){
  if(!ids.length || !['all','any'].includes(options.mode || 'all')) throw Error('wait expects run IDs and mode all or any');
  const timeout=options.timeout===undefined?Infinity:Number(options.timeout);
  if(Number.isNaN(timeout) || timeout<0)throw Error('Invalid timeout');
  const deadline=Date.now()+timeout*1000, abort=new AbortController(), watchers=[];
  let wake, dirty=false;
  const notify=()=>{dirty=true;wake?.();};
  async function stream(){
    try {
      const res=await fetch(`http://127.0.0.1:${info.port}/api/events`,{headers:{'X-Sidecar-Token':info.token},signal:abort.signal});
      if(res.ok)for await(const chunk of res.body)notify();
    }catch{/* Poll even if the sidecar disconnects. */}
  }
  if(info)void stream();
  else for(const id of ids){if(!/^[\w-]+$/.test(id))throw Error('Invalid runId');try{watchers.push(watch(join(dir,'runs',id),notify));}catch{/* Poll if the filesystem cannot watch. */}}
  try {
    for(;;){
      dirty=false;const runs=await Promise.all(ids.map(get));
      const failed=runs.some(r=>r.status==='failed' || r.status==='completed' && r.exitCode!==0), cancelled=runs.some(r=>r.status==='cancelled');
      const stalled=!options['no-stall-exit'] && runs.some(r=>active(r) && r.health==='stalled');
      const done=options.mode==='any'?runs.some(r=>!active(r)):runs.every(r=>!active(r));
      if(failed || cancelled || stalled || done || Date.now()>=deadline){console.log(report(runs,options.json));return failed?1:cancelled?130:stalled || !done?124:0;}
      if(!dirty)await new Promise(ok=>{const timer=setTimeout(()=>wake(),Math.min(2000,deadline-Date.now()));wake=()=>{clearTimeout(timer);wake=null;ok();};});
    }
  }finally{abort.abort();for(const w of watchers)w.close();}
}
async function main(){
  const strings=['state-dir','mode','timeout','role','cwd','prompt','prompt-file','session-id','resume-run','device','model','thinking','reason','sync-wait-sec','provider','query','allowed-mcp-servers'];
  const {values:o,positionals:[cmd,...ids]}=parseArgs({allowPositionals:true,options:{...Object.fromEntries(strings.map(k=>[k,{type:'string'}])),json:{type:'boolean'},'stall-exit':{type:'boolean'},'no-stall-exit':{type:'boolean'},'allow-mcp':{type:'boolean'},'no-allow-mcp':{type:'boolean'}}});
  const dir=getSharedStateDir(process.env,o['state-dir']),info=await readLiveBridgeInfo(process.env,dir);
  let manager;const local=()=>manager ??= new PiRunManager({stateDir:dir});
  const remote=(p,b)=>callSidecarBridge('/api/'+p,b,{info});
  const get=async id=>{let r;if(info){try{r=(await remote('runs/'+encodeURIComponent(id))).run;}catch(e){if(e.status)throw e;}}r??=local().getRun(id);if(!r)throw Error(`Unknown run: ${id}`);return r;};
  if(cmd==='wait')return wait(ids,o,dir,info,get);
  if(cmd==='run'){
    const allowedMcpServers=o['allowed-mcp-servers']!==undefined?o['allowed-mcp-servers'].split(',').map(s=>s.trim()).filter(Boolean):undefined;
    const allowMcp=o['no-allow-mcp']?false:(o['allow-mcp']?true:undefined);
    const p={role:o.role,cwd:o.cwd || (o['resume-run']?undefined:process.cwd()),prompt:o['prompt-file']?readFileSync(o['prompt-file'],'utf8'):o.prompt,mode:o.mode,sessionId:o['session-id'],resumeRunId:o['resume-run'],deviceSerial:o.device,model:o.model,thinking:o.thinking,allowMcp,allowedMcpServers,syncWaitSec:o['sync-wait-sec']===undefined?undefined:Number(o['sync-wait-sec'])};
    const data=info?await remote('runs/start',p):await background(p,dir);
    console.log(o.json?JSON.stringify(data):formatRunSummaryText(data.run,{waitCmd:data.waitCommand}));return data.run.status==='failed'?1:0;
  }
  if(cmd==='status'){const runs=ids.length?await Promise.all(ids.map(get)):info?(await remote('state')).runs:local().listRuns({limit:Infinity}).filter((r,i)=>i<30 || active(r));console.log(o.json?JSON.stringify({runs}):report(runs,false));return 0;}
  if(cmd==='cancel'){const r=info?(await remote('runs/cancel',{runId:ids[0],reason:o.reason})).run:await local().cancelRun(ids[0],o.reason);console.log(report([r],o.json));return 0;}
  if(cmd==='roles'){
    const op=ids[0] || 'list';if(!['models','list'].includes(op))throw Error('Expected roles list or roles models');
    if(op==='models'){
      const q=o.query || ids[1] || '', prov=o.provider || '';
      const qs=new URLSearchParams(); if(prov)qs.set('provider',prov); if(q)qs.set('query',q);
      const data=info?await remote('models'+(qs.toString()?'?'+qs.toString():'')):await listAvailableModels({provider:prov,query:q});
      console.log(o.json?JSON.stringify(data):formatModelListText(data,{provider:prov,query:q}));return 0;
    }
    const data={roles:info?(await remote('state')).roles:local().roleRegistry.list()};
    console.log(o.json?JSON.stringify(data):data.roles.map(r=>`${r.id}: ${r.description}${r.model?` [${r.model}${r.thinking?`:${r.thinking}`:''}]`:''}`).join('\n'));return 0;
  }
  throw Error('Usage: agy-pi <wait|run|status|cancel|roles> [options]');
}
if(process.argv[2]==='--own-run' && process.send){
  process.once('message',async({params,stateDir,piBin})=>{
    try{
      const m=new PiRunManager({stateDir,piBin});
      const {run,completion}=m.startRun(params);
      process.send({data:{run,waitCommand:waitCommand([run.runId],stateDir)}});
      await completion;
      process.exit(0);
    }catch(e){
      process.send({error:e.message,status:e.status});
      process.exit(1);
    }
  });
}else try{process.exitCode=await main();}catch(e){console.error(e.message);process.exitCode=1;}
