import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { pidAlive } from './bridge.mjs';

const EXTERNAL_DAEMON_RE = /\b(GradleDaemon|KotlinCompileDaemon|swift-frontend|swiftc|xcodebuild|clang|javac|rustc|cargo|bazel)\b/i;
const REMOTE_BIN_RE = /^(?:ssh|scp|rsync)$/i;
const WRAPPER_CMD_RE = /^(?:(?:ba|z|da)?sh|sleep|\(sleep\)|caffeinate)$/i;
const childRank = cmd => (REMOTE_BIN_RE.test(cmd) ? 0 : (WRAPPER_CMD_RE.test(cmd) ? 2 : 1));

async function snapshotAllProcesses() {
  if (process.platform === 'win32') return [];
  const { stdout } = await promisify(execFile)('ps', ['-eo','pid=,ppid=,pcpu=,state=,args='], { timeout:1500, maxBuffer: 2 * 1024 * 1024 });
  const rows = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m || m[4].startsWith('Z')) continue;
    const args = m[5].trim();
    const comm = args.split(/\s+/)[0].split('/').pop() || args;
    rows.push({ pid:+m[1], ppid:+m[2], cpu:+m[3], state:m[4], command:comm, args:args.slice(0, 240) });
  }
  return rows;
}
async function processes(pid) {
  const rows = await snapshotAllProcesses();
  const children = new Map(); let root;
  for (const row of rows) {
    if (row.pid === pid) root = row;
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  if (!root) return { tree: [], all: rows };
  const tree = [root]; for (const row of tree) tree.push(...(children.get(row.pid) || []));
  return { tree, all: rows };
}
export async function inspectProcessTree(rootPid) {
  const { tree, all } = await processes(rootPid).catch(() => ({ tree: [], all: [] }));
  const [root, ...children] = tree;
  const rootCpu = root?.cpu || 0, descendantCpu = children.reduce((sum,c) => sum+c.cpu,0);
  const treePids = new Set(tree.map(r => r.pid));
  const externalBuildDaemons = all
    .filter(r => !treePids.has(r.pid) && r.cpu >= 1.0 && EXTERNAL_DAEMON_RE.test(r.args))
    .slice(0, 4)
    .map(r => ({ pid: r.pid, cpu: r.cpu, command: r.args.match(EXTERNAL_DAEMON_RE)?.[1] || r.command }));
  const orderedChildren = [...children].sort((a, b) => childRank(a.command) - childRank(b.command));
  return {
    alive: !!root || pidAlive(rootPid),
    rootCpu,
    descendantCpu,
    totalCpu: rootCpu + descendantCpu,
    childCount: children.length,
    activeChildren: children.filter(c => c.cpu > 0).map(c => ({ pid: c.pid, cpu: c.cpu, command: c.command })),
    childrenArgs: orderedChildren.slice(0, 8).map(c => c.args),
    externalBuildDaemons,
  };
}
export async function killProcessTree(pid, pgid, { graceMs = 2000 } = {}) {
  if (!(Number.isInteger(pid) && pid > 0)) return;
  const { tree } = await processes(pid).catch(() => ({ tree: [] }));
  const targets = new Set(tree.map(c => c.pid));
  targets.add(pid);
  if (process.platform !== 'win32' && Number.isInteger(pgid) && pgid > 0) targets.add(-pgid);
  function signal(sig) {
    for (const id of targets) try { process.kill(id, sig); } catch (e) { if (e.code === 'ESRCH' || e.code === 'EPERM') targets.delete(id); else throw e; }
  }
  signal('SIGTERM'); const deadline = Date.now()+graceMs;
  while (targets.size && Date.now() < deadline) { await sleep(Math.min(50, deadline-Date.now())); signal(0); }
  signal('SIGKILL');
}
