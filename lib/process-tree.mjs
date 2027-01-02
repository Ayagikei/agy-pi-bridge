import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { pidAlive } from './bridge.mjs';

const EXTERNAL_DAEMON_RE = /\b(GradleDaemon|KotlinCompileDaemon|SWBBuildService|XCBBuildService|swift-frontend|swiftc|xcodebuild|clang|javac|bazel)\b/i;
const REMOTE_BIN_RE = /^(?:ssh|scp|rsync)$/i;
const WRAPPER_CMD_RE = /^(?:(?:ba|z|da)?sh|sleep|\(sleep\)|caffeinate)$/i;
const childRank = cmd => (REMOTE_BIN_RE.test(cmd) ? 0 : (WRAPPER_CMD_RE.test(cmd) ? 2 : 1));
const rowCommandText = row => row?.fullArgs || row?.args || '';

const JAVA_DAEMON_CLASS_RE = /\b(?:org\.gradle\.launcher\.daemon\.bootstrap\.GradleDaemon|org\.jetbrains\.kotlin\.daemon\.KotlinCompileDaemon|GradleDaemon|KotlinCompileDaemon)\b/;
const APPLE_SERVICE_BASE_RE = /^(?:SWBBuildService|XCBBuildService|CoreSimulatorService|com\.apple\.CoreSimulator(?:\.\S+)?)$/i;
const SPACED_BUNDLE_EXEC_RE = /^\/(?:[^/\s]+\/)*[^/\n"'-]+\.app\/(?:[^/\s]+\/)*(javaw?(?:\.exe)?|adb(?:\.exe)?|SWBBuildService|XCBBuildService|CoreSimulatorService|Simulator\.app\/Contents\/MacOS\/Simulator)(?:\s|$)/i;
const WIN_SPACED_EXEC_RE = /^[A-Za-z]:\\(?:[^\\\n"'-]+\\)*(javaw?\.exe|adb\.exe)(?:\s|$)/i;

export function isSharedDaemonCommand(fullArgs, execPath = '') {
  const cmd = String(fullArgs || '').trim();
  const exe = String(execPath || '').trim();
  if (!cmd && !exe) return false;
  let base = '';
  let resolvedExe = exe;
  if (resolvedExe) {
    base = resolvedExe.split(/[\\/]/).pop() || '';
  } else {
    const first = cmd.split(/\s+/, 1)[0];
    base = first.split(/[\\/]/).pop() || '';
    const bundleMatch = SPACED_BUNDLE_EXEC_RE.exec(cmd) || WIN_SPACED_EXEC_RE.exec(cmd);
    if (bundleMatch) {
      resolvedExe = bundleMatch[0].trim();
      base = bundleMatch[1].split(/[\\/]/).pop() || base;
    } else {
      resolvedExe = first;
    }
  }
  if (/^javaw?(?:\.exe)?$/i.test(base)) {
    return JAVA_DAEMON_CLASS_RE.test(cmd);
  }
  if (/^adb(?:\.exe)?$/i.test(base)) {
    return /\bfork-server\b/i.test(cmd);
  }
  if (APPLE_SERVICE_BASE_RE.test(base)) {
    return true;
  }
  return /Simulator\.app\/Contents\/MacOS\/Simulator$/i.test(resolvedExe);
}

async function snapshotExecPaths() {
  if (process.platform === 'win32') return new Map();
  try {
    const { stdout } = await promisify(execFile)('ps', ['-ww', '-eo', 'pid=,comm='], { timeout: 4000, maxBuffer: 4 * 1024 * 1024 });
    const map = new Map();
    for (const line of stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (m) map.set(+m[1], m[2].trim());
    }
    return map;
  } catch {
    return new Map();
  }
}

async function snapshotAllProcesses() {
  if (process.platform === 'win32') return null;
  const [{ stdout }, execByPid] = await Promise.all([
    promisify(execFile)('ps', ['-ww', '-eo', 'pid=,ppid=,pgid=,pcpu=,state=,args='], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 }),
    snapshotExecPaths(),
  ]);
  const rows = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m || m[5].startsWith('Z')) continue;
    const pid = +m[1];
    const fullArgs = m[6].trim();
    const execPath = execByPid.get(pid) || '';
    const comm = (execPath || fullArgs.split(/\s+/)[0]).split('/').pop() || fullArgs;
    rows.push({ pid, ppid: +m[2], pgid: +m[3], cpu: +m[4], state: m[5], command: comm, execPath, args: fullArgs.slice(0, 240), fullArgs });
  }
  return rows;
}
async function processes(pid) {
  const rows = await snapshotAllProcesses();
  if (!rows) return { tree: [], all: [], children: new Map(), ok: false };
  const children = new Map(); let root;
  for (const row of rows) {
    if (row.pid === pid) root = row;
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  if (!root) return { tree: [], all: rows, children, ok: true };
  const tree = [root]; for (const row of tree) tree.push(...(children.get(row.pid) || []));
  return { tree, all: rows, children, ok: true };
}
async function scanTaggedPids(runId, rowByPid = null, { excludePids = null } = {}) {
  if (typeof runId !== 'string' || !/^[\w-]+$/.test(runId) || process.platform === 'win32') {
    return { pids: [], ok: false };
  }
  const token = `AGY_PI_RUN_ID=${runId}`;
  const isSpared = (pid, fallbackCmd = '', fallbackExe = '') => {
    if (excludePids?.has(pid)) return true;
    const row = rowByPid?.get(pid);
    return isSharedDaemonCommand(rowCommandText(row) || fallbackCmd, row?.execPath || fallbackExe);
  };
  if (process.platform === 'linux') {
    const matched = [];
    try {
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        if (pid <= 1 || pid === process.pid) continue;
        try {
          const envRaw = readFileSync(`/proc/${pid}/environ`, 'utf8');
          if (!envRaw.split('\0').includes(token)) continue;
          let cmd = rowCommandText(rowByPid?.get(pid));
          let exe = rowByPid?.get(pid)?.execPath || '';
          if (!cmd || !exe) {
            const rawCmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
            if (!exe && rawCmdline[0]) exe = rawCmdline[0];
            if (!cmd) cmd = rawCmdline.join(' ').trim();
          }
          if (isSpared(pid, cmd, exe)) continue;
          matched.push(pid);
        } catch {}
      }
      return { pids: matched, ok: true };
    } catch {
      return { pids: [], ok: false };
    }
  }
  // macOS / BSD: `ps -E -U <uid> -ww -o pid=,state=,command=` prints `<argv> <ENV...>`.
  // Strip the exact argv prefix from `snapshotAllProcesses()` so `AGY_PI_RUN_ID=<runId>`
  // is matched strictly in the environment block and never in CLI arguments.
  try {
    if (!rowByPid) {
      const rows = await snapshotAllProcesses();
      if (!rows) return { pids: [], ok: false };
      rowByPid = new Map(rows.map(r => [r.pid, r]));
    }
    const psArgs = typeof process.getuid === 'function'
      ? ['-E', '-U', String(process.getuid()), '-ww', '-o', 'pid=,state=,command=']
      : ['-E', '-axww', '-o', 'pid=,state=,command='];
    const { stdout } = await promisify(execFile)('ps', psArgs, { timeout: 4000, maxBuffer: 32 * 1024 * 1024 });
    const tokenRe = new RegExp(`(?:^|\\s)AGY_PI_RUN_ID=${runId}(?:\\s|$)`);
    const matched = [];
    for (const line of stdout.split('\n')) {
      if (!line.includes(token)) continue;
      const m = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      if (!m || m[2].startsWith('Z')) continue;
      const pid = +m[1];
      if (pid <= 1 || pid === process.pid) continue;
      const row = rowByPid.get(pid);
      const argvPrefix = row?.fullArgs || '';
      if (!argvPrefix || !m[3].startsWith(argvPrefix)) continue;
      const envOnly = m[3].slice(argvPrefix.length);
      if (!/^\s/.test(envOnly) || !tokenRe.test(envOnly)) continue;
      if (isSpared(pid, argvPrefix, row?.execPath || '')) continue;
      matched.push(pid);
    }
    return { pids: matched, ok: true };
  } catch {
    return { pids: [], ok: false };
  }
}
export async function findTaggedPids(runId, rowByPid = null) {
  return (await scanTaggedPids(runId, rowByPid)).pids;
}
function collectDescendants(rootPids, childrenMap, { spared = null } = {}) {
  const out = new Set();
  const queue = [];
  for (const p of rootPids) {
    if (Number.isInteger(p) && p > 1 && p !== process.pid && !spared?.has(p) && !out.has(p)) {
      out.add(p);
      queue.push(p);
    }
  }
  for (const cur of queue) {
    for (const child of childrenMap.get(cur) || []) {
      if (child.pid <= 1 || child.pid === process.pid || spared?.has(child.pid) || out.has(child.pid)) continue;
      out.add(child.pid);
      queue.push(child.pid);
    }
  }
  return out;
}
export async function inspectProcessTree(rootPid, { _snapshotProcesses = null } = {}) {
  let snap;
  try {
    snap = await (_snapshotProcesses ? _snapshotProcesses(rootPid) : processes(rootPid));
  } catch {
    snap = { tree: [], all: [], ok: false };
  }
  const { tree = [], all = [] } = snap || {};
  const sampleFailed = process.platform !== 'win32' && snap?.ok === false;
  const [root, ...children] = tree;
  const rootCpu = root?.cpu || 0, descendantCpu = children.reduce((sum, c) => sum + c.cpu, 0);
  const treePids = new Set(tree.map(r => r.pid));
  const externalBuildDaemons = all
    .filter(r => !treePids.has(r.pid) && r.cpu >= 1.0 && EXTERNAL_DAEMON_RE.test(rowCommandText(r)))
    .sort((a, b) => b.cpu - a.cpu)
    .map(r => ({ pid: r.pid, cpu: r.cpu, command: rowCommandText(r).match(EXTERNAL_DAEMON_RE)?.[1] || r.command }));
  const orderedChildren = [...children].sort((a, b) => childRank(a.command) - childRank(b.command));
  return {
    ok: !sampleFailed,
    sampleFailed,
    alive: !!root || pidAlive(rootPid),
    rootCpu,
    descendantCpu,
    totalCpu: rootCpu + descendantCpu,
    childCount: children.length,
    activeChildren: children.filter(c => c.cpu > 0).map(c => ({ pid: c.pid, cpu: c.cpu, command: c.command })),
    childrenArgs: orderedChildren.slice(0, 8).map(c => c.args),
    childrenInspect: orderedChildren.slice(0, 8).map(c => ({
      execPath: c.execPath || '',
      fullArgs: String(c.fullArgs || c.args || '').slice(0, 4096),
    })),
    externalBuildDaemons,
  };
}
export async function killProcessTree(pid, pgid, { graceMs = 2000, runId, verifyPidOwner = false, platform = process.platform, _snapshotProcesses = null } = {}) {
  const hasPid = Number.isInteger(pid) && pid > 0;
  const hasRunId = typeof runId === 'string' && /^[\w-]+$/.test(runId);
  if (!hasPid && !hasRunId) return;
  if (platform === 'win32') {
    if (!hasPid || verifyPidOwner || pid <= 1 || pid === process.pid) return;
    try { process.kill(pid, 'SIGTERM'); } catch (e) { if (e.code === 'ESRCH' || e.code === 'EPERM') return; throw e; }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      await sleep(Math.min(50, deadline - Date.now()));
      try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH' || e.code === 'EPERM') return; throw e; }
    }
    try { process.kill(pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH' && e.code !== 'EPERM') throw e; }
    return;
  }
  const ownRootPid = (hasPid && !verifyPidOwner) ? pid : -1;
  const snapshot = async () => {
    const targetPid = hasPid ? pid : -1;
    const { all, children, ok: psOk } = await (_snapshotProcesses ? _snapshotProcesses(targetPid, processes) : processes(targetPid)).catch(() => ({ all: [], children: new Map(), ok: false }));
    if (!psOk) {
      // Without process topology we cannot identify shared-daemon subtrees (e.g. GradleDaemon -> plain Java worker).
      // Only our directly-owned root PID is safe to include; never widen targets via env scan or -pgid.
      const found = new Set();
      if (ownRootPid > 1 && ownRootPid !== process.pid) found.add(ownRootPid);
      return { pids: found, spared: new Set(), usePgid: false, psOk: false, envOk: false };
    }
    const rowByPid = new Map(all.map(r => [r.pid, r]));
    // Compute protected shared-daemon subtrees ONCE across the full process table so
    // daemon worker children inheriting AGY_PI_RUN_ID are excluded from every target source.
    // Never classify the directly-owned Pi root PID as a shared daemon even if its prompt mentions one.
    const daemonRoots = [];
    for (const r of all) {
      if (r.pid === ownRootPid) continue;
      if (isSharedDaemonCommand(rowCommandText(r), r.execPath)) daemonRoots.push(r.pid);
    }
    const spared = collectDescendants(daemonRoots, children);
    const taggedScan = hasRunId
      ? await scanTaggedPids(runId, rowByPid, { excludePids: spared })
      : { pids: [], ok: true };
    const tagged = taggedScan.pids.filter(p => !spared.has(p));
    const taggedSet = new Set(tagged);
    const verifiedRoot = hasPid && (!verifyPidOwner || (hasRunId && taggedSet.has(pid)));
    const found = new Set();
    if (verifiedRoot && pid > 1 && pid !== process.pid && !spared.has(pid)) {
      if (rowByPid.has(pid)) {
        found.add(pid);
        for (const p of collectDescendants([pid], children, { spared })) found.add(p);
      }
    }
    if (tagged.length) {
      for (const p of collectDescendants(tagged, children, { spared })) found.add(p);
    }
    const hasPgid = Number.isInteger(pgid) && pgid > 1 && pgid !== process.pid;
    const pgidMembers = hasPgid ? all.filter(r => r.pgid === pgid) : [];
    const pgidHasSparedOrSelf = pgidMembers.some(r => r.pid === process.pid || spared.has(r.pid));
    const usePgid = hasPgid && verifiedRoot && pgidMembers.length > 0 && !pgidHasSparedOrSelf;
    if (hasPgid && verifiedRoot && !usePgid && pgidMembers.length > 0) {
      for (const r of pgidMembers) {
        if (r.pid > 1 && r.pid !== process.pid && !spared.has(r.pid)) {
          for (const p of collectDescendants([r.pid], children, { spared })) found.add(p);
        }
      }
    }
    return { pids: found, spared, usePgid, psOk: true, envOk: taggedScan.ok };
  };
  const first = await snapshot();
  const targets = new Set(first.pids);
  if (first.usePgid) targets.add(-pgid);
  if (!targets.size) return;
  function signal(sig) {
    for (const id of targets) try { process.kill(id, sig); } catch (e) { if (e.code === 'ESRCH' || e.code === 'EPERM') targets.delete(id); else throw e; }
  }
  signal('SIGTERM'); const deadline = Date.now() + graceMs;
  while (targets.size && Date.now() < deadline) { await sleep(Math.min(50, deadline - Date.now())); signal(0); }
  if (hasRunId) {
    const fresh = await snapshot();
    if (fresh.psOk && fresh.envOk) {
      targets.clear();
      for (const p of fresh.pids) targets.add(p);
      if (fresh.usePgid) targets.add(-pgid);
    } else {
      for (const p of fresh.spared) targets.delete(p);
      if (!fresh.usePgid) targets.delete(-pgid);
      for (const p of fresh.pids) targets.add(p);
    }
  }
  if (targets.size) signal('SIGKILL');
}
