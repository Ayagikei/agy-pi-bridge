import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { getSharedStateDir, pidAlive, writeJson } from './bridge.mjs';
import { RoleRegistry, computeEffectiveExcludeTools, invalid, thinkingLevels } from './profiles.mjs';
import { JsonlLineSplitter, PiEventTracker, detectProviderModelError } from './jsonl-stream.mjs';
import { inspectProcessTree, killProcessTree } from './process-tree.mjs';
import { extractHighlights, truncateText } from './format.mjs';

export const active = r => ['running','stalled'].includes(r?.status);
const cli = fileURLToPath(new URL('../bin/agy-pi.mjs', import.meta.url));
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
export const waitCommand = (ids, dir) => `node ${quote(cli)} wait ${ids.join(' ')} --mode all --state-dir ${quote(dir)}`;
const optional = path => { try { return readFileSync(path,'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
function seconds(value, field) {
  if (!Number.isFinite(value) || value < 0) throw invalid(`Invalid ${field}`);
  return value;
}
async function snapshotGitStatus(cwd) {
  try {
    const { stdout } = await promisify(execFile)('git',['status','--porcelain=v1','-z','--no-renames'], { cwd, timeout:5000 });
    const map = new Map();
    for (const entry of stdout.split('\0').filter(Boolean)) {
      const status = entry.slice(0, 2), rel = entry.slice(3);
      const st = statSync(join(cwd, rel), { throwIfNoEntry: false });
      const sig = st ? `${st.size}:${Math.trunc(st.mtimeMs)}` : 'missing';
      map.set(rel, `${status}|${sig}`);
    }
    return map;
  } catch { return null; }
}
function diffGitSnapshots(before, after) {
  if (!after) return [];
  if (!before) return [...after.keys()];
  const delta = [];
  for (const [rel, val] of after) {
    if (before.get(rel) !== val) delta.push(rel);
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) delta.push(rel);
  }
  return delta.sort();
}
export class PiRunManager extends EventEmitter {
  jobs = new Map();
  constructor({ stateDir = getSharedStateDir(), roleRegistry, piBin = process.env.AGY_PI_BIN || 'pi', watchdogIntervalMs = 5000, killGraceMs = 2000, inspectTree = inspectProcessTree, killTree = killProcessTree } = {}) {
    super(); Object.assign(this, { stateDir:resolve(stateDir), roleRegistry:roleRegistry ?? new RoleRegistry(stateDir), piBin, watchdogIntervalMs, killGraceMs, inspectTree, killTree });
    this.dir = join(this.stateDir,'runs'); mkdirSync(this.dir,{ recursive:true, mode:0o700 });
    this.listRuns({ limit:Infinity }); // Reconcile abandoned owners before accepting work.
  }
  #path(id) {
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) throw invalid('Invalid runId');
    return join(this.dir,id);
  }
  getRun(id) {
    const local = this.jobs.get(id); if (local) return structuredClone(local.run);
    const path = join(this.#path(id),'meta.json'), raw = optional(path); if (!raw) return null;
    const r = JSON.parse(raw);
    if (active(r) && !pidAlive(r.ownerPid ?? r.pid)) {
      if (r.pid && r.pid !== r.ownerPid && pidAlive(r.pid)) {
        void this.killTree(r.pid, r.pid, { graceMs: this.killGraceMs }).catch(() => {});
      }
      if (r.deviceSerial) {
        const lockPath = join(this.stateDir, 'device-' + createHash('sha256').update(r.deviceSerial).digest('hex'));
        try {
          const holder = JSON.parse(readFileSync(lockPath, 'utf8'));
          if (holder?.runId === r.runId) rmSync(lockPath, { force: true });
        } catch {}
      }
      Object.assign(r,{ status:'failed', health:'ended', endedAt:Date.now(), error:'Previous bridge process exited' }); writeJson(path,r);
    }
    return r;
  }
  getRunDetail(id) {
    const run = this.getRun(id); if (!run) return null;
    return { ...run, timeline:run.timeline || [], resultText:optional(run.resultPath || join(this.#path(id),'result.md')), promptText:optional(join(this.#path(id),'prompt.md')) };
  }
  listRuns({ limit = 30 } = {}) {
    return readdirSync(this.dir,{ withFileTypes:true }).filter(e => e.isDirectory() && /^[\w-]+$/.test(e.name)).map(e => this.getRun(e.name)).filter(Boolean).sort((a,b) => b.startedAt-a.startedAt).slice(0,limit);
  }
  #reserve(job) {
    if (!job.run.deviceSerial) return;
    const path = join(this.stateDir,'device-'+createHash('sha256').update(job.run.deviceSerial).digest('hex'));
    const owner = join(job.dir,'owner.json'); writeJson(owner,{ pid:process.pid, runId:job.run.runId });
    try { linkSync(owner,path); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const holder = JSON.parse(readFileSync(path,'utf8'));
      if (pidAlive(holder.pid)) throw Object.assign(new Error(`Device ${job.run.deviceSerial} is reserved by ${holder.runId}`),{status:409});
      rmSync(path); linkSync(owner,path);
    }
    job.lock = path;
  }
  validateRunParams(p) {
    let resolved = p;
    if (p.resumeRunId) {
      const prev = this.getRun(p.resumeRunId);
      if (!prev) throw invalid(`Unknown resumeRunId: ${p.resumeRunId}`);
      if (active(prev)) throw Object.assign(new Error(`Run ${prev.runId} is still active; wait or cancel before resuming`), { status: 409 });
      if (!prev.sessionId) throw invalid(`Run ${prev.runId} has no persistent sessionId to resume`);
      resolved = {
        ...p,
        role: p.role ?? prev.role,
        cwd: p.cwd ?? prev.cwd,
        sessionId: p.sessionId ?? prev.sessionId,
        deviceSerial: p.deviceSerial ?? prev.deviceSerial ?? undefined,
        model: p.model ?? prev.fallbackUsed ?? prev.model,
        thinking: p.thinking ?? prev.thinking,
        label: p.label ?? prev.label,
      };
    }
    const role = this.roleRegistry.get(resolved.role); if (!role) throw invalid(`Unknown role: ${resolved.role}`);
    if (!resolved.cwd || !statSync(resolved.cwd,{throwIfNoEntry:false})?.isDirectory()) throw invalid('cwd must be an existing directory');
    if (typeof resolved.prompt !== 'string' || !resolved.prompt.trim()) throw invalid('prompt is required');
    if (role.requireDeviceSerial && !resolved.deviceSerial) throw invalid(`${role.id} requires deviceSerial`);
    if (resolved.mode && !['auto','async','sync'].includes(resolved.mode)) throw invalid('Invalid mode');
    const thinking = resolved.thinking ?? role.thinking; if (!thinkingLevels.includes(thinking)) throw invalid('Invalid thinking');
    const limits = Object.fromEntries(['idleTimeoutSec','softTimeoutSec','hardTimeoutSec'].map(k => [k,seconds(resolved[k] ?? role[k],k)]));
    return { params: resolved, role, thinking, limits };
  }
  startRun(p) {
    const { params, role, thinking, limits } = this.validateRunParams(p);
    p = params;
    const id = randomUUID(), dir = this.#path(id), now = Date.now();
    const prompt = [p.prompt,p.whitelist?.length && `File whitelist:\n${[].concat(p.whitelist).join('\n')}`,p.deviceSerial && `Use only device ${p.deviceSerial}; do not erase or modify other devices.`,role.contractHint].filter(Boolean).join('\n\n');
    const session = p.sessionId || (role.sessionMode === 'persistent' ? randomUUID() : null);
    const run = { runId:id, role:role.id, cwd:resolve(p.cwd), label:p.label || '', status:'running', health:'healthy', startedAt:now, lastActivityAt:now, ownerPid:process.pid, model:p.model ?? role.model, thinking, sessionId:session, resumedFrom:p.resumeRunId || null, deviceSerial:p.deviceSerial || null, turnCount:0, toolCount:0, ...limits, resultPath:join(dir,'result.md'), eventsPath:join(dir,'events.jsonl') };
    const job = { dir, run, role, prompt, session, system:[role.systemPromptAppend,p.extraSystemPrompt].filter(Boolean).join('\n\n'), stderr:'', completion:null, beforeGit:null };
    job.beforeGitPromise = role.readOnly ? Promise.resolve(null) : snapshotGitStatus(run.cwd).then(s => { job.beforeGit = s; return s; });
    job.completion = new Promise(resolve => { job.resolve = resolve; });
    mkdirSync(dir,{mode:0o700});
    try {
      this.#reserve(job); writeFileSync(join(dir,'prompt.md'),prompt); writeFileSync(run.eventsPath,'');
      this.jobs.set(id,job); this.#launch(job); this.#publish(job);
    } catch (e) {
      this.jobs.delete(id); if (job.lock) rmSync(job.lock,{force:true}); rmSync(dir,{recursive:true,force:true}); throw e;
    }
    job.timer = setInterval(() => { if (!job.checking) job.checking = this.#watch(job).finally(() => {job.checking = null;}); },this.watchdogIntervalMs);
    return { run:this.getRun(id), completion:job.completion };
  }
  #publish(job) {
    clearTimeout(job.flush); job.flush = null;
    const { run:r, tracker:t } = job;
    Object.assign(r,{ roleId:job.role.id, roleLabel:job.role.label, elapsedMs:(r.endedAt || Date.now())-r.startedAt, lastEventAt:r.lastActivityAt, lastTool:t.lastTool || null, summary:r.excerpt || t.partialText, turnCount:t.turnCount, toolCount:t.toolCount, partialText:t.partialText, timeline:t.timeline, usage:t.usage, sessionId:t.sessionId || job.session, stderrTail:job.stderr });
    writeJson(join(job.dir,'meta.json'),r); this.emit('change',structuredClone(r));
  }
  #activity(job) {
    job.run.lastActivityAt = Date.now();
    if (job.run.health !== 'healthy') { job.run.health = 'healthy'; this.#publish(job); }
    else job.flush ??= setTimeout(() => this.#publish(job),120);
  }
  #launch(job) {
    const {run:r, role} = job, args = ['-p','--mode','json',...(job.session ? ['--session-id',job.session] : ['--no-session'])];
    if (r.model) args.push('--model',r.model);
    if (r.thinking && !/:(?:off|minimal|low|medium|high|xhigh|max)$/.test(r.model)) args.push('--thinking',r.thinking);
    const excludes = computeEffectiveExcludeTools(role); if (excludes.length) args.push('--exclude-tools',excludes.join(','));
    if (job.system) args.push('--append-system-prompt',job.system);
    args.push('--',job.prompt);
    const childEnv = { ...process.env };
    if (childEnv.NODE_USE_ENV_PROXY === '0') delete childEnv.NODE_USE_ENV_PROXY;
    const child = spawn(this.piBin,args,{ cwd:r.cwd, env:childEnv, detached:true, stdio:['ignore','pipe','pipe'] });
    r.pid = child.pid; job.tracker = new PiEventTracker(); job.stderr = ''; job.spawnError = null;
    const lines = new JsonlLineSplitter(line => {
      appendFileSync(r.eventsPath,line+'\n'); let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event?.type) { job.tracker.consume(event); this.#activity(job); }
    });
    child.stdout.on('data',c => lines.write(c)).on('end',() => lines.end());
    child.stderr.setEncoding('utf8').on('data',s => {
      job.stderr = Buffer.from(job.stderr+s).subarray(-16384).toString('utf8');
      appendFileSync(r.eventsPath,JSON.stringify({type:'stderr',text:s})+'\n'); this.#activity(job);
    });
    child.once('error',e => { job.spawnError = e.message; });
    child.once('close',(code,signal) => this.#closed(job,code,signal));
  }
  async #watch(job) {
    if (job.finishing || job.stop) return;
    const r = job.run, elapsed = (Date.now()-r.startedAt)/1000;
    const request = optional(join(job.dir,'cancel.json'));
    if (request) return this.#stop(job,'cancelled',JSON.parse(request).reason);
    if (elapsed >= r.hardTimeoutSec) return this.#stop(job,'failed','Hard timeout exceeded');
    if (!r.softTimeoutExceeded && elapsed >= r.softTimeoutSec) { r.softTimeoutExceeded = true; this.#publish(job); }
    const at = r.lastActivityAt;
    if ((Date.now()-at)/1000 < r.idleTimeoutSec) return;
    const tree = await this.inspectTree(r.pid);
    if (job.finishing || job.stop || r.lastActivityAt !== at) return;
    const health = tree.descendantCpu >= 0.5 || tree.childCount > 0 && tree.totalCpu >= 0.5 ? 'busy_child' : 'stalled';
    if (r.health !== health) { r.health = health; r.processTree = tree; this.#publish(job); }
  }
  async #closed(job,code,signal) {
    const {run:r,tracker:t,role} = job;
    const failed = code !== 0 || t.stopReason === 'error' || t.aborted || t.stopReason === 'aborted';
    const error = failed ? t.errorMessage || job.spawnError || job.stderr.trim() || `Pi exited: ${signal || code || t.stopReason}` : null;
    if (!job.stop && failed && !t.toolCount && role.fallbackModel && !r.fallbackUsed && detectProviderModelError([error,t.finalText].join('\n'))) {
      r.model = r.fallbackUsed = role.fallbackModel; r.lastActivityAt = Date.now(); r.health = 'healthy';
      appendFileSync(r.eventsPath,JSON.stringify({type:'bridge_fallback',model:r.model,error})+'\n'); this.#launch(job); this.#publish(job); return;
    }
    job.finishing = true; clearInterval(job.timer); clearTimeout(job.flush);
    await job.killing?.catch(() => {});
    const result = t.finalText || t.partialText || error || job.stop?.error || '';
    writeFileSync(r.resultPath,result);
    const files = role.readOnly ? [] : diffGitSnapshots(await job.beforeGitPromise, await snapshotGitStatus(r.cwd));
    Object.assign(r,{ status:failed ? 'failed' : 'completed', error, ...job.stop, exitCode:code, health:'ended', endedAt:Date.now(), changedFiles:files, excerpt:truncateText(result,2500), ...extractHighlights(result) });
    r.durationMs = r.endedAt-r.startedAt;
    if (job.lock) rmSync(job.lock,{force:true}); this.#publish(job); this.jobs.delete(r.runId);
    const final = structuredClone(r); job.resolve(final); this.emit('done',final);
  }
  #stop(job,status,error) {
    if (!job.finishing && !job.stop) {
      job.stop = {status,error}; job.killing = this.killTree(job.run.pid,job.run.pid,{ graceMs:this.killGraceMs });
    }
    return job.completion;
  }
  async cancelRun(id, reason = 'Cancelled by caller') {
    const job = this.jobs.get(id); if (job) return this.#stop(job,'cancelled',reason);
    const r = this.getRun(id); if (!r) throw invalid(`Unknown run: ${id}`); if (!active(r)) return r;
    writeJson(join(this.#path(id),'cancel.json'),{reason}); return this.waitForRun(id,Infinity);
  }
  async waitForRun(id, timeoutMs = Infinity, signal) {
    const snapshot = () => this.getRun(id), run = snapshot(); if (!run) throw invalid(`Unknown run: ${id}`);
    if (!active(run) || signal?.aborted || timeoutMs <= 0) return run;
    const deadline = Date.now()+timeoutMs;
    if (!this.jobs.has(id)) {
      while (active(this.getRun(id)) && !signal?.aborted && Date.now()<deadline) await sleep(Math.min(150,deadline-Date.now()),null,{signal}).catch(() => {});
      return snapshot();
    }
    return new Promise(resolve => {
      const finish = () => { clearTimeout(timer); this.off('done',onDone); signal?.removeEventListener('abort',finish); resolve(snapshot()); };
      const onDone = r => { if (r.runId === id) finish(); };
      const timer = Number.isFinite(timeoutMs) ? setTimeout(finish,timeoutMs) : null;
      this.on('done',onDone); signal?.addEventListener('abort',finish,{once:true});
    });
  }
  clearHistory() {
    let removed = 0; for (const r of this.listRuns({limit:Infinity})) if (!active(r)) { rmSync(this.#path(r.runId),{recursive:true,force:true}); removed++; }
    this.emit('change',{type:'history'}); return removed;
  }
  async shutdown() { await Promise.all([...this.jobs.keys()].map(id => this.cancelRun(id,'Bridge shutdown'))); }
}
export async function startAndWait(manager, params, signal) {
  const { role } = manager.validateRunParams(params);
  const wait = params.syncWaitSec ?? role?.syncWaitSec ?? 90;
  if (!Number.isFinite(wait)) throw invalid('Invalid syncWaitSec');
  let { run } = manager.startRun(params);
  if (params.mode !== 'async') run = await manager.waitForRun(run.runId,Math.min(140,Math.max(0,wait))*1000,signal);
  return { run, waitCommand:waitCommand([run.runId],manager.stateDir) };
}
export function startBatch(manager, {tasks,cwd}) {
  if (!Array.isArray(tasks) || !tasks.length) throw invalid('tasks must be a nonempty array');
  const devices = new Set();
  for (const t of tasks) {
    const merged = { cwd, ...t };
    const { params } = manager.validateRunParams(merged);
    if (params.deviceSerial) {
      if (devices.has(params.deviceSerial)) throw invalid(`Duplicate deviceSerial: ${params.deviceSerial}`);
      devices.add(params.deviceSerial);
    }
  }
  const runs = [];
  try {
    for (const t of tasks) runs.push(manager.startRun({cwd,...t}).run);
  } catch (e) {
    for (const r of runs) void manager.cancelRun(r.runId, 'Batch rollback after sibling start error').catch(() => {});
    throw e;
  }
  const runIds = runs.map(r => r.runId);
  return {runs,runIds,waitCommand:waitCommand(runIds,manager.stateDir)};
}
