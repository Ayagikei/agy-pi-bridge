import { EventEmitter } from 'node:events';
import { execFile, fork, spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmdirSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { getSharedStateDir, pidAlive, writeJson } from './bridge.mjs';
import { RoleRegistry, computeEffectiveExcludeTools, invalid, normalizeMcpServerList, resolveMcpPolicy, thinkingLevels } from './profiles.mjs';
import { JsonlLineSplitter, PiEventTracker, detectProviderModelError, detectTransientNetworkError } from './jsonl-stream.mjs';
import { inspectProcessTree, killProcessTree } from './process-tree.mjs';
import { buildInterruptedResult, extractHighlights, filterExistingImages, stripBenignStderr, truncateText } from './format.mjs';

export const active = r => ['running','stalled'].includes(r?.status);
const TERMINAL_STATUSES = new Set(['completed','failed','cancelled']);
const trackerSettledAt = t => {
  if (!t || t.aborted || t.stopReason === 'error' || t.stopReason === 'aborted' || t.activeTools.size > 0) return 0;
  if (t.settledAt > 0) return t.settledAt;
  if (t.stopReason === 'stop' && !t.hasToolCallInTurn && t.finalMessageEndedAt > 0) return t.finalMessageEndedAt;
  return 0;
};
const isTrackerSettling = t => trackerSettledAt(t) > 0;
const cli = fileURLToPath(new URL('../bin/agy-pi.mjs', import.meta.url));
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
const persistentCheckSec = 600;
export function waitForRunsCommand(runs, dir) {
  const command = waitCommand(runs.map(r => r.runId), dir);
  return runs.some(r => r.thinking === 'persistent') ? `${command} --timeout ${persistentCheckSec}` : command;
}
export const waitCommand = (ids, dir) => {
  const base = `node ${quote(cli)} wait ${ids.join(' ')} --mode all`;
  if (!dir) return base;
  const target = resolve(dir);
  const isCanonicalDefault = target === resolve(getSharedStateDir({})) && target === resolve(getSharedStateDir(process.env));
  return isCanonicalDefault ? base : `${base} --state-dir ${quote(dir)}`;
};
const JAVA_BIN_RE = /^javaw?(?:\.exe)?$/i;
const GRADLE_MAIN_CLASS_RE = /^(?:org\.gradle\.wrapper\.GradleWrapperMain|org\.gradle\.launcher\.GradleMain)$/i;
const GRADLE_WRAPPER_JAR_RE = /(?:^|[/\\;:])gradle-wrapper\.jar(?:$|;|:)/i;
const SPACED_JAVA_PREFIX_RE = /^(?:(?:\/(?:Applications|Library|System|Volumes|opt)\/|\/Users\/[^/\s]+\/(?:Applications|Library)\/)(?:[^/\s\n"'<>|;-](?:[^/\n"'<>|;]*[^/\s\n"'<>|;])?\/)*(?:[A-Za-z0-9._+-]+(?:\s+[A-Za-z0-9._+-]+)*)\.app\/(?:[^/\s]+\/)*(javaw?(?:\.exe)?)|[A-Za-z]:\\(?:[^\\\n"'<>|:]+\\)*(javaw?\.exe))(?:\s+(.*))?$/i;
const MODEL_THINKING_SUFFIX_RE = /:(off|minimal|low|medium|high|xhigh|max)$/i;
const NATIVE_TEARDOWN_CRASH_RE = /(?:libc\+\+abi:\s*terminating(?:\s+due\s+to\s+uncaught\s+exception)?[^\n]*Napi::Error|Napi::Error[^\n]*(?:terminating|abort)|napi_throw|Fatal error in[^\n]*v8)/i;

const JVM_VALUE_FLAG_RE = /^(?:--add-opens|--add-exports|--add-reads|--add-modules|--limit-modules|--module-path|-p|--upgrade-module-path|--patch-module|--enable-native-access)$/i;
function isGradleJavaArgs(args = []) {
  for (let i = 0; i < args.length; i++) {
    const tok = String(args[i] || '');
    if (!tok) continue;
    if (/^-Dorg\.gradle\.appname=gradlew$/i.test(tok)) return true;
    if (tok === '-jar') {
      return GRADLE_WRAPPER_JAR_RE.test(String(args[i + 1] || ''));
    }
    if (tok === '-m' || tok === '--module' || /^--module=/i.test(tok)) {
      return false;
    }
    if (tok === '-cp' || tok === '-classpath' || tok === '--class-path') {
      if (GRADLE_WRAPPER_JAR_RE.test(String(args[i + 1] || ''))) return true;
      i++;
      continue;
    }
    if (/^(?:-cp|-classpath|--class-path)=/i.test(tok)) {
      if (GRADLE_WRAPPER_JAR_RE.test(tok.slice(tok.indexOf('=') + 1))) return true;
      continue;
    }
    if (JVM_VALUE_FLAG_RE.test(tok)) {
      i++;
      continue;
    }
    if (tok.startsWith('-')) continue;
    // First non-flag token is the JVM main class; ignore subsequent application arguments.
    return GRADLE_MAIN_CLASS_RE.test(tok);
  }
  return false;
}
export function resolveEffectiveThinking(model, thinking) {
  if (thinking === 'persistent') return 'persistent';
  const suffix = MODEL_THINKING_SUFFIX_RE.exec(String(model || '').trim())?.[1]?.toLowerCase();
  if (suffix) return suffix;
  return String(thinking || '').trim().toLowerCase();
}
export function resolveEffectiveIdleTimeoutSec({ model, thinking, idleTimeoutSec, explicitIdleTimeout = false, inSilentReasoning = false, highThinkingIdleSec = 480, persistentThinkingIdleSec = 1200 }) {
  if (!inSilentReasoning || explicitIdleTimeout) return idleTimeoutSec;
  const eff = resolveEffectiveThinking(model, thinking);
  if (eff === 'persistent') return Math.max(idleTimeoutSec, persistentThinkingIdleSec);
  if (['high', 'xhigh', 'max'].includes(eff)) return Math.max(idleTimeoutSec, highThinkingIdleSec);
  return idleTimeoutSec;
}
const DAEMON_BUILD_FAMILIES = [
  {
    id: 'gradle',
    matchCmd: (exeBase, args = []) => /^(?:gradlew(?:\.bat)?|gradle(?:\.bat)?)$/i.test(exeBase)
      || (JAVA_BIN_RE.test(exeBase) && isGradleJavaArgs(args)),
    daemonRe: /\b(?:GradleDaemon|KotlinCompileDaemon|javac)\b/i,
  },
  {
    id: 'apple',
    matchCmd: (exeBase, args) => {
      if (/^(?:xcodebuild|fastlane|swift-build|swift-test)$/i.test(exeBase)) return true;
      if (!/^swift$/i.test(exeBase)) return false;
      let idx = 0;
      if (args[idx] && /^\+\S+$/.test(args[idx])) idx++;
      return /^(?:build|test)$/i.test(args[idx] || '');
    },
    daemonRe: /\b(?:SWBBuildService|XCBBuildService|swift-frontend|swiftc|xcodebuild|clang)\b/i,
  },
  {
    id: 'bazel',
    matchCmd: (exeBase) => /^(?:bazel|bazelisk)(?:\.exe)?$/i.test(exeBase),
    daemonRe: /\bbazel\b/i,
  },
];
const SHELL_BIN_RE = /^(?:(?:ba|z|da)?sh)$/i;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const cmdBasename = token => String(token || '').split(/[/\\]/).pop() || '';
function splitShellCommands(raw) {
  const s = String(raw || '').slice(0, 4096);
  const commands = [];
  let tokens = [];
  let cur = '';
  let inToken = false;
  let quote = '';
  let skipRedirectTarget = false;
  const flushToken = () => {
    if (!inToken) return;
    if (skipRedirectTarget) skipRedirectTarget = false;
    else tokens.push(cur);
    cur = '';
    inToken = false;
  };
  const flushCommand = () => {
    flushToken();
    skipRedirectTarget = false;
    if (tokens.length) {
      commands.push(tokens);
      tokens = [];
    }
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < s.length && /["\\$`\n]/.test(s[i + 1])) {
        cur += s[++i];
        inToken = true;
      } else if (ch === quote) {
        quote = '';
      } else {
        cur += ch;
        inToken = true;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < s.length && /[\s"'\\;|&()<>]/.test(s[i + 1])) {
      cur += s[++i];
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken();
      continue;
    }
    if (ch === '&' && s[i + 1] === '>') {
      flushToken();
      i++;
      if (s[i + 1] === '>') i++;
      skipRedirectTarget = true;
      continue;
    }
    if (ch === '>' || ch === '<') {
      if (inToken && /^\d+$/.test(cur)) {
        cur = '';
        inToken = false;
      } else {
        flushToken();
      }
      if ((ch === '>' && (s[i + 1] === '>' || s[i + 1] === '&')) || (ch === '<' && s[i + 1] === '&')) {
        i++;
      } else if (ch === '<' && s[i + 1] === '<') {
        i++;
        if (s[i + 1] === '<') i++;
      }
      skipRedirectTarget = true;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      flushCommand();
      if ((ch === '&' && s[i + 1] === '&') || (ch === '|' && s[i + 1] === '|')) i++;
      continue;
    }
    cur += ch;
    inToken = true;
  }
  flushCommand();
  return commands;
}
function unwrapCommandPrefix(tokens) {
  let i = 0;
  while (i < tokens.length) {
    if (ENV_ASSIGN_RE.test(tokens[i])) { i++; continue; }
    const base = cmdBasename(tokens[i]).toLowerCase();
    if (base === 'env') {
      i++;
      while (i < tokens.length) {
        if (tokens[i] === '--') { i++; break; }
        if (/^-[uCS]$/.test(tokens[i])) { i += 2; continue; }
        if (tokens[i].startsWith('-') || ENV_ASSIGN_RE.test(tokens[i])) { i++; continue; }
        break;
      }
      continue;
    }
    if (base === 'nohup' || base === 'time' || base === 'exec') {
      i++;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (tokens[i] === '--') { i++; break; }
        i++;
      }
      continue;
    }
    if (base === 'command') {
      i++;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (tokens[i] === '--') { i++; break; }
        if (/^-[vV]$/.test(tokens[i])) return [];
        i++;
      }
      continue;
    }
    if (base === 'nice') {
      i++;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (tokens[i] === '--') { i++; break; }
        if (tokens[i] === '-n') { i += 2; continue; }
        i++;
      }
      continue;
    }
    if (base === 'timeout' || base === 'gtimeout') {
      i++;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (tokens[i] === '--') { i++; break; }
        if (/^-[ks]$|^--(?:kill-after|signal)$/.test(tokens[i])) { i += 2; continue; }
        i++;
      }
      if (i < tokens.length && /^\d/.test(tokens[i])) i++;
      continue;
    }
    if (base === 'caffeinate') {
      i++;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (tokens[i] === '--') { i++; break; }
        if (/^-[tw]$/.test(tokens[i])) { i += 2; continue; }
        i++;
      }
      continue;
    }
    if (base === 'stdbuf') {
      i++;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (tokens[i] === '--') { i++; break; }
        if (/^-[ioe]$/.test(tokens[i])) { i += 2; continue; }
        i++;
      }
      continue;
    }
    if (base === 'xcrun') {
      i++;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (tokens[i] === '--') { i++; break; }
        if (/^-(?:-sdk|-toolchain)$/.test(tokens[i])) { i += 2; continue; }
        if (/^-(?:f|-find|-show-sdk-\S+)$/.test(tokens[i])) return [];
        i++;
      }
      continue;
    }
    if ((base === 'bundle' || base === 'bundler') && tokens[i + 1]?.toLowerCase() === 'exec') {
      i += 2;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (tokens[i] === '--') { i++; break; }
        if (tokens[i] === '--gemfile') { i += 2; continue; }
        i++;
      }
      continue;
    }
    if (base === 'sudo') {
      i++;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (tokens[i] === '--') { i++; break; }
        if (/^-[ugpCh]$/.test(tokens[i])) { i += 2; continue; }
        i++;
      }
      continue;
    }
    break;
  }
  return tokens.slice(i);
}
function expandCommandTokens(tokens, depth = 0) {
  const unwrapped = unwrapCommandPrefix(tokens);
  if (!unwrapped.length) return [];
  const base = cmdBasename(unwrapped[0]);
  if (depth < 2 && SHELL_BIN_RE.test(base)) {
    let cIdx = -1;
    let scriptIdx = -1;
    for (let j = 1; j < unwrapped.length; j++) {
      const tok = unwrapped[j];
      if (tok === '--') {
        if (j + 1 < unwrapped.length) scriptIdx = j + 1;
        break;
      }
      if (tok === '-o' || tok === '+o') { j++; continue; }
      if (!tok.startsWith('-')) { scriptIdx = j; break; }
      if (/^-[a-z]*c[a-z]*$/i.test(tok)) { cIdx = j; break; }
    }
    if (cIdx >= 0 && cIdx + 1 < unwrapped.length) {
      const rest = unwrapped.slice(cIdx + 1);
      if (rest.length === 1 || /[\s;&|()<>]/.test(rest[0])) {
        return splitShellCommands(rest[0]).flatMap(seg => expandCommandTokens(seg, depth + 1));
      }
      return expandCommandTokens(rest, depth + 1);
    }
    if (scriptIdx > 0 && /^gradlew(?:\.bat)?$/i.test(cmdBasename(unwrapped[scriptIdx]))) {
      return [unwrapped.slice(scriptIdx)];
    }
  }
  return [unwrapped];
}
function matchTokenCommand(cmd, matched) {
  const exeBase = cmdBasename(cmd[0]);
  if (!exeBase) return;
  const args = cmd.slice(1);
  for (const fam of DAEMON_BUILD_FAMILIES) {
    if (!matched.has(fam) && fam.matchCmd(exeBase, args)) matched.add(fam);
  }
}
export function matchDaemonBuildFamilies(shellCommands = [], { processArgs = [], processEntries = [] } = {}) {
  const matched = new Set();
  for (const raw of shellCommands) {
    if (!raw) continue;
    for (const seg of splitShellCommands(raw)) {
      for (const cmd of expandCommandTokens(seg, 0)) {
        matchTokenCommand(cmd, matched);
      }
    }
  }
  const inspectList = processEntries.length
    ? processEntries.map(e => ({ execPath: String(e?.execPath || '').trim(), raw: String(e?.fullArgs || e?.args || '').trim().slice(0, 4096) }))
    : processArgs.map(raw => ({ execPath: '', raw: String(raw || '').trim().slice(0, 4096) }));
  for (const { execPath, raw: trimmed } of inspectList) {
    if (!trimmed && !execPath) continue;
    // Process args from `ps` have shell quotes stripped: only parse shell syntax when the
    // unwrapped executable itself is a shell; otherwise treat operators like `|` or `;` as literal args.
    // Prefer kernel-provided execPath when present so spaced paths (e.g. Android Studio.app) never lose argv[0] boundaries.
    let roughTokens;
    if (execPath) {
      let rest = '';
      if (trimmed === execPath) rest = '';
      else if (trimmed.startsWith(execPath) && /^\s/.test(trimmed.slice(execPath.length))) rest = trimmed.slice(execPath.length).trim();
      else {
        const spacedJava = SPACED_JAVA_PREFIX_RE.exec(trimmed);
        if (spacedJava) rest = (spacedJava[3] || '').trim();
        else {
          const firstSpace = trimmed.search(/\s/);
          rest = firstSpace >= 0 ? trimmed.slice(firstSpace + 1).trim() : '';
        }
      }
      roughTokens = [execPath, ...(rest ? rest.split(/\s+/) : [])];
    } else {
      const spacedJava = SPACED_JAVA_PREFIX_RE.exec(trimmed);
      roughTokens = spacedJava
        ? [spacedJava[1] || spacedJava[2], ...((spacedJava[3] || '').trim() ? spacedJava[3].trim().split(/\s+/) : [])]
        : trimmed.split(/\s+/);
    }
    const roughUnwrapped = unwrapCommandPrefix(roughTokens);
    if (!roughUnwrapped.length) continue;
    if (SHELL_BIN_RE.test(cmdBasename(roughUnwrapped[0]))) {
      for (const seg of splitShellCommands(trimmed)) {
        for (const cmd of expandCommandTokens(seg, 0)) {
          matchTokenCommand(cmd, matched);
        }
      }
    } else {
      matchTokenCommand(roughUnwrapped, matched);
    }
  }
  return [...matched];
}
export function evaluateWatchdogSample({ activeToolCommands = [], tree, idleSec, idleTimeoutSec, minBuildGraceSec = 600 }) {
  const childCount = tree?.childCount || 0;
  const childrenArgs = tree?.childrenArgs || [];
  const childrenInspect = Array.isArray(tree?.childrenInspect) ? tree.childrenInspect : [];
  const matchedFamilies = childCount > 0
    ? matchDaemonBuildFamilies(activeToolCommands, childrenInspect.length ? { processEntries: childrenInspect } : { processArgs: childrenArgs })
    : [];
  const hasBuildCommand = matchedFamilies.length > 0;
  const hasRemoteCommand = childCount > 0 && childrenArgs.some(s => REMOTE_CMD_RE.test(String(s).trim()));
  const matchedDaemons = hasBuildCommand
    ? (tree?.externalBuildDaemons || [])
        .filter(d => matchedFamilies.some(f => f.daemonRe.test(String(d?.command || ''))))
        .slice(0, 4)
    : [];
  const hasMatchingExternalDaemon = matchedDaemons.length > 0;
  const graceSec = Math.max(idleTimeoutSec * 2, minBuildGraceSec);
  const daemonGraceSec = graceSec * 2;
  const busyBuild = hasBuildCommand && (
    (hasMatchingExternalDaemon && idleSec < daemonGraceSec)
    || idleSec < graceSec
  );
  const busyRemote = hasRemoteCommand && idleSec < graceSec;
  const busyTree = (tree?.descendantCpu || 0) >= 0.5 || (childCount > 0 && (tree?.totalCpu || 0) >= 0.5);
  const isBusy = busyTree || busyBuild || busyRemote;
  return {
    matchedFamilies,
    matchedDaemons,
    hasBuildCommand,
    hasRemoteCommand,
    hasMatchingExternalDaemon,
    graceSec,
    daemonGraceSec,
    busyBuild,
    busyRemote,
    busyTree,
    isBusy,
  };
}
const REMOTE_CMD_RE = /^(?:(?:\/[^\s]*\/)?(?:(?:ba|z|da)?sh\s+-[a-z]*c\s+['"]?(?:env\s+\S+=\S+\s+)*)?)?(?:\/[^\s]*\/)?(ssh|scp|rsync)(?:\s|$)/i;
const normalizeModelId = m => String(m ?? '').trim().toLowerCase().replace(/:(?:off|minimal|low|medium|high|xhigh|max)$/, '');
const MID_RUN_FALLBACK_PROMPT = 'The previous model stopped mid-run due to a provider or quota error. Continue from the existing session context without repeating completed steps, and finish the task according to the original instructions.';
const MID_RUN_RETRY_PROMPT = 'The previous turn stopped due to a transient network or upstream error. Continue from the existing session context without repeating completed steps, and finish the task according to the original instructions.';

function readBoundedTail(path, maxBytes = 16384, maxChars = 1500) {
  if (!path) return '';
  let fd;
  try {
    fd = openSync(path, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) return '';
    const len = Math.min(st.size, maxBytes);
    const start = Math.max(0, st.size - len);
    const buf = Buffer.alloc(len);
    const bytesRead = readSync(fd, buf, 0, len, start);
    if (bytesRead <= 0) return '';
    let text = buf.subarray(0, bytesRead).toString('utf8').replace(/\r\n?/g, '\n').trim();
    if (!text) return '';
    if (start > 0) text = text.replace(/^\uFFFD+/, '').trimStart();
    if (text.length > maxChars) {
      let tail = text.slice(-(maxChars - 1));
      // Avoid slicing in the middle of a UTF-16 surrogate pair (e.g. 4-byte emoji).
      if (tail.length && tail.charCodeAt(0) >= 0xDC00 && tail.charCodeAt(0) <= 0xDFFF) {
        tail = tail.slice(1);
      }
      return `…${tail.trimStart()}`;
    }
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

export async function spawnDetachedRun(params, { stateDir, piBin, cliPath = cli, errTempDir = tmpdir() } = {}) {
  const env = { ...process.env };
  if (piBin) env.AGY_PI_BIN = piBin;
  let errLogPath = null;
  let errFd = null;
  try {
    const candidate = join(errTempDir, `agy-pi-owner-err-${randomUUID()}.log`);
    errFd = openSync(candidate, 'wx', 0o600);
    errLogPath = candidate;
  } catch {}
  let owner;
  try {
    owner = fork(cliPath, ['--own-run'], {
      detached: true,
      stdio: ['ignore', 'ignore', errFd ?? 'ignore', 'ipc'],
      env,
    });
  } catch (e) {
    if (errFd !== null) { try { closeSync(errFd); } catch {} errFd = null; }
    if (errLogPath) { try { rmSync(errLogPath, { force: true }); } catch {} }
    if (e && typeof e === 'object' && !e.status) e.status = 500;
    throw e;
  } finally {
    if (errFd !== null) { try { closeSync(errFd); } catch {} errFd = null; }
  }
  return new Promise((ok, no) => {
    let settled = false;
    let exitTimer = null;
    let ipcTimer = null;
    let exitInfo = null;
    let closeCleanupScheduled = false;
    const tryUnlinkErrLog = () => {
      if (!errLogPath) return true;
      try {
        rmSync(errLogPath, { force: true });
        if (!existsSync(errLogPath)) { errLogPath = null; return true; }
      } catch {}
      return false;
    };
    const cleanupErrLog = () => {
      if (!tryUnlinkErrLog() && errLogPath && !closeCleanupScheduled) {
        closeCleanupScheduled = true;
        owner.once('exit', () => { tryUnlinkErrLog(); });
        owner.once('close', () => { tryUnlinkErrLog(); });
      }
    };
    const readErrAndCleanup = () => {
      const detail = readBoundedTail(errLogPath);
      cleanupErrLog();
      return detail;
    };
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(exitTimer);
      clearTimeout(ipcTimer);
      cleanupErrLog();
      if (owner.connected) { try { owner.disconnect(); } catch {} }
      owner.unref();
      err ? no(err) : ok(val);
    };
    const failExit = () => {
      if (settled || !exitInfo) return;
      const exitDesc = exitInfo.code !== null && exitInfo.code !== undefined
        ? String(exitInfo.code)
        : (exitInfo.signal ? `signal ${exitInfo.signal}` : 'unknown');
      const detail = readErrAndCleanup();
      const msg = detail
        ? `Detached run owner exited before start: ${exitDesc}\n${detail}`
        : `Detached run owner exited before start: ${exitDesc}`;
      finish(Object.assign(new Error(msg), { status: 500 }));
    };
    const scheduleIpcError = (prefix, err, delayMs = 300) => {
      if (settled || ipcTimer) return;
      ipcTimer = setTimeout(() => {
        if (settled) return;
        if (exitInfo) { failExit(); return; }
        const detail = readErrAndCleanup();
        const base = prefix ? (err?.message ? `${prefix}: ${err.message}` : prefix) : (err?.message || 'Detached run owner IPC error');
        const msg = detail ? `${base}\n${detail}` : base;
        finish(Object.assign(new Error(msg), { status: 500 }));
      }, delayMs);
      ipcTimer.unref?.();
    };
    owner.once('error', e => {
      if (settled) return;
      if (!owner.pid) {
        const detail = readErrAndCleanup();
        const msg = detail ? `${e.message}\n${detail}` : e.message;
        finish(Object.assign(new Error(msg), { status: 500 }));
        return;
      }
      scheduleIpcError('', e);
    });
    owner.once('message', reply => {
      if (reply?.error) {
        const status = Number.isInteger(reply.status) ? reply.status : 500;
        finish(Object.assign(new Error(reply.error), { status }));
      } else if (reply?.data) {
        finish(null, reply.data);
      } else {
        finish(Object.assign(new Error('Detached run owner sent invalid startup reply'), { status: 500 }));
      }
    });
    owner.once('disconnect', () => {
      if (settled) return;
      if (exitInfo) { failExit(); return; }
      // IPC closed before receiving a startup reply while owner may still be alive (or exiting);
      // allow any imminent exit/close to surface exit code first, otherwise fail boundedly without hanging.
      scheduleIpcError('Detached run owner disconnected before start', null, 150);
    });
    owner.once('exit', (code, signal) => {
      if (settled) return;
      exitInfo = { code, signal };
      if (!owner.connected) {
        failExit();
        return;
      }
      // Give any already-flushed IPC message a brief window to arrive before rejecting on exit.
      exitTimer = setTimeout(failExit, 150);
      exitTimer.unref?.();
    });
    owner.once('close', (code, signal) => {
      if (settled) return;
      exitInfo ??= { code, signal };
      failExit();
    });
    try {
      owner.send({ params, stateDir, piBin }, err => {
        if (err) scheduleIpcError('Detached run owner IPC send failed', err);
      });
    } catch (err) {
      scheduleIpcError('Detached run owner IPC send failed', err);
    }
  });
}
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = ms => { if (ms > 0) Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms); };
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
function formatIdDiffHint(input, match) {
  const a = String(input ?? ''), b = String(match ?? '');
  let pos = 0;
  while (pos < a.length && pos < b.length && a[pos] === b[pos]) pos++;
  if (pos >= a.length && pos >= b.length) return '';
  const start = Math.max(0, pos - 3);
  const lead = start > 0 ? '…' : '';
  const aSeg = lead + a.slice(start, pos + 9) + (a.length > pos + 9 ? '…' : '');
  const bSeg = lead + b.slice(start, pos + 9) + (b.length > pos + 9 ? '…' : '');
  return `diff at char ${pos + 1}: "${aSeg}" vs "${bSeg}"; `;
}
export class PiRunManager extends EventEmitter {
  jobs = new Map();
  #reconciling = new Map();
  pendingReconciliations = new Set();
  constructor({ stateDir = getSharedStateDir(), roleRegistry, piBin = process.env.AGY_PI_BIN || 'pi', watchdogIntervalMs = 5000, killGraceMs = 2000, lockGuardTimeoutMs = 2000, settledExitGraceSec = 60, minBuildGraceSec = 600, highThinkingIdleSec = 480, persistentThinkingIdleSec = 1200, retryStallThreshold = 3, maxTransientRetries = 2, persistentMaxTransientRetries = 4, maxTotalTransientRetries = null, transientRetryDelayMs = 15000, streamFinishGraceSec = 120, streamFinishGraceRatio = 0.25, streamDeltaStaleSec = 15, minHardTimeoutForStreamGraceSec = 30, autoPrune = true, readOnly = false, maxHistoryRuns = Infinity, maxEventsBytes = 250 * 1024 * 1024, preserveRecentEventsMs = 15 * 60 * 1000, detachedRuns = false, inspectTree = inspectProcessTree, killTree = killProcessTree } = {}) {
    super(); Object.assign(this, { stateDir:resolve(stateDir), roleRegistry:roleRegistry ?? new RoleRegistry(stateDir), piBin, watchdogIntervalMs, killGraceMs, lockGuardTimeoutMs, settledExitGraceSec, minBuildGraceSec, highThinkingIdleSec, persistentThinkingIdleSec, retryStallThreshold, maxTransientRetries, persistentMaxTransientRetries, maxTotalTransientRetries, transientRetryDelayMs, streamFinishGraceSec, streamFinishGraceRatio, streamDeltaStaleSec, minHardTimeoutForStreamGraceSec, autoPrune, readOnly, maxHistoryRuns, maxEventsBytes, preserveRecentEventsMs, detachedRuns, inspectTree, killTree });
    this.dir = join(this.stateDir,'runs');
    if (!this.readOnly) {
      mkdirSync(this.dir,{ recursive:true, mode:0o700 });
      this.listRuns({ limit:Infinity }); // Reconcile abandoned owners before accepting work.
      if (this.autoPrune) { try { this.pruneHistory(); } catch {} }
    }
  }
  #path(id) {
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) throw invalid('Invalid runId');
    return join(this.dir,id);
  }
  #normalizeLoadedRun(id, r) {
    if (!r || typeof r !== 'object') return r;
    if (Array.isArray(r.timeline)) {
      r.timeline = r.timeline.filter(ev => ev && typeof ev === 'object');
    } else if ('timeline' in r) {
      r.timeline = [];
    }
    if (active(r) || !r.eventsPath) return r;
    const canonicalEv = join(this.#path(id), 'events.jsonl');
    const st = statSync(canonicalEv, { throwIfNoEntry: false });
    if (!st?.isFile()) {
      return { ...r, eventsPath: null, eventsPruned: true };
    }
    return r;
  }
  async waitForReconciliations() {
    while (this.pendingReconciliations.size) {
      await Promise.allSettled([...this.pendingReconciliations]);
    }
  }
  getRun(id) {
    const local = this.jobs.get(id); if (local) return structuredClone(local.run);
    const inFlight = this.#reconciling.get(id); if (inFlight) return structuredClone(inFlight);
    const dirPath = this.#path(id);
    const path = join(dirPath,'meta.json'), raw = optional(path); if (!raw) return null;
    let r;
    try { r = JSON.parse(raw); } catch { return null; }
    if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
    if (active(r) && !pidAlive(r.ownerPid ?? r.pid)) {
      // Re-read metadata after observing owner exit so we never clobber a concurrent clean completion.
      try {
        const freshRaw = optional(path);
        const fresh = freshRaw ? JSON.parse(freshRaw) : null;
        if (fresh && typeof fresh === 'object' && !Array.isArray(fresh) && !active(fresh)) {
          return this.#normalizeLoadedRun(id, fresh);
        }
      } catch {}
      const endedAt = Date.now();
      const startedAt = Number.isFinite(r.startedAt) ? r.startedAt : 0;
      const durationMs = startedAt ? Math.max(0, endedAt - startedAt) : (Number.isFinite(r.elapsedMs) ? r.elapsedMs : 0);
      const reason = 'Previous bridge process exited';
      const safeTimeline = Array.isArray(r.timeline) ? r.timeline.filter(ev => ev && typeof ev === 'object') : [];
      const deadRetryReset = { retrying: false, retrySinceAt: 0 };
      if (this.readOnly) {
        Object.assign(r, {
          status: 'failed', health: 'ended', endedAt, durationMs, error: reason,
          ...deadRetryReset, timeline: safeTimeline,
        });
        return this.#normalizeLoadedRun(id, r);
      }
      const finalizeOnDisk = () => {
        const resultPath = join(dirPath, 'result.md');
        let resultState = 'missing';
        let existingResult = '';
        try {
          const st = statSync(resultPath, { throwIfNoEntry: false });
          if (st) {
            if (!st.isFile()) {
              resultState = 'unreadable';
            } else {
              existingResult = readFileSync(resultPath, 'utf8');
              resultState = existingResult.trim() ? 'nonempty' : 'empty';
            }
          }
        } catch {
          resultState = 'unreadable';
        }
        let resultText = existingResult.trim();
        if (resultState !== 'nonempty') {
          const safePartial = typeof r.partialText === 'string' ? r.partialText.trim() : '';
          const safeSummary = typeof r.summary === 'string' ? r.summary.trim() : '';
          const lastMsg = safeTimeline.findLast?.(ev => ev.type === 'assistant_message' && typeof ev.detail === 'string' && ev.detail.trim())?.detail?.trim() || '';
          const recoveredLastText = safePartial || safeSummary || lastMsg;
          resultText = buildInterruptedResult({
            run: { ...r, runId: typeof r.runId === 'string' ? r.runId : id, status: 'failed', durationMs },
            reason,
            lastAssistantText: recoveredLastText,
            lastProgress: typeof r.lastProgress === 'string' ? r.lastProgress : '',
            timeline: safeTimeline,
            stderrTail: typeof r.stderrTail === 'string' ? r.stderrTail : '',
          });
          if (resultState === 'missing' || resultState === 'empty') {
            try {
              writeFileSync(resultPath, resultText, resultState === 'missing' ? { flag: 'wx' } : undefined);
            } catch {}
          }
        }
        Object.assign(r, {
          status: 'failed', health: 'ended', endedAt, durationMs, error: reason,
          ...deadRetryReset, timeline: safeTimeline,
          excerpt: (typeof r.excerpt === 'string' && r.excerpt) ? r.excerpt : truncateText(resultText, 2500),
        });
        writeJson(path, r);
      };
      const deadRunId = r.runId || id;
      const targetPid = (r.pid && r.pid !== r.ownerPid && pidAlive(r.pid)) ? r.pid : 0;
      const shouldKill = Boolean(targetPid || (Number.isInteger(r.pid) && r.pid > 0 && deadRunId));
      if (shouldKill) {
        const reclaimingLocks = [];
        let busyElsewhere = false;
        for (const [prefix, key] of [['device', r.deviceSerial], ['session', r.sessionId]]) {
          const res = this.#markLockReclaiming(prefix, key, deadRunId);
          if (res.status === 'busy') { busyElsewhere = true; break; }
          if (res.status === 'acquired') reclaimingLocks.push(res);
        }
        if (busyElsewhere) {
          for (const { lockPath, tokenId } of reclaimingLocks) {
            this.#releaseOwnedLock(lockPath, tokenId);
          }
          const view = this.#normalizeLoadedRun(id, {
            ...r, status: 'failed', health: 'ended', endedAt, durationMs, error: reason,
            ...deadRetryReset, timeline: safeTimeline,
            excerpt: (typeof r.excerpt === 'string' && r.excerpt) ? r.excerpt : reason,
          });
          return view;
        }
        // Keep meta.json as active on disk until killTree completes so an interrupted
        // reclaimer leaves the run recoverable for the next bridge process.
        const view = this.#normalizeLoadedRun(id, {
          ...r, status: 'failed', health: 'ended', endedAt, durationMs, error: reason,
          ...deadRetryReset, timeline: safeTimeline,
          excerpt: (typeof r.excerpt === 'string' && r.excerpt) ? r.excerpt : reason,
        });
        this.#reconciling.set(id, view);
        const task = Promise.resolve(this.killTree(targetPid, targetPid, { graceMs: this.killGraceMs, runId: deadRunId, verifyPidOwner: true }))
          .catch(() => {})
          .finally(() => {
            try {
              if (existsSync(dirPath)) finalizeOnDisk();
            } catch {}
            for (const { lockPath, tokenId } of reclaimingLocks) {
              this.#releaseOwnedLock(lockPath, tokenId);
            }
            this.#reconciling.delete(id);
          });
        this.pendingReconciliations.add(task);
        void task.finally(() => { this.pendingReconciliations.delete(task); });
        return structuredClone(view);
      }
      this.#releaseLockForRun('device', r.deviceSerial, deadRunId);
      this.#releaseLockForRun('session', r.sessionId, deadRunId);
      finalizeOnDisk();
    }
    return this.#normalizeLoadedRun(id, r);
  }
  getRunDetail(id) {
    const run = this.getRun(id); if (!run) return null;
    const dirPath = this.#path(id);
    const safeRead = p => { try { return optional(p); } catch { return null; } };
    return { ...run, timeline:Array.isArray(run.timeline) ? run.timeline : [], resultText:safeRead(join(dirPath,'result.md')), promptText:safeRead(join(dirPath,'prompt.md')) };
  }
  suggestRunIds(id, { limit = 3 } = {}) {
    const raw = typeof id === 'string' ? id.trim().toLowerCase() : '';
    if (raw.length < 8 || !/^[0-9a-z_-]{8}/.test(raw)) return [];
    const prefix = raw.slice(0, 8);
    const seen = new Set();
    const candidates = [];
    const consider = name => {
      if (typeof name !== 'string' || !/^[\w-]+$/.test(name) || seen.has(name)) return;
      const lower = name.toLowerCase();
      if (!lower.startsWith(prefix)) return;
      seen.add(name);
      let lcp = 8;
      while (lcp < raw.length && lcp < lower.length && raw[lcp] === lower[lcp]) lcp++;
      candidates.push({ id: name, lcp });
    };
    for (const activeId of this.jobs.keys()) consider(activeId);
    try {
      for (const e of readdirSync(this.dir, { withFileTypes: true })) {
        if (!e.isDirectory() || !/^[\w-]+$/.test(e.name)) continue;
        if (!e.name.toLowerCase().startsWith(prefix)) continue;
        if (existsSync(join(this.dir, e.name, 'meta.json'))) consider(e.name);
      }
    } catch {}
    return candidates
      .sort((a, b) => b.lcp - a.lcp || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map(c => c.id);
  }
  unknownRunMessage(id, label = 'Unknown run') {
    const base = `${label}: ${id}`;
    const suggestions = this.suggestRunIds(id);
    if (!suggestions.length) return base;
    const diff = suggestions.length === 1 ? formatIdDiffHint(id, suggestions[0]) : '';
    return `${base} (${diff}did you mean: ${suggestions.join(', ')}?)`;
  }
  listRuns({ limit = 30 } = {}) {
    if (!existsSync(this.dir)) return [];
    const runs = [];
    for (const e of readdirSync(this.dir,{ withFileTypes:true })) {
      if (!e.isDirectory() || !/^[\w-]+$/.test(e.name)) continue;
      try {
        const r = this.getRun(e.name);
        if (r) runs.push(r);
      } catch {}
    }
    return runs.sort((a,b) => (b.startedAt || 0)-(a.startedAt || 0)).slice(0,limit);
  }
  #lockPath(prefix, key) {
    return join(this.stateDir, `${prefix}-${createHash('sha256').update(String(key)).digest('hex')}`);
  }
  #withLockGuard(lockPath, fn) {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const guardDir = `${lockPath}.guard`;
    const recoverDir = `${lockPath}.guard.recover`;
    const pidFile = join(guardDir, 'pid');
    const token = `${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + this.lockGuardTimeoutMs;
    const inspectGuard = () => {
      let st;
      try { st = lstatSync(guardDir); } catch (e) { return e.code === 'ENOENT' ? 'missing' : 'unrecoverable'; }
      if (!st.isDirectory()) return 'unrecoverable';
      try {
        const raw = readFileSync(pidFile, 'utf8').trim();
        const ownerPid = Number(raw.split(':')[0]);
        if (Number.isInteger(ownerPid) && ownerPid > 0) {
          return pidAlive(ownerPid) ? 'live' : 'stale';
        }
        return Date.now() - st.mtimeMs > 5000 ? 'stale' : 'live';
      } catch (e) {
        if (e.code === 'ENOENT') return Date.now() - st.mtimeMs > 5000 ? 'stale' : 'live';
        return 'unrecoverable';
      }
    };
    const claimGuard = () => {
      mkdirSync(guardDir, { mode: 0o700 });
      try {
        writeFileSync(pidFile, token, { mode: 0o600 });
      } catch (we) {
        try { rmdirSync(guardDir); } catch {}
        throw we;
      }
    };
    let acquired = false;
    while (true) {
      try {
        claimGuard();
        acquired = true;
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const guardState = inspectGuard();
        if (guardState === 'unrecoverable') {
          throw Object.assign(new Error('Lock guard is corrupted or unreadable'), { status: 409 });
        }
        if (guardState === 'stale') {
          let gotRecover = false;
          try {
            mkdirSync(recoverDir, { mode: 0o700 });
            gotRecover = true;
          } catch (re) {
            if (re.code !== 'EEXIST') throw re;
          }
          if (gotRecover) {
            try {
              // Re-verify staleness inside the exclusive recovery guard, then swap
              // directly into our live guard before releasing recoverDir (no TOCTOU window).
              if (inspectGuard() === 'stale') {
                rmSync(guardDir, { recursive: true, force: true });
                claimGuard();
                acquired = true;
              }
            } catch {}
            finally {
              try { rmdirSync(recoverDir); } catch {}
            }
            if (acquired) break;
          }
        }
        if (Date.now() >= deadline) {
          throw Object.assign(new Error('Lock is busy; retry shortly'), { status: 409 });
        }
        sleepSync(10);
      }
    }
    try {
      return fn();
    } finally {
      if (acquired) {
        try {
          const cur = readFileSync(pidFile, 'utf8').trim();
          if (cur === token) {
            rmSync(pidFile, { force: true });
            rmdirSync(guardDir);
          }
        } catch {}
      }
    }
  }
  #readLockHolder(lockPath) {
    let raw;
    try {
      raw = readFileSync(lockPath, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return { state: 'missing', holder: null };
      return { state: 'unreadable', holder: null };
    }
    try {
      const holder = JSON.parse(raw);
      if (holder && typeof holder === 'object' && !Array.isArray(holder) && Number.isInteger(holder.pid) && holder.pid > 0 && typeof holder.runId === 'string' && holder.runId) {
        return { state: 'ok', holder };
      }
      return { state: 'unreadable', holder: null };
    } catch {
      return { state: 'unreadable', holder: null };
    }
  }
  #readActiveLockHolder(prefix, key) {
    if (typeof key !== 'string' || !key) return null;
    const lockPath = this.#lockPath(prefix, key);
    const { state, holder } = this.#readLockHolder(lockPath);
    if (state === 'unreadable') return { pid: -1, runId: 'unreadable lock' };
    if (state === 'ok' && pidAlive(holder.pid)) return holder;
    return null;
  }
  #releaseOwnedLock(lockPath, expectedRunId) {
    if (!lockPath || !expectedRunId) return;
    try {
      this.#withLockGuard(lockPath, () => {
        const { state, holder } = this.#readLockHolder(lockPath);
        if (state === 'ok' && holder.runId === expectedRunId) {
          rmSync(lockPath, { force: true });
        }
      });
    } catch {}
  }
  #releaseLockForRun(prefix, key, runId) {
    if (typeof key !== 'string' || !key) return;
    this.#releaseOwnedLock(this.#lockPath(prefix, key), runId);
  }
  #markLockReclaiming(prefix, key, deadRunId) {
    if (typeof key !== 'string' || !key || !deadRunId) return { status: 'none' };
    const lockPath = this.#lockPath(prefix, key);
    const tokenPrefix = `reclaiming:${deadRunId}:`;
    const tokenId = `${tokenPrefix}${randomUUID()}`;
    try {
      return this.#withLockGuard(lockPath, () => {
        const { state, holder } = this.#readLockHolder(lockPath);
        if (state !== 'ok') return { status: 'none' };
        if (holder.runId.startsWith(tokenPrefix)) {
          if (pidAlive(holder.pid)) return { status: 'busy' };
          writeJson(lockPath, { pid: process.pid, runId: tokenId });
          return { status: 'acquired', lockPath, tokenId };
        }
        if (holder.runId !== deadRunId) return { status: 'none' };
        writeJson(lockPath, { pid: process.pid, runId: tokenId });
        return { status: 'acquired', lockPath, tokenId };
      });
    } catch {
      return { status: 'none' };
    }
  }
  #acquireLock(job, prefix, key, conflictMessage) {
    if (typeof key !== 'string' || !key) return null;
    const lockPath = this.#lockPath(prefix, key);
    const owner = join(job.dir, 'owner.json');
    if (!existsSync(owner)) writeJson(owner, { pid: process.pid, runId: job.run.runId });
    return this.#withLockGuard(lockPath, () => {
      const { state, holder } = this.#readLockHolder(lockPath);
      if (state === 'unreadable') {
        throw Object.assign(new Error(conflictMessage({ runId: 'unreadable lock' })), { status: 409 });
      }
      if (state === 'ok') {
        if (pidAlive(holder.pid)) {
          throw Object.assign(new Error(conflictMessage(holder)), { status: 409 });
        }
        rmSync(lockPath, { force: true });
      }
      linkSync(owner, lockPath);
      job.locks.push(lockPath);
      return lockPath;
    });
  }
  #releaseJobLocks(job) {
    if (!Array.isArray(job?.locks)) return;
    const runId = job.run?.runId;
    for (const lockPath of job.locks) {
      this.#releaseOwnedLock(lockPath, runId);
    }
    job.locks.length = 0;
    job.sessionLock = null;
  }
  #reserve(job) {
    job.locks = [];
    this.#acquireLock(job, 'device', job.run.deviceSerial, h => `Device ${job.run.deviceSerial} is reserved by ${h.runId}`);
    job.sessionLock = this.#acquireLock(job, 'session', job.session, h => `Session ${job.session} is active in run ${h.runId}; wait or cancel before resuming`);
  }
  validateRunParams(p) {
    let resolved = p;
    if (p.resumeRunId) {
      const prev = this.getRun(p.resumeRunId);
      if (!prev) throw invalid(this.unknownRunMessage(p.resumeRunId, 'Unknown resumeRunId'));
      if (active(prev)) throw Object.assign(new Error(`Run ${prev.runId} is still active; wait or cancel before resuming`), { status: 409 });
      if (!prev.sessionId) throw invalid(`Run ${prev.runId} has no persistent sessionId to resume (pass sessionId on the initial run or set sessionMode="persistent" on the role)`);
      if (p.cwd && resolve(p.cwd) !== resolve(prev.cwd)) throw invalid(`Cannot change cwd when resuming ${prev.runId}; Pi scopes sessions to ${prev.cwd}`);
      const normalizedServers = p.allowedMcpServers !== undefined ? normalizeMcpServerList(p.allowedMcpServers) : undefined;
      const explicitServers = Boolean(normalizedServers?.length);
      resolved = {
        ...p,
        role: p.role ?? prev.role,
        cwd: p.cwd ?? prev.cwd,
        sessionId: p.sessionId ?? prev.sessionId,
        deviceSerial: p.deviceSerial ?? prev.deviceSerial ?? undefined,
        model: p.model ?? prev.fallbackUsed ?? prev.model,
        thinking: p.thinking ?? (prev.thinking === 'persistent' ? undefined : prev.thinking),
        label: p.label ?? prev.label,
        allowMcp: p.allowMcp !== undefined ? p.allowMcp : (explicitServers ? true : prev.allowMcp),
        allowedMcpServers: normalizedServers !== undefined ? normalizedServers : (p.allowMcp === false ? [] : prev.allowedMcpServers),
      };
    }
    const role = this.roleRegistry.get(resolved.role); if (!role) throw invalid(`Unknown role: ${resolved.role}`);
    if (!resolved.cwd || !statSync(resolved.cwd,{throwIfNoEntry:false})?.isDirectory()) throw invalid('cwd must be an existing directory');
    if (typeof resolved.prompt !== 'string' || !resolved.prompt.trim()) throw invalid('prompt is required');
    if (role.requireDeviceSerial && !resolved.deviceSerial) throw invalid(`${role.id} requires deviceSerial`);
    if (resolved.mode && !['auto','async','sync'].includes(resolved.mode)) throw invalid('Invalid mode');
    const thinking = resolved.thinking ?? role.thinking;
    if (thinking === 'persistent') {
      const model = resolved.model ?? role.model;
      if (model && normalizeModelId(model) !== 'openai/gpt-6.3-astra') {
        throw invalid('Persistent thinking requires openai/gpt-6.3-astra and Pi --persistent support');
      }
      // This is a per-dispatch override, not a role default or Pi thinking level.
      resolved = { ...resolved, model: 'openai/gpt-6.3-astra' };
    } else if (!thinkingLevels.includes(thinking)) throw invalid('Invalid thinking');
    if (typeof resolved.sessionId === 'string' && resolved.sessionId) {
      const holder = this.#readActiveLockHolder('session', resolved.sessionId);
      if (holder) throw Object.assign(new Error(`Session ${resolved.sessionId} is active in run ${holder.runId}; wait or cancel before resuming`), { status: 409 });
    }
    const mcp = resolveMcpPolicy(role, resolved);
    const limits = Object.fromEntries(['idleTimeoutSec','softTimeoutSec','hardTimeoutSec'].map(k => [k,seconds(resolved[k] ?? role[k],k)]));
    if (thinking === 'persistent') {
      if (resolved.idleTimeoutSec == null) limits.idleTimeoutSec = Math.max(limits.idleTimeoutSec, persistentCheckSec);
      if (resolved.hardTimeoutSec == null) limits.hardTimeoutSec = Math.max(limits.hardTimeoutSec, 24 * 60 * 60);
    }
    const explicitIdleTimeout = resolved.idleTimeoutSec != null;
    return { params: resolved, role, thinking, limits, explicitIdleTimeout, mcp };
  }
  startRun(p) {
    const { params, role, thinking, limits, explicitIdleTimeout, mcp } = this.validateRunParams(p);
    p = params;
    const id = randomUUID(), dir = this.#path(id), now = Date.now();
    const prompt = [p.prompt,p.whitelist?.length && `File whitelist:\n${[].concat(p.whitelist).join('\n')}`,p.deviceSerial && `Use only device ${p.deviceSerial}; do not erase or modify other devices.`,role.contractHint].filter(Boolean).join('\n\n');
    const session = p.sessionId || (role.sessionMode === 'persistent' ? randomUUID() : null);
    const mcpHint = mcp.allowMcp
      ? (role.readOnly
        ? (mcp.allowedMcpServers.length
          ? `Read-only MCP access is enabled (prompt scope: ${mcp.allowedMcpServers.join(', ')}). Use MCP strictly for read-only inspection on those servers; do not call other MCP servers, mutating MCP tools, or modify repository files.`
          : 'Read-only MCP access is enabled for inspection only. Do not call mutating MCP tools or modify repository files.')
        : (mcp.allowedMcpServers.length
          ? `Preferred MCP server scope for this run: ${mcp.allowedMcpServers.join(', ')}. Avoid calling other MCP servers unless strictly required.`
          : ''))
      : '';
    const run = { runId:id, role:role.id, cwd:resolve(p.cwd), label:p.label || '', status:'running', health:'healthy', startedAt:now, lastActivityAt:now, ownerPid:process.pid, model:p.model ?? role.model, thinking, allowMcp:mcp.allowMcp, allowedMcpServers:mcp.allowedMcpServers, sessionId:session, resumedFrom:p.resumeRunId || null, deviceSerial:p.deviceSerial || null, turnCount:0, toolCount:0, ...limits, resultPath:join(dir,'result.md'), eventsPath:join(dir,'events.jsonl') };
    const job = { dir, run, role, prompt, session, explicitSessionId: Boolean(p.sessionId), expectExistingSession: Boolean(p.resumeRunId), explicitIdleTimeout, system:[role.systemPromptAppend,mcpHint,p.extraSystemPrompt].filter(Boolean).join('\n\n'), stderr:'', completion:null, beforeGit:null };
    job.beforeGitPromise = role.readOnly ? Promise.resolve(null) : snapshotGitStatus(run.cwd).then(s => { job.beforeGit = s; return s; });
    job.completion = new Promise(resolve => { job.resolve = resolve; });
    mkdirSync(this.dir,{ recursive:true, mode:0o700 });
    mkdirSync(dir,{mode:0o700});
    try {
      this.#reserve(job); writeFileSync(join(dir,'prompt.md'),prompt); writeFileSync(run.eventsPath,'');
      this.jobs.set(id,job); this.#launch(job); this.#publish(job);
      try {
        job.cancelWatcher = watch(dir, (_, name) => {
          if (name === 'cancel.json' && !job.finishing && !job.stop) {
            const req = optional(join(dir, 'cancel.json'));
            if (req) {
              let reason = 'Cancelled by caller';
              try { reason = JSON.parse(req).reason || reason; } catch {}
              void this.#stop(job, 'cancelled', reason);
            }
          }
        });
        job.cancelWatcher.unref?.();
      } catch {}
    } catch (e) {
      this.jobs.delete(id); this.#releaseJobLocks(job); rmSync(dir,{recursive:true,force:true}); throw e;
    }
    job.timer = setInterval(() => { if (!job.checking) job.checking = this.#watch(job).finally(() => {job.checking = null;}); },this.watchdogIntervalMs);
    return { run:this.getRun(id), completion:job.completion };
  }
  #publish(job) {
    clearTimeout(job.flush); job.flush = null;
    const { run:r, tracker:t } = job;
    const settled = isTrackerSettling(t);
    const liveSummary = r.excerpt || t.partialText || (settled && t.finalText ? truncateText(t.finalText, 2500) : '');
    const retryInfo = job.retryInfo;
    Object.assign(r,{ roleId:job.role.id, roleLabel:job.role.label, elapsedMs:(r.endedAt || Date.now())-r.startedAt, lastEventAt:r.lastActivityAt, lastTool:t.lastTool || null, lastProgress:t.lastProgress || null, settled, retrying:Boolean(retryInfo || t.retrying), consecutiveRetries:retryInfo ? 0 : (t.consecutiveRetries || 0), retryAttempt:retryInfo?.attempt ?? (t.retryAttempt || 0), retryMaxAttempts:retryInfo?.maxAttempts ?? (t.retryMaxAttempts || 0), retrySinceAt:retryInfo?.sinceAt ?? (t.retrySinceAt || 0), lastRetryError:retryInfo?.error ?? (t.lastRetryError || null), transientRetryCount:job.transientRetries || 0, summary:liveSummary, turnCount:t.turnCount, toolCount:t.toolCount, partialText:t.partialText, isStreaming:t.isStreaming, timeline:t.timeline, usage:t.usage, sessionId:job.session ? (t.sessionId || job.session) : null, stderrTail:stripBenignStderr(job.stderr, { isResumed: Boolean(job.expectExistingSession) }) });
    writeJson(join(job.dir,'meta.json'),r); this.emit('change',structuredClone(r));
  }
  #activity(job) {
    job.run.lastActivityAt = Date.now();
    job.stallMisses = 0;
    job.psMisses = 0;
    const settledNow = isTrackerSettling(job.tracker);
    const hadProcessTree = Boolean(job.run.processTree);
    if (hadProcessTree) job.run.processTree = null;
    if (job.run.health !== 'healthy' || Boolean(job.run.settled) !== settledNow || hadProcessTree) {
      job.run.health = 'healthy';
      this.#publish(job);
    } else {
      job.flush ??= setTimeout(() => this.#publish(job),120);
    }
  }
  #launch(job, { promptOverride, carryTracker, carryTimelineOnly = false } = {}) {
    const {run:r, role} = job, args = ['-p','--mode','json',...(job.session ? ['--session-id',job.session] : ['--no-session'])];
    if (!r.allowMcp) args.push('--no-mcp');
    if (r.model) args.push('--model',r.model);
    if (role.codexFastMode !== 'inherit') {
      const provider = /^(openai-codex|openai)\//.exec(String(r.model ?? '').trim().toLowerCase())?.[1];
      if (provider) args.push('--service-tier',role.codexFastMode === 'on' ? provider + ':priority' : 'off');
    }
    if (r.thinking === 'persistent') args.push('--persistent');
    else if (r.thinking && !MODEL_THINKING_SUFFIX_RE.test(String(r.model || '').trim())) args.push('--thinking',r.thinking);
    const excludes = computeEffectiveExcludeTools(role, { allowMcp: r.allowMcp, allowedMcpServers: r.allowedMcpServers }); if (excludes.length) args.push('--exclude-tools',excludes.join(','));
    if (job.system) args.push('--append-system-prompt',job.system);
    args.push('--', promptOverride || job.prompt);
    const childEnv = { ...process.env, AGY_PI_RUN_ID: r.runId };
    if (childEnv.NODE_USE_ENV_PROXY === '0') delete childEnv.NODE_USE_ENV_PROXY;
    const child = spawn(this.piBin,args,{ cwd:r.cwd, env:childEnv, detached:true, stdio:['ignore','pipe','pipe'] });
    const tracker = new PiEventTracker();
    if (carryTracker) tracker.carryOverFrom(carryTracker, { timelineOnly: carryTimelineOnly });
    r.pid = child.pid; job.tracker = tracker; job.stderr = ''; job.spawnError = null; job.stallMisses = 0; job.psMisses = 0; job.graceTurn = null; job.usedStreamGrace = false;
    const lines = new JsonlLineSplitter(line => {
      appendFileSync(r.eventsPath,line+'\n'); let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event?.type) {
        const isErrorMsg = (event.type === 'message_end' || event.type === 'turn_end') && (event.message?.stopReason === 'error' || event.message?.stopReason === 'aborted');
        const isRetryEvent = event.type === 'auto_retry_start' || (event.type === 'auto_retry_end' && !event.success);
        job.tracker.consume(event);
        if (job.consecutiveTransientRetries > 0 && job.tracker.hadForwardProgress) {
          job.consecutiveTransientRetries = 0;
        }
        const retryChatter = isRetryEvent || isErrorMsg || job.tracker.retrying || job.tracker.consecutiveRetries > 0;
        if (retryChatter) {
          if (isRetryEvent) this.#publish(job);
          else job.flush ??= setTimeout(() => this.#publish(job), 120);
        } else {
          this.#activity(job);
        }
        if (job.graceTurn != null && !job.finishing && !job.stop) {
          const t = job.tracker;
          if (t.turnCount > job.graceTurn || t.hasToolCallInTurn || t.activeTools.size > 0) {
            void this.#stop(job, 'failed', 'Hard timeout exceeded');
          }
        }
      }
    });
    child.stdout.on('data',c => lines.write(c)).on('end',() => lines.end());
    child.stderr.setEncoding('utf8').on('data',s => {
      job.stderr = Buffer.from(job.stderr+s).subarray(-16384).toString('utf8');
      appendFileSync(r.eventsPath,JSON.stringify({type:'stderr',text:s})+'\n');
      if (job.tracker.retrying || job.tracker.consecutiveRetries > 0) job.flush ??= setTimeout(() => this.#publish(job), 120);
      else this.#activity(job);
    });
    child.once('error',e => { job.spawnError = e.message; });
    child.once('close',(code,signal) => this.#closed(job,code,signal));
  }
  async #watch(job) {
    if (job.finishing || job.stop) return;
    const r = job.run, elapsed = (Date.now()-r.startedAt)/1000;
    const request = optional(join(job.dir,'cancel.json'));
    if (request) return this.#stop(job,'cancelled',JSON.parse(request).reason);
    if (!r.softTimeoutExceeded && elapsed >= r.softTimeoutSec) { r.softTimeoutExceeded = true; this.#publish(job); }
    if (elapsed >= r.hardTimeoutSec) {
      const now = Date.now();
      const t = job.tracker;
      const sameGraceTurn = job.graceTurn == null || t?.turnCount === job.graceTurn;
      const streamGraceCap = r.hardTimeoutSec >= this.minHardTimeoutForStreamGraceSec
        ? Math.min(Math.max(0, this.streamFinishGraceSec), r.hardTimeoutSec * Math.max(0, this.streamFinishGraceRatio))
        : 0;
      const settledGraceCap = Math.max(0, this.settledExitGraceSec);
      const doneAt = trackerSettledAt(t);
      const inSettledExit = Boolean(settledGraceCap > 0 && sameGraceTurn && doneAt > 0);
      if (inSettledExit) {
        const sinceDone = (now - doneAt) / 1000;
        const maxElapsed = r.hardTimeoutSec + (job.usedStreamGrace ? streamGraceCap : 0) + settledGraceCap;
        if (sinceDone < settledGraceCap && elapsed < maxElapsed) {
          if (job.graceTurn == null) job.graceTurn = t.turnCount;
          return;
        }
      }
      const freshDelta = Boolean(t?.lastTextDeltaAt && (now - t.lastTextDeltaAt) / 1000 < this.streamDeltaStaleSec);
      const canExtendStream = Boolean(
        streamGraceCap > 0 &&
        sameGraceTurn &&
        t?.isStreaming &&
        t.activeTools.size === 0 &&
        !t.hasToolCallInTurn &&
        freshDelta &&
        (elapsed - r.hardTimeoutSec) < streamGraceCap
      );
      if (canExtendStream) {
        if (job.graceTurn == null) job.graceTurn = t.turnCount;
        job.usedStreamGrace = true;
        return;
      }
      return this.#stop(job,'failed','Hard timeout exceeded');
    }
    if (job.retryWaiting) return;
    const at = r.lastActivityAt;
    const idleSec = (Date.now()-at)/1000;
    const settledAt = trackerSettledAt(job.tracker);
    if (settledAt > 0 && (Date.now() - settledAt) / 1000 < Math.max(0, this.settledExitGraceSec)) {
      job.stallMisses = 0;
      return;
    }
    const consecutiveRetries = job.tracker?.consecutiveRetries || 0;
    if (this.retryStallThreshold > 0 && consecutiveRetries >= this.retryStallThreshold) {
      job.stallMisses = 0;
      if (r.health !== 'stalled') {
        r.health = 'stalled';
        this.#publish(job);
      }
      return;
    }
    const tracker = job.tracker;
    const hasActiveTools = (tracker?.activeTools?.size || 0) > 0;
    const inSilentReasoning = Boolean(
      !hasActiveTools
      && tracker?.awaitingAssistant
      && !tracker.retrying
      && (tracker.consecutiveRetries || 0) === 0
    );
    const effectiveIdleTimeoutSec = resolveEffectiveIdleTimeoutSec({
      model: r.model,
      thinking: r.thinking,
      idleTimeoutSec: r.idleTimeoutSec,
      explicitIdleTimeout: job.explicitIdleTimeout,
      inSilentReasoning,
      highThinkingIdleSec: this.highThinkingIdleSec,
      persistentThinkingIdleSec: this.persistentThinkingIdleSec,
    });
    if (idleSec < effectiveIdleTimeoutSec) { job.stallMisses = 0; job.psMisses = 0; return; }
    const tree = await this.inspectTree(r.pid);
    if (job.finishing || job.stop || r.lastActivityAt !== at) return;
    if (tree?.sampleFailed) {
      if ((job.psMisses = (job.psMisses || 0) + 1) < 3) return;
    } else {
      job.psMisses = 0;
    }
    const activeToolCommands = [...(tracker?.activeTools?.values() || [])]
      .map(a => a.command || '')
      .filter(Boolean);
    const { matchedDaemons, hasMatchingExternalDaemon, busyBuild, busyRemote, isBusy } = evaluateWatchdogSample({
      activeToolCommands,
      tree,
      idleSec,
      idleTimeoutSec: r.idleTimeoutSec,
      minBuildGraceSec: this.minBuildGraceSec,
    });
    let health;
    if (isBusy) {
      job.stallMisses = 0;
      health = 'busy_child';
    } else if ((r.health === 'busy_child' || hasActiveTools) && (job.stallMisses = (job.stallMisses || 0) + 1) < 2) {
      return;
    } else {
      health = 'stalled';
    }
    const { childrenInspect: _omitInspect, ...publicTree } = tree || {};
    const nextTree = {
      ...publicTree,
      externalBuildDaemons: matchedDaemons,
      ...(busyBuild ? { buildGrace: true } : {}),
      ...(busyRemote ? { remoteGrace: true } : {}),
    };
    const prevTree = r.processTree;
    const prevDaemonCount = prevTree?.externalBuildDaemons?.length || 0;
    const treeMetaChanged = prevDaemonCount !== matchedDaemons.length
      || Boolean(prevTree?.buildGrace) !== busyBuild
      || Boolean(prevTree?.remoteGrace) !== busyRemote
      || Boolean(prevTree?.sampleFailed) !== Boolean(nextTree.sampleFailed);
    if (r.health !== health || treeMetaChanged || (health === 'busy_child' && hasMatchingExternalDaemon)) {
      r.health = health;
      r.processTree = nextTree;
      this.#publish(job);
    }
  }
  async #closed(job,code,signal) {
    const {run:r,tracker:t,role} = job;
    if (!job.stop) {
      const cancelReq = optional(join(job.dir, 'cancel.json'));
      if (cancelReq) {
        let reason = 'Cancelled by caller';
        try { reason = JSON.parse(cancelReq).reason || reason; } catch {}
        job.stop = { status: 'cancelled', error: reason };
        job.killing ??= this.killTree(0, 0, { graceMs: this.killGraceMs, runId: r.runId, verifyPidOwner: true });
      }
    }
    const isResumed = Boolean(job.expectExistingSession);
    const cleanStderr = stripBenignStderr(job.stderr, { isResumed });
    const preFinalBody = (t.finalText || t.fullPartialText || t.partialText || '').trim();
    const settledTeardownCrash = Boolean(
      !job.stop
      && (signal === 'SIGABRT' || code === 134)
      && NATIVE_TEARDOWN_CRASH_RE.test(cleanStderr)
      && t.settled
      && t.settledAt > 0
      && t.finalMessageEndedAt > 0
      && !t.aborted
      && t.stopReason === 'stop'
      && !t.hasToolCallInTurn
      && t.activeTools.size === 0
      && !t.errorMessage
      && !job.spawnError
      && Boolean((t.finalText || '').trim())
    );
    const failed = (!settledTeardownCrash && code !== 0) || t.stopReason === 'error' || t.aborted || t.stopReason === 'aborted';
    let error = job.stop?.error ?? (failed ? t.errorMessage || job.spawnError || cleanStderr || `Pi exited: ${signal || code || t.stopReason}` : null);
    const hardDeadlinePassed = (Date.now() - r.startedAt) / 1000 >= r.hardTimeoutSec || job.graceTurn != null;
    const canInitialRecover = !t.toolCount;
    const canMidRunRecover = Boolean(t.toolCount > 0 && job.session && t.stopReason === 'error' && t.errorMessage);
    const recoveryErrorText = t.toolCount > 0
      ? String(t.errorMessage || '')
      : (t.errorMessage ? String(t.errorMessage) : [job.spawnError, cleanStderr, t.finalText].filter(Boolean).join('\n'));
    const rotateSessionLock = nextSession => {
      const oldLock = job.sessionLock;
      let nextLock = null;
      try {
        nextLock = this.#acquireLock(job, 'session', nextSession, h => `Session ${nextSession} is active in run ${h.runId}; wait or cancel before resuming`);
      } catch {
        return false;
      }
      job.session = nextSession;
      r.sessionId = nextSession;
      job.sessionLock = nextLock;
      if (oldLock && oldLock !== nextLock) {
        this.#releaseOwnedLock(oldLock, r.runId);
        job.locks = job.locks.filter(l => l !== oldLock);
      }
      return true;
    };

    // 1. Same-model transient network/transport cooldown retry (stays on primary model & thinking before ever considering fallback)
    const baseMaxRetries = Math.max(0, Number.isFinite(this.maxTransientRetries) ? Math.floor(this.maxTransientRetries) : 0);
    const persistentMax = Math.max(0, Number.isFinite(this.persistentMaxTransientRetries) ? Math.floor(this.persistentMaxTransientRetries) : 4);
    const maxConsecutiveRetries = r.thinking === 'persistent' && baseMaxRetries > 0
      ? Math.max(baseMaxRetries, persistentMax)
      : baseMaxRetries;
    const configuredTotal = Number.isFinite(this.maxTotalTransientRetries) ? Math.floor(this.maxTotalTransientRetries) : null;
    const maxTotalRetries = maxConsecutiveRetries > 0
      ? Math.max(0, configuredTotal ?? Math.max(6, maxConsecutiveRetries * 2))
      : 0;
    const nextConsecutiveAttempt = (job.consecutiveTransientRetries || 0) + 1;
    const nextTotalAttempt = (job.transientRetries || 0) + 1;
    const retryDelayMs = Math.min(60000, Math.max(0, Math.round((Number.isFinite(this.transientRetryDelayMs) ? this.transientRetryDelayMs : 15000) * Math.pow(2, nextConsecutiveAttempt - 1))));
    const remainingMs = r.hardTimeoutSec * 1000 - (Date.now() - r.startedAt);
    const minRunAfterRetryMs = Math.min(5000, Math.max(200, r.hardTimeoutSec * 100));
    const canTransientRetry = !job.stop
      && !hardDeadlinePassed
      && failed
      && maxConsecutiveRetries > 0
      && nextConsecutiveAttempt <= maxConsecutiveRetries
      && nextTotalAttempt <= maxTotalRetries
      && remainingMs > retryDelayMs + minRunAfterRetryMs
      && (canInitialRecover || canMidRunRecover)
      && detectTransientNetworkError(recoveryErrorText);
    if (canTransientRetry) {
      const midRun = t.toolCount > 0;
      const retryDetail = `attempt ${nextConsecutiveAttempt}/${maxConsecutiveRetries} in ${(retryDelayMs / 1000).toFixed(retryDelayMs >= 1000 ? 0 : 2)}s (${r.model || 'default'}): ${truncateText(String(error || '').replace(/\s+/g, ' '), 160)}`;
      job.consecutiveTransientRetries = nextConsecutiveAttempt;
      job.transientRetries = nextTotalAttempt;
      job.retryWaiting = true;
      job.retryAbort = new AbortController();
      job.retryInfo = {
        attempt: nextConsecutiveAttempt,
        maxAttempts: maxConsecutiveRetries,
        sinceAt: Date.now(),
        error: truncateText(String(error || '').replace(/\s+/g, ' '), 300),
      };
      r.lastActivityAt = Date.now();
      r.health = 'healthy';
      r.processTree = null;
      appendFileSync(r.eventsPath, JSON.stringify({ type: 'bridge_retry', attempt: nextConsecutiveAttempt, maxAttempts: maxConsecutiveRetries, totalAttempt: nextTotalAttempt, maxTotalAttempts: maxTotalRetries, delayMs: retryDelayMs, model: r.model, midRun, carriedTools: midRun ? t.toolCount : 0, error }) + '\n');
      t.add({ type: 'bridge_retry', label: 'retry', detail: retryDetail });
      this.#publish(job);
      if (retryDelayMs > 0) {
        await sleep(retryDelayMs, undefined, { signal: job.retryAbort.signal }).catch(() => {});
      }
      job.retryWaiting = false;
      job.retryAbort = null;
      job.retryInfo = null;
      if (!job.stop) {
        const lateCancel = optional(join(job.dir, 'cancel.json'));
        if (lateCancel) {
          let reason = 'Cancelled by caller';
          try { reason = JSON.parse(lateCancel).reason || reason; } catch {}
          job.stop = { status: 'cancelled', error: reason };
          job.killing ??= this.killTree(0, 0, { graceMs: this.killGraceMs, runId: r.runId, verifyPidOwner: true });
        }
      }
      const postWaitDeadlinePassed = (Date.now() - r.startedAt) / 1000 >= r.hardTimeoutSec;
      if (!job.stop && postWaitDeadlinePassed) {
        job.stop = { status: 'failed', error: 'Hard timeout exceeded' };
        job.killing ??= this.killTree(0, 0, { graceMs: this.killGraceMs, runId: r.runId, verifyPidOwner: true });
      }
      if (!job.stop && !job.finishing) {
        // Same-model transient retry preserves the original persistent sessionId and lock.
        let readyToRelaunch = true;
        if (job.session && t.sessionId && t.sessionId !== job.session) {
          readyToRelaunch = rotateSessionLock(t.sessionId);
        }
        const hasPersistedSession = Boolean(job.session && (midRun || (t.sessionId && t.turnCount > 0)));
        if (readyToRelaunch) {
          if (hasPersistedSession) job.expectExistingSession = true;
          r.lastActivityAt = Date.now();
          r.health = 'healthy';
          r.processTree = null;
          this.#launch(job, {
            promptOverride: hasPersistedSession ? MID_RUN_RETRY_PROMPT : undefined,
            carryTracker: t,
          });
          this.#publish(job);
          return;
        }
      }
      if (job.stop?.error) error = job.stop.error;
    } else {
      // 2. Cross-model fallback (only when role explicitly configures fallbackModel and error is a provider/model/quota error)
      const fallbackTarget = role.fallbackModel && normalizeModelId(role.fallbackModel) !== normalizeModelId(r.model) ? role.fallbackModel : '';
      let canLaunchFallback = !job.stop && !hardDeadlinePassed && failed && fallbackTarget && !r.fallbackUsed && (canInitialRecover || canMidRunRecover) && detectProviderModelError(recoveryErrorText);
      if (canLaunchFallback) {
        const prevModel = r.model;
        const midRun = t.toolCount > 0;
        if (!midRun && job.session && !r.resumedFrom && !job.explicitSessionId) {
          canLaunchFallback = rotateSessionLock(randomUUID());
        } else if (midRun) {
          if (t.sessionId && t.sessionId !== job.session) {
            canLaunchFallback = rotateSessionLock(t.sessionId);
          }
          if (canLaunchFallback) {
            job.expectExistingSession = true;
            r.fallbackMidRun = true;
          }
        }
        if (canLaunchFallback) {
          r.model = r.fallbackUsed = fallbackTarget;
          if (r.thinking === 'persistent') r.thinking = role.thinking;
          r.lastActivityAt = Date.now();
          r.health = 'healthy';
          r.processTree = null;
          appendFileSync(r.eventsPath, JSON.stringify({ type: 'bridge_fallback', fromModel: prevModel, model: r.model, midRun, carriedTools: midRun ? t.toolCount : 0, error }) + '\n');
          this.#launch(job, {
            promptOverride: midRun ? MID_RUN_FALLBACK_PROMPT : undefined,
            carryTracker: t,
            carryTimelineOnly: !midRun,
          });
          if (midRun || (job.transientRetries || 0) > 0) {
            job.tracker.add({ type: 'bridge_fallback', label: 'fallback', detail: `${prevModel || 'primary'} -> ${r.model}: ${truncateText(String(error || '').replace(/\s+/g, ' '), 180)}` });
          }
          this.#publish(job);
          return;
        }
      }
    }
    job.finishing = true; clearInterval(job.timer); clearTimeout(job.flush);
    try { job.cancelWatcher?.close(); } catch {}
    await job.killing?.catch(() => {});
    const endedAt = Date.now();
    const durationMs = endedAt - r.startedAt;
    if (settledTeardownCrash) {
      const teardownDetail = truncateText((cleanStderr || `Pi exited during post-settle cleanup: ${signal || code}`).replace(/\s+/g, ' '), 240);
      t.add({ type: 'teardown_warning', label: 'teardown', detail: teardownDetail });
    }
    const finalStatus = job.stop?.status ?? (failed ? 'failed' : 'completed');
    const interrupted = Boolean(job.stop) || failed;
    const finalBody = preFinalBody;
    const files = role.readOnly ? [] : diffGitSnapshots(await job.beforeGitPromise, await snapshotGitStatus(r.cwd));
    let result;
    let highlights;
    if (!interrupted && finalBody) {
      result = finalBody;
      highlights = extractHighlights(result, { cwd: r.cwd, verifyExists: true });
    } else if (interrupted && (job.stop || t.toolCount > 0 || t.turnCount > 0 || finalBody || t.lastAssistantText)) {
      const observedOnDisk = filterExistingImages([...(t.observedImages || [])], { cwd: r.cwd, minMtimeMs: r.startedAt - 2000 });
      const lastText = (t.fullPartialText || '').trim() || (t.finalText || '').trim() || (t.partialText || '').trim() || (t.lastAssistantText || '').trim();
      result = buildInterruptedResult({
        run: { ...r, status: finalStatus, durationMs, turnCount: t.turnCount, toolCount: t.toolCount, sessionId: job.session ? (t.sessionId || job.session) : null },
        reason: error || `Pi exited: ${signal || code || t.stopReason}`,
        lastAssistantText: lastText,
        lastProgress: t.lastProgress,
        existingImages: observedOnDisk,
        changedFiles: files,
        timeline: t.timeline,
        stderrTail: cleanStderr,
      });
      const base = extractHighlights(lastText, { cwd: r.cwd, verifyExists: true });
      highlights = { ...base, screenshotPaths: [...new Set([...observedOnDisk, ...base.screenshotPaths])] };
    } else {
      result = finalBody || error || '';
      highlights = extractHighlights(result, { cwd: r.cwd, verifyExists: true });
    }
    writeFileSync(r.resultPath,result);
    Object.assign(r,{ status:finalStatus, error, exitCode:settledTeardownCrash ? 0 : code, ...(settledTeardownCrash ? { teardownExitCode: code ?? null, teardownSignal: signal ?? null } : {}), health:'ended', endedAt, durationMs, changedFiles:files, excerpt:truncateText(result,2500), ...highlights });
    this.#releaseJobLocks(job); this.#publish(job); this.jobs.delete(r.runId);
    if (this.autoPrune) { try { this.pruneHistory(); } catch {} }
    const final = structuredClone(r); job.resolve(final); this.emit('done',final);
  }
  #stop(job,status,error) {
    if (!job.finishing && !job.stop) {
      job.stop = {status,error};
      job.retryAbort?.abort();
      job.killing = job.retryWaiting
        ? this.killTree(0, 0, { graceMs: this.killGraceMs, runId: job.run.runId, verifyPidOwner: true })
        : this.killTree(job.run.pid, job.run.pid, { graceMs: this.killGraceMs, runId: job.run.runId });
    }
    return job.completion;
  }
  async cancelRun(id, reason = 'Cancelled by caller') {
    const job = this.jobs.get(id); if (job) return this.#stop(job,'cancelled',reason);
    const r = this.getRun(id); if (!r) throw invalid(this.unknownRunMessage(id)); if (!active(r)) return r;
    writeJson(join(this.#path(id),'cancel.json'),{reason}); return this.waitForRun(id,Infinity);
  }
  async waitForRun(id, timeoutMs = Infinity, signal) {
    const snapshot = () => this.getRun(id), run = snapshot(); if (!run) throw invalid(this.unknownRunMessage(id));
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
  getStorageStats(knownRuns) {
    if (!existsSync(this.dir)) return { runCount: 0, finishedCount: 0, totalBytes: 0, eventsBytes: 0 };
    const statusById = Array.isArray(knownRuns) ? new Map(knownRuns.map(r => [r.runId, r.status])) : null;
    let runCount = 0, finishedCount = 0, totalBytes = 0, eventsBytes = 0;
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[\w-]+$/.test(entry.name)) continue;
      runCount++;
      const dirPath = join(this.dir, entry.name);
      let status = statusById?.get(entry.name);
      if (status === undefined) {
        try {
          const rawMeta = optional(join(dirPath, 'meta.json'));
          const parsed = rawMeta ? JSON.parse(rawMeta) : null;
          if (parsed && parsed.runId === entry.name) status = parsed.status;
        } catch {}
      }
      if (TERMINAL_STATUSES.has(status)) finishedCount++;
      for (const name of ['meta.json', 'result.md', 'prompt.md', 'events.jsonl', 'owner.json', 'cancel.json']) {
        const st = statSync(join(dirPath, name), { throwIfNoEntry: false });
        if (!st?.isFile()) continue;
        totalBytes += st.size;
        if (name === 'events.jsonl') eventsBytes += st.size;
      }
    }
    return { runCount, finishedCount, totalBytes, eventsBytes };
  }
  pruneHistory({ maxHistoryRuns = this.maxHistoryRuns, maxEventsBytes = this.maxEventsBytes, preserveRecentEventsMs = this.preserveRecentEventsMs, pruneAllEvents = false } = {}) {
    if (!existsSync(this.dir)) return { removedRuns: 0, prunedEvents: 0, freedBytes: 0 };
    const now = Date.now();
    // Derive deletion targets strictly from enumerated directory names and verified matching terminal metadata.
    const candidates = [];
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[\w-]+$/.test(entry.name)) continue;
      const dirId = entry.name;
      if (this.jobs.has(dirId)) continue;
      const dirPath = join(this.dir, dirId);
      let meta;
      try {
        const raw = optional(join(dirPath, 'meta.json'));
        meta = raw ? JSON.parse(raw) : null;
      } catch { continue; }
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
      if (meta.runId !== dirId) continue;
      if (!TERMINAL_STATUSES.has(meta.status) || active(meta)) continue;
      const endedTs = (Number.isFinite(meta.endedAt) ? meta.endedAt : (Number.isFinite(meta.startedAt) ? meta.startedAt : 0));
      candidates.push({ dirId, dirPath, endedTs });
    }
    candidates.sort((a, b) => a.endedTs - b.endedTs);
    let removedRuns = 0, prunedEvents = 0, freedBytes = 0;
    const dirBytes = dirPath => {
      let sum = 0;
      try {
        for (const f of readdirSync(dirPath, { withFileTypes: true })) {
          if (!f.isFile()) continue;
          const st = statSync(join(dirPath, f.name), { throwIfNoEntry: false });
          if (st) sum += st.size;
        }
      } catch {}
      return sum;
    };
    const keepRuns = (!pruneAllEvents && Number.isFinite(maxHistoryRuns)) ? Math.max(0, Math.floor(maxHistoryRuns)) : Infinity;
    const remaining = [];
    for (const c of candidates) {
      if (candidates.length - removedRuns > keepRuns) {
        freedBytes += dirBytes(c.dirPath);
        try { rmSync(c.dirPath, { recursive: true, force: true }); removedRuns++; } catch {}
      } else {
        remaining.push(c);
      }
    }
    const withEvents = [];
    let totalEventsBytes = 0;
    for (const c of remaining) {
      const evPath = join(c.dirPath, 'events.jsonl');
      const st = statSync(evPath, { throwIfNoEntry: false });
      if (st?.isFile() && st.size > 0) {
        totalEventsBytes += st.size;
        withEvents.push({ ...c, evPath, size: st.size });
      }
    }
    const eventsCap = Number.isFinite(maxEventsBytes) ? Math.max(0, maxEventsBytes) : Infinity;
    const protectMs = Number.isFinite(preserveRecentEventsMs) ? Math.max(0, preserveRecentEventsMs) : 0;
    for (const item of withEvents) {
      if (!pruneAllEvents && totalEventsBytes <= eventsCap) break;
      if (protectMs > 0 && now - item.endedTs < protectMs) continue;
      try {
        rmSync(item.evPath, { force: true });
        prunedEvents++;
        freedBytes += item.size;
        totalEventsBytes -= item.size;
      } catch {}
    }
    if (removedRuns > 0 || prunedEvents > 0) this.emit('change', { type: 'history' });
    return { removedRuns, prunedEvents, freedBytes };
  }
  clearHistory() {
    if (!existsSync(this.dir)) return 0;
    let removed = 0;
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[\w-]+$/.test(entry.name)) continue;
      const dirId = entry.name;
      if (this.jobs.has(dirId) || this.#reconciling.has(dirId)) continue;
      let r;
      try {
        const raw = optional(join(this.dir, dirId, 'meta.json'));
        r = raw ? JSON.parse(raw) : null;
      } catch { continue; }
      if (r && typeof r === 'object' && !Array.isArray(r) && r.runId === dirId && TERMINAL_STATUSES.has(r.status) && !active(r)) {
        rmSync(join(this.dir, dirId), { recursive: true, force: true });
        removed++;
      }
    }
    this.emit('change',{type:'history'}); return removed;
  }
  async shutdown() {
    await Promise.all([...this.jobs.keys()].map(id => this.cancelRun(id,'Bridge shutdown')));
    await this.waitForReconciliations();
  }
}
export async function startAndWait(manager, params, signal) {
  const { role } = manager.validateRunParams(params);
  const wait = params.syncWaitSec ?? role?.syncWaitSec ?? 90;
  if (!Number.isFinite(wait)) throw invalid('Invalid syncWaitSec');
  let run;
  if (manager.detachedRuns) {
    const started = await spawnDetachedRun(params, { stateDir: manager.stateDir, piBin: manager.piBin });
    run = started.run;
  } else {
    run = manager.startRun(params).run;
  }
  const command = waitForRunsCommand([run],manager.stateDir);
  if (params.mode !== 'async' && (params.mode === 'sync' || run.thinking !== 'persistent')) {
    const waitMs = Math.min(140, Math.max(0, wait)) * 1000;
    run = await manager.waitForRun(run.runId, waitMs, signal);
    if (active(run) && !signal?.aborted) {
      run = manager.getRun(run.runId) || run;
      if (waitMs > 0 && active(run) && run.settled) {
        const extraMs = Math.min(5000, Math.floor(waitMs * 0.5), Math.max(0, 140000 - waitMs));
        if (extraMs > 0) run = await manager.waitForRun(run.runId, extraMs, signal);
      }
    }
  }
  return { run, waitCommand:command };
}
function validateBatchConflicts(manager, tasks, cwd) {
  const devices = new Set();
  const sessions = new Set();
  for (const t of tasks) {
    const merged = { cwd, ...t };
    const { params } = manager.validateRunParams(merged);
    if (params.deviceSerial) {
      if (devices.has(params.deviceSerial)) throw invalid(`Duplicate deviceSerial: ${params.deviceSerial}`);
      devices.add(params.deviceSerial);
    }
    if (typeof params.sessionId === 'string' && params.sessionId) {
      if (sessions.has(params.sessionId)) throw invalid(`Duplicate sessionId in batch: ${params.sessionId}`);
      sessions.add(params.sessionId);
    }
  }
}
export function startBatch(manager, {tasks,cwd}) {
  if (!Array.isArray(tasks) || !tasks.length) throw invalid('tasks must be a nonempty array');
  validateBatchConflicts(manager, tasks, cwd);
  const runs = [];
  try {
    for (const t of tasks) runs.push(manager.startRun({cwd,...t}).run);
  } catch (e) {
    for (const r of runs) void manager.cancelRun(r.runId, 'Batch rollback after sibling start error').catch(() => {});
    throw e;
  }
  const runIds = runs.map(r => r.runId);
  return {runs,runIds,waitCommand:waitForRunsCommand(runs,manager.stateDir)};
}
export async function startBatchAsync(manager, {tasks,cwd}) {
  if (!manager.detachedRuns) return startBatch(manager, {tasks,cwd});
  if (!Array.isArray(tasks) || !tasks.length) throw invalid('tasks must be a nonempty array');
  validateBatchConflicts(manager, tasks, cwd);
  const runs = [];
  try {
    for (const t of tasks) {
      const started = await spawnDetachedRun({cwd,...t}, { stateDir: manager.stateDir, piBin: manager.piBin });
      runs.push(started.run);
    }
  } catch (e) {
    for (const r of runs) void manager.cancelRun(r.runId, 'Batch rollback after sibling start error').catch(() => {});
    throw e;
  }
  const runIds = runs.map(r => r.runId);
  return {runs,runIds,waitCommand:waitForRunsCommand(runs,manager.stateDir)};
}
