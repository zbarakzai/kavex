import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recoveryCapability } from './adapters.js';

const windows = process.platform === 'win32';
export const captureContextKey = 'KAVEX_RECOVERY_CAPTURE_CONTEXT';
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
export const openCodeId = /^ses_[a-f0-9]{12}[A-Za-z0-9]{14}$/u;
export const openCodePluginId = 'kavex.session-recovery.capture';

export function envValue(env, name) {
  const key = windows ? Object.keys(env).find(key => key.toUpperCase() === name) : name;
  return env[key] || undefined;
}

export function hostPath(path) {
  return typeof path === 'string' && path.isWellFormed() && !/[\x00-\x1f\x7f-\x9f]/u.test(path) &&
    isAbsolute(path) && (!windows || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/iu.test(path)) &&
    !/^[\\/]{2}[?.][\\/]/u.test(path);
}

export function comparablePath(path) {
  const full = resolve(path);
  return windows ? full.toLowerCase() : full;
}

export function physicalPath(path) {
  if (!hostPath(path)) return null;
  try { return comparablePath(realpathSync(path)); } catch { return null; }
}

const decline = reason => ({ supported: false, reason });
const profileName = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const codexCommands = new Set([
  'agents', 'tcp-tunnel', 'exec', 'e', 'review', 'login', 'git-credential', 'logout', 'mcp', 'plugin',
  'app-server', 'remote-control', 'app', 'completion', 'update', 'doctor', 'sandbox', 'debug',
  'execpolicy', 'apply', 'a', 'queue', 'archive', 'delete', 'migrate-rollouts', 'migrate-nfs-db',
  'unarchive', 'fork', 'cloud', 'cloud-tasks', 'responses-api-proxy', 'exec-server', 'features',
]);
const agyCommands = new Set(['account', 'acp', 'agent', 'agents', 'auth', 'changelog', 'completion', 'config',
  'conversations', 'doctor', 'help', 'hooks', 'install', 'login', 'logout', 'mcp', 'mic-serve', 'models', 'plugin',
  'plugins', 'remote-control', 'update', 'version']);

// A read-only preflight. Do not follow a special file or parse unbounded profile data.
function fileText(path, limit = 256 * 1024) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return null;
    const bytes = Buffer.alloc(stat.size + 1);
    const count = readSync(fd, bytes);
    return count === stat.size ? bytes.toString('utf8', 0, count).replace(/^\uFEFF/u, '') : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function jsonFile(path) {
  try { return JSON.parse(fileText(path)); } catch { return null; }
}

const shellQuoted = path => "'" + path.replaceAll("'", "'\\''") + "'";

function homeSpellings(home) {
  const full = resolve(home);
  return windows ? [full, full.replaceAll('\\', '/')] : [full];
}

function programName(program) {
  if (typeof program !== 'string' || !program || /[\x00-\x1f\x7f]/u.test(program)) return null;
  const name = basename(program);
  return windows ? name.replace(/\.(?:exe|ps1|cmd|bat)$/iu, '').toLowerCase() : name;
}

const agentsByProgram = new Map([
  ['codex', 'codex'], ['agy', 'antigravity'], ['opencode', 'opencode'], ['opencode2', 'opencode2'],
  ['dsh', 'dsh'], ['dsh-tui', 'dsh'], ['dst', 'dsh'],
]);

export function captureAgentForCommand(program) {
  return agentsByProgram.get(programName(program)) ?? null;
}

function codexArguments(args) {
  const launchContext = {};
  let resume = false;
  let positional = 0;
  let expectedId;
  let options = true;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (options && word === '--') {
      options = false;
    } else if (options && word === '--no-daemon' && !launchContext.mode) {
      launchContext.mode = 'no-daemon';
    } else if (options && (word === '--profile' || word === '-p' || word.startsWith('--profile=')) && !launchContext.profile) {
      const profile = word.startsWith('--profile=') ? word.slice('--profile='.length) : args[++index];
      if (!profile || !profileName.test(profile) || profile.endsWith('.')) return null;
      launchContext.profile = profile;
    } else if (options && !resume && positional === 0 && word === 'resume') {
      resume = true;
    } else if (options && (word.startsWith('-') || (positional === 0 && !resume && codexCommands.has(word)))) {
      return null;
    } else if (++positional === 1 && resume) {
      if (!uuid.test(word)) return null;
      expectedId = word.toLowerCase();
    } else if (positional > (resume ? 2 : 1)) {
      return null;
    }
  }
  return resume && !expectedId ? null : { launchContext, source: resume ? 'resume' : 'startup', expectedId };
}

function userConfigText(path) {
  try { lstatSync(path); } catch (error) { return error.code === 'ENOENT' ? '' : null; }
  return fileText(path);
}

// Read the simple TOML tables Codex writes for /hooks, without treating a
// saved fingerprint as approval. Codex owns config merging and trust checks.
function codexHookSettings(text, hookKeys) {
  if (/"""|'''/u.test(text)) return { uncertain: true };
  let table = '';
  let key = '';
  const features = {};
  const enabled = new Map();
  const lines = text.split(/\r?\n/u);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      table = /^\[\s*features\s*\]\s*(?:#.*)?$/u.test(trimmed) ? 'features' : '';
      if (!table && /^\[\s*(?:features|"features"|'features')\s*[.\]]/u.test(trimmed)) return { uncertain: true };
      const name = /^\[\s*hooks\s*\.\s*state\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/u.exec(trimmed)?.[1];
      key = '';
      if (name) {
        try { key = name.startsWith('"') ? JSON.parse(name).trim() : name.slice(1, -1).trim(); } catch {}
      }
    } else if (table === 'features') {
      const setting = /^(hooks|codex_hooks)\s*=\s*(true|false)\s*(?:#.*)?$/u.exec(trimmed);
      if (setting) features[setting[1]] = setting[2] === 'true';
      else if (/^(?:["']?(?:hooks|codex_hooks)["']?)\s*[.=]/u.test(trimmed)) return { uncertain: true };
    } else if (/^(?:features|"features"|'features')\s*[.=]/u.test(trimmed)) {
      return { uncertain: true };
    } else if (hookKeys.has(key)) {
      const value = /^enabled\s*=\s*(true|false)\s*(?:#.*)?$/u.exec(trimmed)?.[1];
      if (value) enabled.set(key, value === 'true');
    }
  }
  return { features, enabled, blank: lines.every(line => /^\s*(?:#.*)?$/u.test(line)) };
}

function codexHookRefusal(codexHome, profile, hookKeys) {
  const paths = [join(codexHome, 'config.toml')];
  if (profile) paths.push(join(codexHome, profile + '.config.toml'));
  const features = {};
  let blank = true;
  const enabled = new Map();
  for (const path of paths) {
    const config = userConfigText(path);
    if (config === null) return null;
    const state = codexHookSettings(config, hookKeys);
    if (state.uncertain) return null;
    Object.assign(features, state.features);
    blank &&= state.blank;
    for (const [key, value] of state.enabled) enabled.set(key, value);
  }
  // Codex merges user layers by spelling and applies the sorted feature keys.
  if ((features.hooks ?? features.codex_hooks) === false) {
    return 'Hooks are disabled in the Codex user profile. Review its hook settings before enabling recovery.';
  }
  if ([...hookKeys].every(key => enabled.get(key) === false)) {
    return 'The Kavex SessionStart hook is disabled. Review it in Codex /hooks before enabling recovery.';
  }
  if (blank) return 'Approve the Kavex SessionStart hook in Codex /hooks before enabling recovery.';
  return null;
}

function codexPlan(args, { cwd, env, home, version }) {
  if (version !== '0.172.0') return decline('Codex capture is verified for Codex CLI 0.172.0.');
  const separator = args.indexOf('--');
  const options = separator === -1 ? args : args.slice(0, separator);
  if (options.some((word, index) => word === '--disable=hooks' || word === '--disable=codex_hooks' ||
      (word === '--disable' && ['hooks', 'codex_hooks'].includes(options[index + 1])))) {
    return decline('This Codex launch disables hooks. Allow the Kavex SessionStart hook in Codex /hooks to use recovery.');
  }
  const parsed = codexArguments(args);
  if (!parsed) return decline('Codex launch options cannot be preserved by managed capture.');
  if (!parsed.launchContext.mode) return decline('Codex capture requires a local invocation with explicit --no-daemon.');
  const customHome = envValue(env, 'CODEX_HOME');
  if (customHome && !hostPath(customHome)) return decline('CODEX_HOME must be an absolute path for managed capture.');
  const profileHome = customHome ?? join(home, '.codex');
  const hookFile = join(profileHome, 'hooks.json');
  const groups = jsonFile(hookFile)?.hooks?.SessionStart;
  const commands = homeSpellings(home).map(spelling => {
    const script = spelling + '/.kavex/codex-session';
    return ['sh ' + shellQuoted(script + '.sh'),
      'powershell -NoProfile -ExecutionPolicy Bypass -File "' + script + '.ps1"'];
  });
  const positions = [];
  if (Array.isArray(groups)) groups.forEach((group, groupIndex) => {
    if (group?.matcher !== undefined || !Array.isArray(group?.hooks)) return;
    group.hooks.forEach((hook, handlerIndex) => {
      if (hook?.type === 'command' && commands.some(([unix, win]) => hook.command === unix &&
          (!windows || hook.commandWindows === win))) positions.push(`${groupIndex}:${handlerIndex}`);
    });
  });
  if (!positions.length) return decline('The effective Codex profile needs the existing Kavex SessionStart hook.');
  const script = join(home, '.kavex', windows ? 'codex-session.ps1' : 'codex-session.sh');
  if (!fileText(script)?.includes('KAVEX_RECOVERY_CODEX_V1')) {
    return decline('The installed Kavex Codex hook script needs the recovery-capable update.');
  }
  let codexHome;
  try { codexHome = realpathSync(profileHome); } catch {
    return decline('The effective Codex profile path is unavailable.');
  }
  const keys = new Set(positions.map(position => `${join(codexHome, 'hooks.json')}:session_start:${position}`));
  const reason = codexHookRefusal(codexHome, parsed.launchContext.profile, keys);
  if (reason) return decline(reason);
  // Codex itself still checks hook trust at execution, including profile and policy overrides.
  return { ...parsed, cwd, codexHome, profileEnv: customHome ? { CODEX_HOME: customHome } : {} };
}

function agyArguments(args) {
  let expectedId;
  let task = false;
  let options = true;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (options && word === '--') {
      options = false;
    } else if (options && (word === '--conversation' || word === '-r' || word.startsWith('--conversation='))) {
      const id = word.startsWith('--conversation=') ? word.slice('--conversation='.length) : args[++index];
      if (expectedId || !uuid.test(id ?? '')) return null;
      expectedId = id.toLowerCase();
    } else if (task || (options && (word.startsWith('-') || agyCommands.has(word)))) {
      return null;
    } else {
      task = true;
    }
  }
  return { expectedId, launchContext: {} };
}

function agyPlan(args, { cwd, home, version }) {
  const match = /^1\.(\d+)\.(\d+)$/u.exec(version ?? '');
  if (!match || Number(match[1]) < 4 || (Number(match[1]) === 4 && Number(match[2]) < 4)) {
    return decline('Antigravity capture requires the documented title payload from Antigravity CLI 1.4.4 or later in the 1.x series.');
  }
  const launch = agyArguments(args);
  if (!launch) return decline('Antigravity launch options cannot be preserved by managed capture.');
  const settings = jsonFile(join(home, '.gemini', 'antigravity-cli', 'settings.json'));
  if (!settings) return decline('Antigravity settings are unreadable or the Kavex title bridge is missing.');
  if (settings.title === false || settings.title?.enabled === false) return decline('Antigravity titles are disabled.');
  const launcherName = windows ? 'title.cmd' : 'title.sh';
  const folder = join(home, '.kavex', 'antigravity');
  const configured = homeSpellings(home).some(spelling => {
    const launcher = spelling + '/.kavex/antigravity/' + launcherName;
    const command = windows ? '"' + launcher + '"' : 'sh ' + shellQuoted(launcher);
    return settings.title?.command === command + ' --kavex-antigravity';
  });
  if (settings.title?.type !== 'command' || !configured || !fileText(join(folder, launcherName))) {
    return decline('The effective Antigravity profile needs the existing Kavex title bridge and launcher.');
  }
  if (!fileText(join(folder, 'title.cjs'))?.includes('KAVEX_RECOVERY_ANTIGRAVITY_V1')) {
    return decline('The installed Kavex Antigravity title bridge needs the recovery-capable update.');
  }
  return { ...launch, cwd, profileEnv: {} };
}

function openCodePlan(agent, args, { cwd, env, runtimePath, version }) {
  if (args.some(word => word === '--server' || word.startsWith('--server='))) {
    return decline('OpenCode attached and shared servers cannot prove which terminal owns the session.');
  }
  // V1.19.6 embeds its worker in the TUI. The separate --standalone flag belongs
  // to the newer Rust CLI, whose external plugin host has a different contract.
  if (version !== '1.19.6' || args.includes('--standalone')) {
    return decline(args.includes('--standalone')
      ? 'This OpenCode --standalone release has no verified private TUI plugin injection.'
      : 'OpenCode shared servers cannot identify this terminal. The pinned 1.19.6 private TUI is supported with its plugin overlay.');
  }
  if (['OPENCODE_DB', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_WORKSPACE_ID',
    'OPENCODE_TEST_HOME', 'OPENCODE_PURE', 'OPENCODE_DISABLE_PROJECT_CONFIG'].some(key => envValue(env, key)) ||
      ['1', 'true'].includes(envValue(env, 'OPENCODE_DISABLE_CHANNEL_DB'))) {
    return decline('OpenCode uses a custom store, workspace, or plugin policy that managed capture cannot preserve.');
  }
  let expectedId;
  let prompt = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if ((word === '--session' || word === '-s') && !expectedId && openCodeId.test(args[index + 1] ?? '')) {
      expectedId = args[++index];
    } else if (word === '--prompt' && !prompt && args[index + 1] !== undefined) {
      index++;
      prompt = true;
    } else {
      return decline('OpenCode launch options cannot be preserved by managed capture.');
    }
  }
  const profileEnv = {};
  for (const key of recoveryCapability(agent).profileEnvKeys) {
    const value = envValue(env, key);
    if (value === undefined) continue;
    if (!hostPath(value)) return decline('OpenCode profile paths must be absolute for managed capture.');
    profileEnv[key] = value;
  }
  const bundle = dirname(runtimePath);
  const pluginPath = join(bundle, 'capture-opencode.mjs');
  const configured = envValue(env, 'OPENCODE_TUI_CONFIG');
  const overlay = configured ?? join(bundle, 'capture-opencode.json');
  const rawConfig = hostPath(overlay) ? jsonFile(overlay) : null;
  const config = { ...rawConfig?.tui, ...rawConfig };
  const pluginFile = physicalPath(pluginPath);
  if (Array.isArray(config.plugin) && !config.plugin.every(validOpenCodePlugin)) {
    return decline('The selected OpenCode TUI overlay contains an invalid plugin entry. Check its plugin settings.');
  }
  if (!Array.isArray(config?.plugin) || !pluginFile || !fileText(pluginPath) ||
      !config.plugin.some(entry => openCodePluginPath(entry, overlay) === pluginFile)) {
    return decline(configured ? 'The selected OpenCode TUI overlay does not include the installed Kavex capture plugin.'
      : 'The private OpenCode TUI needs the launch-local Kavex plugin overlay.');
  }
  const home = envValue(env, windows ? 'USERPROFILE' : 'HOME');
  const stateHome = profileEnv.XDG_STATE_HOME ?? (hostPath(home) ? join(home, '.local', 'state') : null);
  const saved = stateHome ? jsonFile(join(stateHome, 'opencode', 'kv.json'))?.plugin_enabled?.[openCodePluginId] : undefined;
  // Saved TUI state wins. Project and config-directory files can override the overlay.
  if (saved === false) return decline('The Kavex OpenCode TUI capture plugin is disabled. Enable it in OpenCode to use recovery.');
  const physicalCwd = physicalPath(cwd);
  if (!physicalCwd) return decline('The physical OpenCode launch directory is unavailable.');
  // The provider still owns full plugin merging and activation. A report is
  // the confirmation when preflight cannot establish effective enablement.
  return { cwd, physicalCwd, profileEnv, expectedId, launchContext: { mode: 'legacy' }, overlay };
}

function validOpenCodePlugin(entry) {
  return typeof entry === 'string' || (Array.isArray(entry) && entry.length === 2 &&
    typeof entry[0] === 'string' && entry[1] !== null && typeof entry[1] === 'object' && !Array.isArray(entry[1]));
}

function openCodePluginPath(entry, overlay) {
  const spec = Array.isArray(entry) ? entry[0] : entry;
  if (typeof spec !== 'string') return null;
  if (spec.startsWith('file://')) {
    try { return physicalPath(fileURLToPath(spec)); } catch { return null; }
  }
  if (hostPath(spec)) return physicalPath(spec);
  return spec.startsWith('.') ? physicalPath(resolve(dirname(overlay), spec)) : null;
}

/** Read-only launch preflight. A refusal leaves the caller's original argv and env in use. */
export function prepareCaptureLaunch(agent, argv, { cwd, env = {}, nodePath, runtimePath, phase, version } = {}) {
  if (!['start', 'recover'].includes(phase) || !Array.isArray(argv) || !argv[0] ||
      !argv.every(word => typeof word === 'string' && word.isWellFormed() && !word.includes('\0')) ||
      ![cwd, nodePath, runtimePath].every(hostPath)) return decline('Managed launch paths or arguments are unavailable.');
  if (phase === 'recover') return decline('This agent capture supports manual resume only.');
  const [program, ...args] = argv;
  if (typeof agent !== 'string' || agent !== captureAgentForCommand(program)) return decline('Unknown managed agent launcher or backend.');
  if (agent === 'opencode' || agent === 'opencode2') {
    const { overlay, ...details } = openCodePlan(agent, args, { cwd, env, runtimePath, version });
    if (details.supported === false) return details;
    return { supported: true, argv, env: { OPENCODE_TUI_CONFIG: overlay, [captureContextKey]: JSON.stringify({ agent, ...details }) } };
  }
  if (agent === 'dsh') {
    if (programName(program) !== 'dsh') {
      return decline(args.some((word, index) => (word === '--backend' && args[index + 1] !== 'dsh') ||
        (word.startsWith('--backend=') && word !== '--backend=dsh'))
        ? 'The legacy DeepSeek TUI backend is unverified for managed capture.'
        : 'The legacy dsh-tui launcher has no verified invocation-local hook injection for its DSH backend.');
    }
    if (!args.some((word, index) => word === '--profile=tui' || (word === '--profile' && args[index + 1] === 'tui'))) {
      return decline('The selected DeepSeek Harness profile is unverified as a local TUI.');
    }
    return decline('The selected DSH profile needs an explicitly configured native session hook. Its shell bridge strips the recovery token.');
  }
  const home = envValue(env, windows ? 'USERPROFILE' : 'HOME');
  if (!hostPath(home)) return decline('The agent home directory is unavailable.');
  if (!fileText(join(dirname(runtimePath), 'capture-more-report.mjs'))) return decline('The managed capture callback is unavailable.');
  const options = { cwd, env, home, version };
  const details = agent === 'codex' ? codexPlan(args, options) : agyPlan(args, options);
  if (details.supported === false) return details;
  return { supported: true, argv, env: { [captureContextKey]: JSON.stringify({ agent, ...details }) } };
}

export { prepareCaptureLaunch as prepareCaptureMore };
