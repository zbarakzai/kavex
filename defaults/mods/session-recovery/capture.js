import { execFile } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { buildResumeCommand, recoveryCapability } from './adapters.js';
import { envValue, hostPath, uuid } from './shared.js';

const windows = process.platform === 'win32';
const ownerKeys = ['HC_TERMINAL_ID', 'KAVEX_RECOVERY_CORE_ID', 'KAVEX_RECOVERY_ENROLLMENT_ID'];
const tokenKey = 'KAVEX_RECOVERY_REPORT_TOKEN';
const contextKey = 'KAVEX_RECOVERY_CAPTURE_CONTEXT';
const piSessionSelectors = new Set(['--continue', '-c', '--resume', '-r', '--session', '--session-id', '--fork']);
const piCommands = new Set(['install', 'remove', 'update', 'list', 'config', 'auth', 'login', 'logout', 'mcp']);
const claudeCommands = new Set(['agents', 'attach', 'auth', 'auto-mode', 'chat', 'daemon', 'doctor', 'gateway', 'import', 'install', 'kill',
  'logs', 'mcp', 'plugin', 'plugins', 'purge', 'rc', 'remote-control', 'respawn', 'resume', 'rm', 'self-hosted-runner',
  'setup-token', 'stop', 'ultrareview', 'update', 'upgrade']);
const claudeEfforts = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultracode']);
const unavailable = { ok: false, code: 'report-unavailable' };

export function captureProfile(agent, env) {
  const profile = {};
  for (const name of recoveryCapability(agent).profileEnvKeys) {
    const value = envValue(env, name);
    if (value === undefined) continue;
    if (!hostPath(value)) return null;
    profile[name] = value;
  }
  return profile;
}

function piLaunch(args) {
  const launchContext = {};
  let selected = false;
  let firstPositional = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (!arg.startsWith('-')) {
      if (firstPositional && piCommands.has(arg)) return null;
      firstPositional = false;
    } else if (arg === '--agent-dir' || arg === '--session-dir') {
      const key = arg === '--agent-dir' ? 'agentDir' : 'sessionDir';
      const path = args[++i];
      if (!hostPath(path) || Object.hasOwn(launchContext, key)) return null;
      launchContext[key] = path;
    } else if (piSessionSelectors.has(arg)) {
      if (selected) return null;
      selected = true;
      if (arg === '--session' || arg === '--session-id' || arg === '--fork') {
        const value = args[++i];
        if (!value || value.startsWith('-')) return null;
      }
    } else {
      // The registry only replays profile and session selectors. Other options
      // can change permissions, resources, or interactive behavior.
      return null;
    }
  }
  return { launchContext };
}

function claudeLaunch(args) {
  const launchContext = {};
  let source = 'startup';
  let expectedId;
  let firstPositional = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (!arg.startsWith('-')) {
      if (firstPositional && claudeCommands.has(arg)) return null;
      firstPositional = false;
    } else if (arg === '--effort') {
      const effort = args[++i];
      if (launchContext.effort || !claudeEfforts.has(effort)) return null;
      launchContext.effort = effort;
    } else if (arg === '--resume' || arg === '-r' || arg === '--session-id') {
      const id = args[++i];
      if (expectedId || !id || !uuid.test(id)) return null;
      expectedId = id.toLowerCase();
      if (arg !== '--session-id') source = 'resume';
    } else {
      return null;
    }
  }
  return { launchContext, source, expectedId };
}

/** Pure launch planner. env contains only overrides for the managed child. */
export function prepareCaptureLaunch(agent, argv, { cwd, env = {}, nodePath, runtimePath, phase, version } = {}) {
  const decline = reason => ({ supported: false, reason });
  if (agent !== 'pi' && agent !== 'claude') return decline('Managed capture is unavailable for this agent.');
  if (!['start', 'recover'].includes(phase) || !Array.isArray(argv) || !argv[0] ||
      !argv.every(word => typeof word === 'string' && !word.includes('\0')) ||
      ![cwd, nodePath, runtimePath].every(path => hostPath(path))) return decline('Managed launch paths or arguments are unavailable.');

  const profile = captureProfile(agent, env);
  if (!profile) return decline('The agent profile requires absolute paths.');
  const [executable, ...args] = argv;
  const bundle = dirname(runtimePath);
  let details;
  let injected;
  if (agent === 'pi') {
    if (version !== '1.7.0') return decline('Managed Pi capture requires Pi 1.7.0.');
    details = piLaunch(args);
    injected = ['--extension', join(bundle, 'capture-pi.ts')];
  } else {
    if (phase === 'recover') return decline('Claude capture supports manual resume only.');
    const patch = /^2\.1\.(\d+)$/u.exec(version ?? '')?.[1];
    if (Number(patch) < 332 || patch === undefined) return decline('Managed Claude capture requires Claude Code 2.1.332 or later in the 2.1 series.');
    const separator = args.indexOf('--');
    const options = separator === -1 ? args : args.slice(0, separator);
    if (options.some(arg => arg === '--bare' || arg === '--safe-mode') || envValue(env, 'CLAUDE_CODE_SIMPLE') || envValue(env, 'CLAUDE_CODE_SAFE_MODE')) {
      return decline('Claude launched with hooks disabled.');
    }
    if (envValue(env, 'CLAUDE_CODE_PROJECT_DIR_NAME') || envValue(env, 'CLAUDE_CODE_REMOTE')) {
      return decline('Claude uses an unsupported project storage or remote mode.');
    }
    if (windows && /\.(?:cmd|bat)$/iu.test(executable)) return decline('Claude capture requires a direct executable on Windows.');
    details = claudeLaunch(args);
    if (!details) return decline('The launch options cannot be preserved by managed capture.');
    const script = join(bundle, 'capture-claude.mjs');
    if (nodePath.includes('${') || script.includes('${')) return decline('Claude would expand a placeholder in a capture path.');
    // `/clear` and an in-app `/resume` switch conversations; their start reports the new one.
    injected = ['--settings', JSON.stringify({ hooks: { SessionStart: [{
      matcher: 'startup|resume|clear', hooks: [{ type: 'command', command: nodePath, args: [script], timeout: 8 }],
    }] } })];
  }
  if (!details) return decline('The launch options cannot be preserved by managed capture.');
  return {
    supported: true,
    argv: [executable, ...injected, ...args],
    env: { [contextKey]: JSON.stringify({ agent, ...details }) },
  };
}

export function managedCaptureContext(agent, env) {
  const value = envValue(env, contextKey);
  if (!value || value.length > 16_384 || !/^[a-f0-9]{64}$/u.test(envValue(env, tokenKey) ?? '') ||
      !ownerKeys.every(key => /^[a-zA-Z0-9_.:-]{1,200}$/u.test(envValue(env, key) ?? '')) ||
      !['KAVEX_RECOVERY_DB', 'KAVEX_RECOVERY_NODE', 'KAVEX_RECOVERY_RUNTIME'].every(key => hostPath(envValue(env, key)))) return null;
  try {
    const context = JSON.parse(value);
    return context?.agent === agent && context.launchContext && typeof context.launchContext === 'object' ? context : null;
  } catch {
    return null;
  }
}

export function managedReporter(agent, env) {
  if (!managedCaptureContext(agent, env)) return null;
  const profile = captureProfile(agent, env);
  if (!profile) return null;
  const reportEnv = { ...profile };
  for (const key of [...ownerKeys, tokenKey, 'KAVEX_RECOVERY_DB', 'SYSTEMROOT']) {
    const value = envValue(env, key);
    if (value !== undefined) reportEnv[key] = value;
  }
  const node = envValue(env, 'KAVEX_RECOVERY_NODE');
  const runtime = envValue(env, 'KAVEX_RECOVERY_RUNTIME');

  return async event => {
    const input = JSON.stringify(event);
    if (Buffer.byteLength(input) > 16_384) return { ok: false, code: 'invalid-event' };
    return new Promise(resolve => {
      const child = execFile(node, [runtime, 'report'], {
        env: reportEnv, timeout: 4_000, killSignal: 'SIGKILL', maxBuffer: 16_384, windowsHide: true,
      }, (error, stdout) => {
        if (error && error.code !== 1) return resolve(unavailable);
        try {
          const reply = JSON.parse(stdout);
          if (reply?.ok === true && !error && reply.sequence === event.sequence &&
              (reply.generation === event.generation + 1 || (event.event === 'exact' && reply.generation === event.generation)) &&
              (event.event !== 'exact' || /^[a-f0-9]{32}$/u.test(reply.recordId ?? ''))) return resolve(reply);
          if (reply?.ok === false && typeof reply.code === 'string' && reply.code !== 'runtime-error') return resolve(reply);
        } catch {
          // Bad or missing acknowledgements can follow a committed report.
        }
        resolve(unavailable);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }).catch(() => unavailable);
  };
}

export async function reportSessionStart(report, exact, started, requirePrevious = false) {
  // Each hook is its own process. Its start time orders it after earlier
  // reports, with room for the invalidate that replaces their conversation.
  let sequence = started * 2;
  // A different selection is valid only after the requested session was
  // captured. A fresh invocation has generation zero and rejects this probe.
  let generation = requirePrevious ? 1 : 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const reply = await report({ event: 'exact', generation, sequence, ...exact });
    if (reply.ok || !['stale-report', 'invalidate-required'].includes(reply.code)) return reply;
    if (reply.code === 'stale-report') {
      if ((requirePrevious && !reply.hasRecord) || !Number.isSafeInteger(reply.generation) || !(reply.sequence < sequence)) return reply;
      generation = reply.generation;
      continue;
    }
    const cleared = await report({ event: 'invalidate', generation, sequence });
    if (!cleared.ok) return cleared;
    generation = cleared.generation;
    sequence++;
  }
}

// Agents without an invocation hook can still name the session explicitly.
// Require a round trip through the registry. Never persist prompts or raw argv.
export function explicitSelection(agent, argv, cwd, env) {
  const kind = recoveryCapability(agent).exactCommand;
  const profileEnv = captureProfile(agent, env);
  if (!kind || !profileEnv || !hostPath(cwd)) return null;
  const [program, ...args] = argv;
  const launchContext = {};
  if (agent === 'codex') launchContext.mode = 'no-daemon';
  if (agent === 'opencode' || agent === 'opencode2') launchContext.mode = 'shared';
  if (agent === 'dsh') {
    if (!/^dsh-tui(?:\.(?:cmd|exe|bat|ps1))?$/iu.test(basename(program))) return null;
    launchContext.launcher = 'dsh-tui';
  }
  const context = { agent, cwd, profileEnv, launchContext };
  if (!args.length) return context;
  const value = args.at(-1).replace(/^--resume=/u, '');
  const locator = { kind: kind === 'id-or-file' ? (hostPath(value) ? 'file' : 'id') : kind, value };
  const command = buildResumeCommand({ ...context, locator });
  if (!command.ok || args.length !== command.argv.length - 1 || args.some((arg, i) => arg !== command.argv[i + 1])) return null;
  return { ...context, locator };
}
