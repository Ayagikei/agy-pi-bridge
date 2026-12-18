import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { renderAppHtml } from '../../lib/ui-html.mjs';
import { getSharedStateDir, writeBridgeInfo, removeBridgeInfo, writeJson } from '../../lib/bridge.mjs';
import { RoleRegistry, listAvailableModels, invalid } from '../../lib/profiles.mjs';
import { PiRunManager, active, startAndWait, startBatchAsync } from '../../lib/run-manager.mjs';

const version = JSON.parse(readFileSync(new URL('../../plugin.json',import.meta.url))).version;
const exec = promisify(execFile);
function preload() {
  for (const base of [process.env.ANTIGRAVITY_APP_DATA_DIR,join(homedir(),'.gemini','antigravity')].filter(Boolean)) {
    try { return readFileSync(join(base,'lib/node_modules/sidecar_sdk/preload.js'),'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return `(() => { const query=new URLSearchParams(location.search);const api=(url,opts={})=>{const h=new Headers(opts.headers);h.set('X-Sidecar-Token',query.get('token')||'');return fetch(url,{...opts,headers:h})};let uris=[];const listeners=new Set();addEventListener('message',e=>{if(e.source===parent&&e.data?.type==='workspace-change'){uris=e.data.payload?.workspaceUris||[];for(const f of listeners)f(uris)}});window.sidecar={fetch:api,conversationId:query.get('conversationId'),getWorkspaceUris:async()=>uris,onWorkspaceChange:f=>{listeners.add(f);return ()=>listeners.delete(f)},agent:{async sendMessage(message,conversationId=query.get('conversationId')){const r=await api('/_sidecar/send-message',{method:'POST',body:JSON.stringify({message,conversationId})});if(!r.ok)throw Error(await r.text());return r.json()}}}; })();`;
}
export async function createBridgeSidecarServer({ port=0, token=process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN, stateDir=getSharedStateDir(), roleRegistry=new RoleRegistry(stateDir), piBin=process.env.AGY_PI_BIN || 'pi', detachedRuns=true, runManager=new PiRunManager({stateDir,roleRegistry,piBin,detachedRuns}), agentApiExec=exec } = {}) {
  const bridgeToken=randomBytes(32).toString('hex'), secrets=[bridgeToken,token].filter(Boolean).map(v=>Buffer.from(v));
  const roles=runManager.roleRegistry, clients=new Set();
  const settingsPath=join(stateDir,'settings.json');
  const defaultSettings={language:'en',activePollMs:1500,idlePollMs:5000,showPrompt:true,showAssistantOutput:true};
  function readSettings() {
    try {
      const raw=JSON.parse(readFileSync(settingsPath,'utf8'));
      const language=['en','zh-CN'].includes(raw?.language)?raw.language:'en';
      const activePollMs=Number.isFinite(raw?.activePollMs)?Math.min(10000,Math.max(500,Math.round(raw.activePollMs))):1500;
      const idlePollMs=Number.isFinite(raw?.idlePollMs)?Math.min(60000,Math.max(1500,Math.round(raw.idlePollMs))):5000;
      const showPrompt=typeof raw?.showPrompt==='boolean'?raw.showPrompt:true;
      const showAssistantOutput=typeof raw?.showAssistantOutput==='boolean'?raw.showAssistantOutput:true;
      return {language,activePollMs,idlePollMs,showPrompt,showAssistantOutput};
    } catch { return {...defaultSettings}; }
  }
  function saveSettings(patch={}) {
    if (!patch || typeof patch!=='object' || Array.isArray(patch)) throw invalid('Expected settings object');
    const cur=readSettings();
    const next={...cur};
    if ('language' in patch) {
      if (!['en','zh-CN'].includes(patch.language)) throw invalid('Unsupported language');
      next.language=patch.language;
    }
    if ('activePollMs' in patch) {
      const n=Number(patch.activePollMs);
      if (!Number.isFinite(n) || n<500 || n>10000) throw invalid('activePollMs must be between 500 and 10000');
      next.activePollMs=Math.round(n);
    }
    if ('idlePollMs' in patch) {
      const n=Number(patch.idlePollMs);
      if (!Number.isFinite(n) || n<1500 || n>60000) throw invalid('idlePollMs must be between 1500 and 60000');
      next.idlePollMs=Math.round(n);
    }
    if ('showPrompt' in patch) {
      if (typeof patch.showPrompt!=='boolean') throw invalid('showPrompt must be boolean');
      next.showPrompt=patch.showPrompt;
    }
    if ('showAssistantOutput' in patch) {
      if (typeof patch.showAssistantOutput!=='boolean') throw invalid('showAssistantOutput must be boolean');
      next.showAssistantOutput=patch.showAssistantOutput;
    }
    writeJson(settingsPath,next);
    return next;
  }
  const writeSse = frame => {
    for (const c of [...clients]) {
      if (c.destroyed || c.writableEnded) { clients.delete(c); continue; }
      try { c.write(frame); } catch { clients.delete(c); }
    }
  };
  const change = event => {
    const payload = event.runId ? {kind:'run',run:event} : event.type === 'roles' ? {kind:'roles',roles:roles.list()} : {kind:'history'};
    writeSse('data: '+JSON.stringify({type:'change',...payload})+'\n\n');
  };
  const piVersion=exec(piBin,['--version'],{timeout:8000}).then(r=>r.stdout.trim(),()=>null);
  const server=createServer(async(req,res)=>{
    const json=(code,obj)=>{const payload=Buffer.from(JSON.stringify(obj));res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Content-Length':payload.length,'Cache-Control':'no-store'});res.end(payload);};
    try {
      const url=new URL(req.url,'http://127.0.0.1'), path=url.pathname;
      if (['GET','HEAD'].includes(req.method) && ['/','/preload.js'].includes(path)) {
        const payload=Buffer.from(path==='/'?renderAppHtml({version}):preload());
        res.writeHead(200,{'Content-Type':path==='/'?'text/html; charset=utf-8':'text/javascript; charset=utf-8','Content-Length':payload.length,'Cache-Control':'no-store'});
        return res.end(req.method==='HEAD'?undefined:payload);
      }
      const supplied=Buffer.from(req.headers['x-sidecar-token'] || url.searchParams.get('token') || '');
      if (!secrets.some(s=>s.length===supplied.length && timingSafeEqual(s,supplied))) return json(401,{error:'Unauthorized'});
      if (req.method==='GET') {
        if (path==='/api/health') return json(200,{ok:true,pid:process.pid,version});
        if (path==='/api/events') {
          res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'}); res.write(': connected\n\n'); clients.add(res); res.once('close',()=>clients.delete(res)); return;
        }
        if (path==='/api/state') { const all=runManager.listRuns({limit:Infinity}); let storage=null; try { storage=runManager.getStorageStats(all); } catch {} return json(200,{version,stateDir,profilesPath:roles.path,piBin,port,piVersion:await piVersion,piAvailable:!!await piVersion,settings:readSettings(),storage,roles:roles.list(),runs:all.filter((r,i)=>i<30 || active(r)),activeCount:all.filter(active).length}); }
        if (path==='/api/models') return json(200,await listAvailableModels({piBin,force:['1','true'].includes(url.searchParams.get('force')),provider:url.searchParams.get('provider') || '',query:url.searchParams.get('query') || ''}));
        if (path.startsWith('/api/runs/')) { const id=path.slice(10), run=runManager.getRun(id); return run?json(200,{run,detail:runManager.getRunDetail(id)}):json(404,{error:runManager.unknownRunMessage(id)}); }
      }
      if (req.method!=='POST') return json(404,{error:'Not found'});
      const chunks=[]; for await(const chunk of req) chunks.push(chunk);
      const b=JSON.parse(Buffer.concat(chunks).toString() || '{}');
      switch(path) {
        case '/api/runs/start': return json(200,await startAndWait(runManager,b));
        case '/api/runs/batch': return json(200,await startBatchAsync(runManager,b));
        case '/api/runs/cancel': return json(200,{run:await runManager.cancelRun(b.runId,b.reason)});
        case '/api/runs/clear-history': return json(200,{removed:runManager.clearHistory()});
        case '/api/runs/prune-events': return json(200,runManager.pruneHistory({maxHistoryRuns:Infinity,maxEventsBytes:0,preserveRecentEventsMs:0,pruneAllEvents:true}));
        case '/api/roles/upsert': {const role=roles.upsert(b.profile);change({type:'roles'});return json(200,{role,roles:roles.list()});}
        case '/api/roles/delete': roles.delete(b.id); change({type:'roles'}); return json(200,{deleted:b.id,roles:roles.list()});
        case '/api/roles/reset': roles.reset(b.id,b); change({type:'roles'}); return json(200,{roles:roles.list()});
        case '/api/roles/import': roles.importProfiles(b.profiles,b); change({type:'roles'}); return json(200,{roles:roles.list(),count:Array.isArray(b.profiles)?b.profiles.length:Object.keys(b.profiles).length});
        case '/api/settings': return json(200,{settings:saveSettings(b)});
        case '/_sidecar/send-message':
        case '/_sidecar/new-conversation':
        case '/_sidecar/get-conversation-metadata': {
          const method = path.split('/').pop();
          const args = [method];
          if (method === 'send-message') {
            if (typeof b.conversationId !== 'string' || typeof b.message !== 'string') throw invalid('Expected conversationId and message');
            if (b.title) args.push('--title', b.title);
            args.push(b.conversationId, b.message);
          } else if (method === 'new-conversation') {
            if (typeof b.message !== 'string') throw invalid('Expected message');
            args.push('--model', b.model ?? 'flash', b.message);
          } else {
            if (typeof b.conversationId !== 'string') throw invalid('Expected conversationId');
            args.push(b.conversationId);
          }
          const exe=process.env.ANTIGRAVITY_AGENTAPI_EXE;
          const env={...process.env,...(b.projectId && method!=='get-conversation-metadata'?{ANTIGRAVITY_PROJECT_ID:b.projectId}:{})};
          const out=await agentApiExec(exe || 'agentapi',exe?['agentapi',...args]:args,{env,encoding:'utf8'});
          const value=out?.stdout ?? out; return json(200,typeof value==='string'?JSON.parse(value.trim() || '{}'):value);
        }
        default:return json(404,{error:'Not found'});
      }
    } catch(e) { json(e.status || 400,{error:e.message}); }
  });
  await new Promise((ok,no)=>server.once('error',no).listen(port,'127.0.0.1',ok)); port=server.address().port;
  try {writeBridgeInfo({port,token:bridgeToken},process.env,stateDir);} catch(e){server.close();throw e;}
  runManager.on('change',change); const ping=setInterval(()=>writeSse(': ping\n\n'),15000).unref();
  let closing;
  async function shutdown(){
    removeBridgeInfo(process.pid,process.env,bridgeToken,stateDir);clearInterval(ping);runManager.off('change',change);for(const c of clients)c.end();const closed=new Promise(ok=>server.close(ok));server.closeAllConnections();
    // Detached run owners intentionally survive Sidecar restarts so long Pi tasks are never killed.
    await Promise.all([closed, runManager.detachedRuns ? Promise.resolve() : runManager.shutdown()]);
  }
  return {server,port,token:bridgeToken,runManager,roleRegistry:roles,close:()=>closing ??= shutdown()};
}
if(process.argv[1] && import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href){
  const app=await createBridgeSidecarServer({port:Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0)}); console.log(`[sidecar] listening on 127.0.0.1:${app.port}`);
  for(const sig of ['SIGINT','SIGTERM']) process.once(sig,app.close);
}
