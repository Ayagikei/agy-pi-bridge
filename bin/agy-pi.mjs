#!/usr/bin/env node
import { existsSync, readFileSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { callSidecarBridge, getSharedStateDir, readLiveBridgeInfo } from '../lib/bridge.mjs';
import { PiRunManager, active, spawnDetachedRun, startAndWait, waitForRunsCommand } from '../lib/run-manager.mjs';
import { listAvailableModels, formatModelListText } from '../lib/profiles.mjs';
import { formatMultiRunJson, formatMultiRunReport, formatRunSummaryText } from '../lib/format.mjs';

// A short-lived CLI must not strand a running Pi with nobody draining its pipes.
async function background(params,stateDir){
  return startAndWait(new PiRunManager({stateDir,detachedRuns:true}),params);
}
function report(runs,json,waitCmd){
  return json ? formatMultiRunJson(runs,{maxBytes:5999,waitCmd}) : formatMultiRunReport(runs,{maxBytes:5999,waitCmd});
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
      const failed=runs.some(r=>r.status==='failed' || (r.status==='completed' && r.exitCode!=null && r.exitCode!==0));
      const cancelled=runs.some(r=>r.status==='cancelled');
      const stalled=!options['no-stall-exit'] && runs.some(r=>active(r) && r.health==='stalled');
      const done=options.mode==='any'?runs.some(r=>!active(r)):runs.every(r=>!active(r));
      const failFast=Boolean(options['fail-fast']) && (failed || cancelled);
      if(done || failFast || stalled || Date.now()>=deadline){
        console.log(report(runs,options.json));
        if(!done && !failFast) return 124;
        return failed?1:cancelled?130:stalled?124:0;
      }
      if(!dirty)await new Promise(ok=>{const timer=setTimeout(()=>wake(),Math.min(2000,deadline-Date.now()));wake=()=>{clearTimeout(timer);wake=null;ok();};});
    }
  }finally{abort.abort();for(const w of watchers)w.close();}
}
async function main(){
  const strings=['state-dir','mode','timeout','role','cwd','prompt','prompt-file','session-id','resume-run','device','model','thinking','reason','sync-wait-sec','provider','query','allowed-mcp-servers'];
  const {values:o,positionals:[cmd,...ids]}=parseArgs({allowPositionals:true,options:{...Object.fromEntries(strings.map(k=>[k,{type:'string'}])),json:{type:'boolean'},'stall-exit':{type:'boolean'},'no-stall-exit':{type:'boolean'},'fail-fast':{type:'boolean'},'allow-mcp':{type:'boolean'},'no-allow-mcp':{type:'boolean'}}});
  const dir=getSharedStateDir(process.env,o['state-dir']),info=await readLiveBridgeInfo(process.env,dir);
  let manager, readManager;
  const local=()=>manager ??= new PiRunManager({stateDir:dir});
  const localRead=()=>readManager ??= new PiRunManager({stateDir:dir,readOnly:true,autoPrune:false});
  const defaultDir=getSharedStateDir(process.env);
  const appendStateDirHint=(id,base)=>{
    if(o['state-dir'] && resolve(dir)!==resolve(defaultDir)){
      const def=new PiRunManager({stateDir:defaultDir,readOnly:true,autoPrune:false});
      if(/^[\w-]+$/.test(id) && existsSync(join(defaultDir,'runs',id,'meta.json'))) return `${base} (found in default --state-dir "${defaultDir}", not in passed --state-dir "${dir}")`;
      const defSugs=def.suggestRunIds(id);
      if(defSugs.length) return `${base} (not in passed --state-dir "${dir}"; matching run in default --state-dir "${defaultDir}": ${defSugs.join(', ')})`;
      if(!existsSync(join(dir,'runs')) && !existsSync(join(dir,'bridge.json'))){
        return `${base} (passed --state-dir "${dir}" has no Pi bridge state; default --state-dir is "${defaultDir}")`;
      }
    }
    return base;
  };
  const missingRunMessage=id=>appendStateDirHint(id,localRead().unknownRunMessage(id));
  const remote=(p,b)=>callSidecarBridge('/api/'+p,b,{info});
  const get=async id=>{
    let r;
    if(info){
      try{r=(await remote('runs/'+encodeURIComponent(id))).run;}
      catch(e){
        if(e.status===404 && /^Unknown run:/.test(e.message)) throw Error(appendStateDirHint(id,e.message));
        if(e.status)throw e;
      }
    }
    r??=localRead().getRun(id);
    if(!r)throw Error(missingRunMessage(id));
    return r;
  };
  if(cmd==='wait')return wait(ids,o,dir,info,get);
  if(cmd==='run'){
    const allowedMcpServers=o['allowed-mcp-servers']!==undefined?o['allowed-mcp-servers'].split(',').map(s=>s.trim()).filter(Boolean):undefined;
    const allowMcp=o['no-allow-mcp']?false:(o['allow-mcp']?true:undefined);
    const p={role:o.role,cwd:o.cwd || (o['resume-run']?undefined:process.cwd()),prompt:o['prompt-file']?readFileSync(o['prompt-file'],'utf8'):o.prompt,mode:o.mode,sessionId:o['session-id'],resumeRunId:o['resume-run'],deviceSerial:o.device,model:o.model,thinking:o.thinking,allowMcp,allowedMcpServers,syncWaitSec:o['sync-wait-sec']===undefined?undefined:Number(o['sync-wait-sec'])};
    const data=info?await remote('runs/start',p):await background(p,dir);
    console.log(o.json?JSON.stringify(data):formatRunSummaryText(data.run,{waitCmd:data.waitCommand}));return data.run.status==='failed'?1:0;
  }
  if(cmd==='status'){const runs=ids.length?await Promise.all(ids.map(get)):info?(await remote('state')).runs:localRead().listRuns({limit:Infinity}).filter((r,i)=>i<30 || active(r));console.log(o.json?JSON.stringify({runs}):report(runs,false));return 0;}
  if(cmd==='cancel'){const r=info?(await remote('runs/cancel',{runId:ids[0],reason:o.reason})).run:await local().cancelRun(ids[0],o.reason);console.log(report([r],o.json));return 0;}
  if(cmd==='roles'){
    const op=ids[0] || 'list';if(!['models','list'].includes(op))throw Error('Expected roles list or roles models');
    if(op==='models'){
      const q=o.query || ids[1] || '', prov=o.provider || '';
      const qs=new URLSearchParams(); if(prov)qs.set('provider',prov); if(q)qs.set('query',q);
      const data=info?await remote('models'+(qs.toString()?'?'+qs.toString():'')):await listAvailableModels({provider:prov,query:q});
      console.log(o.json?JSON.stringify(data):formatModelListText(data,{provider:prov,query:q}));return 0;
    }
    const data={roles:info?(await remote('state')).roles:localRead().roleRegistry.list()};
    console.log(o.json?JSON.stringify(data):data.roles.map(r=>`${r.id}: ${r.description}${r.model?` [${r.model}${r.thinking?`:${r.thinking}`:''}]`:''}`).join('\n'));return 0;
  }
  throw Error('Usage: agy-pi <wait|run|status|cancel|roles> [options]');
}
if(process.argv[2]==='--own-run' && process.send){
  const sendIpc = payload => new Promise(ok => {
    if (!process.connected) return ok(false);
    let done = false;
    const finish = sent => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.off('disconnect', onDisconnect);
      ok(sent);
    };
    const onDisconnect = () => finish(false);
    const timer = setTimeout(() => finish(false), 5000);
    timer.unref?.();
    process.once('disconnect', onDisconnect);
    try { process.send(payload, err => finish(!err)); }
    catch { finish(false); }
  });
  process.once('message',async({params,stateDir,piBin})=>{
    let m;
    try{
      m=new PiRunManager({stateDir,piBin});
      await m.waitForReconciliations();
      const {run,completion}=m.startRun(params);
      await sendIpc({data:{run,waitCommand:waitForRunsCommand([run],stateDir)}});
      await completion;
      await m.waitForReconciliations();
      process.exit(0);
    }catch(e){
      if(m) await m.waitForReconciliations().catch(()=>{});
      await sendIpc({error:e?.message || String(e),status:e?.status});
      process.exit(1);
    }
  });
}else try{process.exitCode=await main();}catch(e){console.error(e.message);process.exitCode=1;}
