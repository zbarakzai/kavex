import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { captureAgentForCommand, prepareCaptureMore as prepareCaptureLaunch } from '../defaults/mods/session-recovery/capture-more.js';
import { captureNativeReport } from '../defaults/mods/session-recovery/capture-more-report.mjs';
import { observeOpenCodeSelection } from '../defaults/mods/session-recovery/capture-opencode.mjs';
import { openStore } from '../defaults/mods/session-recovery/runtime.mjs';

const runtimePath = fileURLToPath(new URL('../defaults/mods/session-recovery/runtime.mjs', import.meta.url));
const reporter = join(dirname(runtimePath), 'capture-more-report.mjs');
const owner = { coreId: 'scratch-core', terminalId: 't1', enrollmentId: 'scratch-enrollment' };
const first = '12345678-1234-1234-1234-123456789abc';
const second = 'abcd1234-1234-1234-1234-123456789abc';
const windows = process.platform === 'win32';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'kavex-more-'));
  const cwd = join(home, 'project é');
  const db = join(home, 'recovery.sqlite');
  const codexHome = join(home, 'custom codex');
  const settingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, HERDR_APP_HOME: home,
    HC_SESSION: 'kavex-more-capture-fixture', CODEX_HOME: codexHome,
    KAVEX_RECOVERY_DB: db, HC_TERMINAL_ID: owner.terminalId, KAVEX_RECOVERY_CORE_ID: owner.coreId,
    KAVEX_RECOVERY_ENROLLMENT_ID: owner.enrollmentId, KAVEX_RECOVERY_NODE: process.execPath,
    KAVEX_RECOVERY_RUNTIME: runtimePath, SystemRoot: process.env.SystemRoot,
  };
  const write = (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  mkdirSync(cwd);
  write(join(codexHome, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{
    type: 'command', timeout: 10, command: `sh '${home}/.kavex/codex-session.sh'`,
    commandWindows: `powershell -NoProfile -ExecutionPolicy Bypass -File "${home}/.kavex/codex-session.ps1"`,
  }] }] } }));
  write(join(codexHome, 'config.toml'), 'model = "test-model"\n');
  write(join(home, '.kavex', windows ? 'codex-session.ps1' : 'codex-session.sh'), '# KAVEX_RECOVERY_CODEX_V1\n');
  const agy = home + '/.kavex/antigravity';
  const agyWinCmd = (agy + '/title.cmd').replaceAll('/', '\\').replace(/[\^ &()<>|,;=+`]/g, '^$&');
  write(settingsPath, JSON.stringify({ title: {
    type: 'command', command: (windows ? agyWinCmd : `sh '${agy}/title.sh'`) + ' --kavex-antigravity',
  } }));
  write(join(agy, windows ? 'title.cmd' : 'title.sh'), 'Kavex title launcher\n');
  write(join(agy, 'title.cjs'), '// KAVEX_RECOVERY_ANTIGRAVITY_V1\n');
  const store = openStore(db);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const plan = (agent, args, version, options) => prepareCaptureLaunch(agent, args, {
    cwd, env, nodePath: process.execPath, runtimePath, phase: 'start', version, ...options,
  });
  return { home, cwd, env, codexHome, settingsPath, store, write, plan, begin(agent, launch) {
    assert.equal(launch.supported, true, launch.reason);
    const { token } = store.start(owner, agent, process.pid, false);
    return { ...env, ...launch.env, KAVEX_RECOVERY_REPORT_TOKEN: token };
  } };
}

function codexPayload(f, id = first, changes = {}) {
  return {
    hook_event_name: 'SessionStart', source: 'startup', cwd: f.cwd, session_id: id,
    transcript_path: join(f.codexHome, 'sessions', '2026', '12', '01', `rollout-2026-12-01T11-58-00-${id}.jsonl`),
    ...changes,
  };
}

test('Codex plans an existing hook in the effective home without changing args or approval', t => {
  const f = fixture(t);
  const original = ['codex', '--no-daemon', '--', 'exec --anything "é"'];
  const hooks = join(f.codexHome, 'hooks.json');
  const before = readFileSync(hooks);
  const launch = f.plan('codex', original, '0.172.0');
  assert.equal(launch.supported, true, launch.reason);
  assert.deepEqual(launch.argv, original);
  assert.doesNotMatch(JSON.stringify(launch.env), /anything/);
  assert.deepEqual(readFileSync(hooks), before);
  assert.deepEqual(f.plan('codex', ['codex'], '0.172.0').argv, ['codex', '--no-daemon']);
  assert.equal(f.plan('codex', ['codex'], '0.171.0').supported, false);
  assert.match(f.plan('codex', ['codex', '--no-daemon', 'exec', 'task'], '0.172.0').reason, /launch options/);
  assert.match(f.plan('codex', original, '0.172.0', { env: { ...f.env, CODEX_HOME: 'relative' } }).reason, /absolute/);
  assert.match(f.plan('codex', original, '0.172.0', { env: { ...f.env, CODEX_HOME: f.cwd } }).reason, /hook/);
  assert.match(f.plan('codex', original, '0.172.0', { phase: 'recover' }).reason, /manual/);
  f.write(join(f.home, '.kavex', windows ? 'codex-session.ps1' : 'codex-session.sh'), '# old usage script\n');
  assert.match(f.plan('codex', original, '0.172.0').reason, /script needs the recovery-capable update/);
  rmSync(join(f.home, '.kavex', windows ? 'codex-session.ps1' : 'codex-session.sh'));
  assert.match(f.plan('codex', original, '0.172.0').reason, /script needs the recovery-capable update/);
});

test('Codex records one historical exact ID and fences malformed, foreign, and later events', async t => {
  const f = fixture(t);
  const env = f.begin('codex', f.plan('codex', ['codex', '--no-daemon'], '0.172.0'));
  const payload = codexPayload(f);
  const wrongLayout = join(f.codexHome, 'other', basename(payload.transcript_path));
  f.write(payload.transcript_path, '{}\n');
  f.write(codexPayload(f, second).transcript_path, '{}\n');
  f.write(wrongLayout, '{}\n');
  for (const changes of [
    { hook_event_name: 'SubagentStart' }, { source: 'fork' }, { agent_id: second }, { source: 'resume' },
    { cwd: f.home }, { transcript_path: codexPayload(f, second).transcript_path }, { transcript_path: wrongLayout },
    { transcript_path: join(f.cwd, 'sessions', '2026', '12', '01', `rollout-${first}.jsonl`) },
  ]) assert.equal(await captureNativeReport('codex', { ...payload, ...changes }, env), false);
  const invalidEnv = { ...env, KAVEX_RECOVERY_REPORT_TOKEN: 'a'.repeat(64) };
  assert.equal(await captureNativeReport('codex', payload, invalidEnv), false);
  const result = spawnSync(process.execPath, [reporter, 'codex'], {
    cwd: f.cwd, env, input: JSON.stringify(payload, null, 2), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout + result.stderr, '');
  assert.equal(await captureNativeReport('codex', codexPayload(f, second), env), false);
  const row = f.store.status(owner.coreId).invocations[0];
  assert.equal(row.automatic, false);
  assert.deepEqual(row.manualCommand, {
    argv: ['codex', 'resume', '--no-daemon', first], cwd: f.cwd, env: { CODEX_HOME: f.codexHome }, unsetEnv: [],
  });
});

test('Codex distinguishes known disabled or missing trust from approval that the callback must establish', t => {
  const f = fixture(t);
  const config = join(f.codexHome, 'config.toml');
  const argv = ['codex', '--no-daemon'];
  assert.match(f.plan('codex', [...argv, '--disable', 'hooks'], '0.172.0').reason, /disables hooks.*\/hooks/i);
  rmSync(config);
  assert.match(f.plan('codex', argv, '0.172.0').reason, /approve.*\/hooks/i);
  f.write(config, '[features]\nhooks = false\n');
  assert.match(f.plan('codex', argv, '0.172.0').reason, /hooks.*disabled/i);
  const key = JSON.stringify(join(realpathSync(f.codexHome), 'hooks.json') + ':session_start:0:0');
  f.write(config, `[hooks.state.${key}]\nenabled = false\n`);
  assert.match(f.plan('codex', argv, '0.172.0').reason, /disabled.*\/hooks/i);
  f.write(config, `[hooks.state.${key}]\nenabled = true\ntrusted_hash = "sha256:unverified"\n`);
  const env = f.begin('codex', f.plan('codex', argv, '0.172.0'));
  assert.ok(env.KAVEX_RECOVERY_REPORT_TOKEN);
  const row = f.store.status(owner.coreId).invocations[0];
  assert.equal(row.phase, 'unknown');
  assert.equal(row.manualCommand, null);
});

test('Codex leaves ordinary settings without matching trust unconfirmed until the native callback', t => {
  const f = fixture(t);
  const config = join(f.codexHome, 'config.toml');
  const plan = () => f.plan('codex', ['codex', '--no-daemon'], '0.172.0');
  const settings = 'model = "test-model"\n';
  f.write(config, settings);
  f.begin('codex', plan());
  assert.equal(readFileSync(config, 'utf8'), settings);
  const row = f.store.status(owner.coreId).invocations[0];
  assert.equal(row.phase, 'unknown');
  assert.equal(row.manualCommand, null);
});

test('Codex applies canonical hook feature precedence after merging the base and named profile', t => {
  const f = fixture(t);
  const base = join(f.codexHome, 'config.toml');
  const profile = join(f.codexHome, 'work.config.toml');
  const plan = () => f.plan('codex', ['codex', '--no-daemon', '--profile', 'work'], '0.172.0');
  for (const value of [true, false]) {
    const entries = [`hooks = ${value}`, `codex_hooks = ${!value}`];
    for (const lines of [entries, entries.toReversed()]) {
      f.write(base, '[features]\n' + lines.join('\n') + '\n');
      assert.equal(plan().supported, value, lines.join(', '));
    }
    f.write(base, `[features]\nhooks = ${value}\n`);
    f.write(profile, `[features]\ncodex_hooks = ${!value}\n`);
    assert.equal(plan().supported, value);
    f.write(profile, `[features]\nhooks = ${!value}\n`);
    assert.equal(plan().supported, !value);
    rmSync(profile);
  }
  f.write(base, '[features]\nhooks = false\n');
  for (const override of ['features = { hooks = true }\n', '["features"]\nhooks = true\n']) {
    f.write(profile, override);
    assert.equal(plan().supported, true);
  }
});

test('Codex parses resume after root options and keeps escaped command words as prompts', t => {
  const f = fixture(t);
  for (const argv of [
    ['codex', '--no-daemon', '--profile', 'work', 'resume', first, '--', '-task'],
    ['codex', 'resume', '--profile=work', '--no-daemon', first, 'task'],
  ]) {
    const result = f.plan('codex', argv, '0.172.0');
    assert.equal(result.supported, true, result.reason);
    assert.deepEqual(result.argv, argv);
    const context = JSON.parse(result.env.KAVEX_RECOVERY_CAPTURE_CONTEXT);
    assert.equal(context.source, 'resume');
    assert.equal(context.expectedId, first);
    assert.deepEqual(context.launchContext, { mode: 'no-daemon', profile: 'work' });
  }
  for (const args of [['--no-daemon', 'resume'], ['--no-daemon', 'resume', '--last'], ['--no-daemon', 'resume', 'by name']]) {
    assert.equal(f.plan('codex', ['codex', ...args], '0.172.0').supported, false);
  }
  const escaped = f.plan('codex', ['codex', '--no-daemon', '--', 'resume'], '0.172.0');
  assert.equal(JSON.parse(escaped.env.KAVEX_RECOVERY_CAPTURE_CONTEXT).source, 'startup');
});

test('Codex captures an exact reverted rollout by the thread component, including on resume', async t => {
  const f = fixture(t);
  const env = f.begin('codex', f.plan('codex', ['codex', 'resume', first, '--no-daemon'], '0.172.0'));
  const base = codexPayload(f, first, { source: 'resume' });
  const transcript = suffix => base.transcript_path.replace(/\.jsonl$/u, `_${suffix}.jsonl`);
  f.write(transcript('invalid'), '{}\n');
  assert.equal(await captureNativeReport('codex', { ...base, transcript_path: transcript('invalid') }, env), false);
  const wrongThread = transcript(first).replace('-' + first + '_', '-' + second + '_');
  f.write(wrongThread, '{}\n');
  assert.equal(await captureNativeReport('codex', { ...base, transcript_path: wrongThread }, env), false);
  f.write(transcript(second), '{}\n');
  assert.equal(await captureNativeReport('codex', { ...base, transcript_path: transcript(second) }, env), true);
  const row = f.store.status(owner.coreId).invocations[0];
  assert.equal(row.automatic, false);
  assert.deepEqual(row.manualCommand.argv, ['codex', 'resume', '--no-daemon', first]);
});

test('Codex admits an aliased profile and rejects a rollout escaping its physical namespace', async t => {
  const f = fixture(t);
  const linkType = windows ? 'junction' : 'dir';
  const profile = join(f.home, 'profile alias');
  const bundle = join(f.home, 'bundle alias');
  symlinkSync(f.codexHome, profile, linkType);
  symlinkSync(dirname(reporter), bundle, linkType);
  const env = { ...f.env, CODEX_HOME: profile };
  const launch = f.plan('codex', ['codex', '--no-daemon'], '0.172.0', { env });
  const managed = { ...f.begin('codex', launch), CODEX_HOME: profile };
  const faked = codexPayload(f, first, { transcript_path: codexPayload({ codexHome: profile }).transcript_path });
  const real = codexPayload(f);
  const foreign = join(f.home, 'foreign codex');
  const foreignPayload = codexPayload(f, first, { transcript_path: codexPayload({ codexHome: foreign }).transcript_path });
  f.write(foreignPayload.transcript_path, '{}\n');
  symlinkSync(join(foreign, 'sessions'), join(f.codexHome, 'sessions'), linkType);
  assert.equal(await captureNativeReport('codex', faked, managed), false);
  rmSync(join(f.codexHome, 'sessions'));
  f.write(real.transcript_path, '{}\n');
  const input = JSON.stringify(faked);
  const run = (args, env = managed) => spawnSync(process.execPath, args, { cwd: f.cwd, env, input, encoding: 'utf8', timeout: 5000 });
  const imported = run(['-e', `import(${JSON.stringify(pathToFileURL(reporter).href)})`, 'codex']);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(f.store.status(owner.coreId).invocations[0].manualCommand, null);
  const entry = join(bundle, 'capture-more-report.mjs');
  const executed = run([entry, 'codex']);
  assert.equal(executed.status, 0, executed.stderr);
  assert.equal(executed.stdout + executed.stderr, '');
  assert.deepEqual(f.store.status(owner.coreId).invocations[0].manualCommand?.env, { CODEX_HOME: profile });
  f.store.finish(f.store.current(owner).id, 'ended');
  const bootstrapped = run(['-e', 'import(require("node:url").pathToFileURL(process.argv[1]).href)', entry, 'codex'], {
    ...f.begin('codex', launch), CODEX_HOME: profile,
  });
  assert.equal(bootstrapped.status, 0, bootstrapped.stderr);
  assert.equal(bootstrapped.stdout + bootstrapped.stderr, '');
  assert.deepEqual(f.store.status(owner.coreId).invocations[0].manualCommand?.env, { CODEX_HOME: profile });
});

test('Antigravity uses only the native CLI title identity and keeps exact cwd and resume selection', async t => {
  const f = fixture(t);
  const original = ['agy', '--conversation', first, 'task to keep transient'];
  const launch = f.plan('antigravity', original, '1.4.4');
  const env = f.begin('antigravity', launch);
  assert.deepEqual(launch.argv, original);
  assert.doesNotMatch(JSON.stringify(launch.env), /task to keep/);
  const event = { product: 'antigravity', cwd: f.cwd, conversation_id: first, session_id: first };
  for (const changes of [
    { product: 'antigravity-ide' }, { cwd: f.home }, { conversation_id: second, session_id: second },
    { session_id: second }, { conversation_id: null, session_id: null },
  ]) assert.equal(await captureNativeReport('antigravity', { ...event, ...changes }, env), false);
  assert.equal(await captureNativeReport('antigravity', event, env), true);
  const row = f.store.status(owner.coreId).invocations[0];
  assert.equal(row.automatic, false);
  assert.deepEqual(row.manualCommand, { argv: ['agy', '--conversation', first], cwd: f.cwd, env: {}, unsetEnv: [] });
  assert.equal(await captureNativeReport('antigravity', { ...event, conversation_id: second, session_id: second }, env), true);
  assert.equal(f.store.status(owner.coreId).invocations[0].manualCommand.argv.at(-1), second);
});

test('Antigravity declines disabled or replaced title setup and unrecordable flags', t => {
  const f = fixture(t);
  assert.match(f.plan('antigravity', ['agy', '--sandbox'], '1.4.4').reason, /launch options/);
  assert.match(f.plan('antigravity', ['agy', '-c'], '1.4.4').reason, /launch options/);
  const bridge = join(f.home, '.kavex', 'antigravity', 'title.cjs');
  f.write(bridge, '// old bridge\n');
  assert.match(f.plan('antigravity', ['agy'], '1.4.4').reason, /bridge needs the recovery-capable update/);
  rmSync(bridge);
  assert.match(f.plan('antigravity', ['agy'], '1.4.4').reason, /bridge needs the recovery-capable update/);
  for (const [title, reason] of [
    [false, /disabled/], [{ enabled: false }, /disabled/], [{ command: 'echo another title' }, /bridge/],
    ...(windows ? [[{ type: 'command', command: `"${f.home}/.kavex/antigravity/title.cmd" --kavex-antigravity` }, /bridge/]] : []),
  ]) {
    f.write(f.settingsPath, JSON.stringify({ title }));
    assert.match(f.plan('antigravity', ['agy'], '1.4.4').reason, reason);
  }
});

test('Antigravity rejects documented non-TUI subcommands and preserves explicit literal tasks', t => {
  const f = fixture(t);
  for (const command of ['acp', 'agent', 'agents', 'changelog', 'conversations', 'help', 'install', 'mcp',
    'mic-serve', 'models', 'plugin', 'plugins', 'remote-control', 'update']) {
    assert.equal(f.plan('antigravity', ['agy', command], '1.5.0').supported, false, command);
    const escaped = ['agy', '--', command];
    assert.deepEqual(f.plan('antigravity', escaped, '1.5.0').argv, escaped, command);
  }
});

test('OpenCode V1 only accepts a private embedded TUI with a verified plugin overlay', t => {
  const f = fixture(t);
  const overlay = join(f.home, 'user-tui.json');
  const plugin = pathToFileURL(join(dirname(runtimePath), 'capture-opencode.mjs')).href;
  const profile = join(f.home, 'config with spaces');
  const env = { ...f.env, OPENCODE_TUI_CONFIG: overlay, XDG_CONFIG_HOME: profile };
  const original = ['opencode', '--prompt', 'initial task'];
  f.write(overlay, JSON.stringify({ plugin: ['my-other-plugin', plugin] }));
  const before = readFileSync(overlay);
  const result = f.plan('opencode', original, '1.19.6', { env });
  assert.equal(result.supported, true, result.reason);
  assert.deepEqual(result.argv, original);
  assert.doesNotMatch(JSON.stringify(result.env), /initial task/);
  const context = JSON.parse(result.env.KAVEX_RECOVERY_CAPTURE_CONTEXT);
  assert.deepEqual(context.launchContext, { mode: 'legacy' });
  assert.deepEqual(context.profileEnv, { XDG_CONFIG_HOME: profile });
  assert.deepEqual(readFileSync(overlay), before);
  assert.match(f.plan('opencode', ['opencode', '--server', 'http://localhost'], '1.19.6', { env }).reason, /shared|attached/);
  assert.match(f.plan('opencode', ['opencode', '--standalone'], '2.0.0', { env }).reason, /standalone.*plugin/i);
  assert.match(f.plan('opencode', ['opencode'], '1.19.6', { env: { ...env, OPENCODE_DB: f.cwd } }).reason, /store/);
  assert.match(f.plan('opencode', ['opencode', 'attach', 'http://localhost'], '1.19.6', { env }).reason, /launch options/);
});

test('OpenCode declines explicitly disabled capture and unrepresented channel database selectors', t => {
  const f = fixture(t);
  const overlay = join(f.home, 'user-tui.json');
  const state = join(f.home, 'opencode-state');
  const kv = join(state, 'opencode', 'kv.json');
  const plugin = pathToFileURL(join(dirname(runtimePath), 'capture-opencode.mjs')).href;
  const id = 'kavex.session-recovery.capture';
  const env = { ...f.env, OPENCODE_TUI_CONFIG: overlay, XDG_STATE_HOME: state };
  const plan = (changes = {}) => f.plan('opencode', ['opencode'], '1.19.6', { env: { ...env, ...changes } });
  f.write(overlay, JSON.stringify({ plugin: [plugin], plugin_enabled: { [id]: false } }));
  assert.equal(plan().supported, true);
  f.write(kv, JSON.stringify({ plugin_enabled: { [id]: true } }));
  assert.equal(plan().supported, true);
  f.write(overlay, JSON.stringify({ plugin: [plugin] }));
  f.write(kv, JSON.stringify({ plugin_enabled: { [id]: false } }));
  assert.match(plan().reason, /plugin.*disabled/i);
  rmSync(kv);
  f.write(overlay, JSON.stringify({ plugin: [plugin], tui: { plugin_enabled: { [id]: false } } }));
  assert.equal(plan().supported, true);
  f.write(overlay, JSON.stringify({ plugin: [plugin] }));
  for (const value of ['1', 'true']) assert.match(plan({ OPENCODE_DISABLE_CHANNEL_DB: value }).reason, /store|database/i);
  for (const value of ['0', 'false']) assert.equal(plan({ OPENCODE_DISABLE_CHANNEL_DB: value }).supported, true);
});

test('OpenCode leaves a false overlay entry unconfirmed when a higher-priority config enables it', t => {
  const f = fixture(t);
  const overlay = join(f.home, 'user-tui.json');
  const configDir = join(f.home, 'opencode-config');
  const plugin = pathToFileURL(join(dirname(runtimePath), 'capture-opencode.mjs')).href;
  const settings = JSON.stringify({ plugin: [plugin], plugin_enabled: { 'kavex.session-recovery.capture': false } });
  f.write(overlay, settings);
  f.write(join(configDir, 'tui.json'), JSON.stringify({ plugin_enabled: { 'kavex.session-recovery.capture': true } }));
  const env = { ...f.env, OPENCODE_TUI_CONFIG: overlay, OPENCODE_CONFIG_DIR: configDir };
  f.begin('opencode', f.plan('opencode', ['opencode'], '1.19.6', { env }));
  assert.equal(readFileSync(overlay, 'utf8'), settings);
  const row = f.store.status(owner.coreId).invocations[0];
  assert.equal(row.phase, 'unknown');
  assert.equal(row.manualCommand, null);
});

test('OpenCode preserves a custom overlay with either local plugin specifier shape', t => {
  const f = fixture(t);
  const overlay = join(f.home, 'user-tui.json');
  const plugin = join(dirname(runtimePath), 'capture-opencode.mjs');
  const env = { ...f.env, OPENCODE_TUI_CONFIG: overlay };
  for (const specifier of [plugin, pathToFileURL(plugin).href]) {
    const contents = JSON.stringify({ plugin: [['other-plugin', {}], [specifier, { keep: true }]] });
    f.write(overlay, contents);
    const plan = f.plan('opencode', ['opencode'], '1.19.6', { env });
    assert.equal(plan.supported, true, plan.reason);
    assert.equal(plan.env.OPENCODE_TUI_CONFIG, overlay);
    assert.equal(readFileSync(overlay, 'utf8'), contents);
  }
});

test('OpenCode rejects malformed plugin tuples before treating an overlay as eligible', t => {
  const f = fixture(t);
  const overlay = join(f.home, 'user-tui.json');
  const plugin = pathToFileURL(join(dirname(runtimePath), 'capture-opencode.mjs')).href;
  const env = { ...f.env, OPENCODE_TUI_CONFIG: overlay };
  const plan = () => f.plan('opencode', ['opencode'], '1.19.6', { env });
  for (const list of [[[plugin, true]], [[plugin]], [[plugin, []]], [[plugin, null]],
    [[plugin, {}, 'extra']], [plugin, ['other-plugin', false]]]) {
    f.write(overlay, JSON.stringify({ plugin: list }));
    assert.equal(plan().supported, false, JSON.stringify(list));
  }
  f.write(overlay, JSON.stringify({ plugin: [[plugin, { example: true }]] }));
  assert.equal(plan().supported, true);
});

test('OpenCode observes only the selected lead session and saves a historical reference', async t => {
  const f = fixture(t);
  const overlay = join(f.home, 'user-tui.json');
  const plugin = pathToFileURL(join(dirname(runtimePath), 'capture-opencode.mjs')).href;
  const env = { ...f.env, OPENCODE_TUI_CONFIG: overlay };
  f.write(overlay, JSON.stringify({ plugin: [plugin] }));
  Object.assign(env, f.begin('opencode', f.plan('opencode', ['opencode'], '1.19.6', { env })));
  const parent = 'ses_123456789abcAB1234567abcde';
  const child = 'ses_123456789abcAB1234567abcdf';
  const sessions = new Map([[child, { id: child, parentID: parent, directory: f.cwd }]]);
  let current = { name: 'home' };
  let disposed;
  const api = {
    route: { get current() { return current; } },
    state: { session: { get: id => sessions.get(id) } },
    lifecycle: { onDispose: handler => { disposed = handler; } },
  };
  const probe = observeOpenCodeSelection(api, env, { poll: 10 });
  t.after(() => disposed?.());
  current = { name: 'session', params: { sessionID: child } };
  await new Promise(resolve => setTimeout(resolve, 35));
  const waiting = f.store.status(owner.coreId).invocations[0];
  assert.equal(waiting.phase, 'unknown');
  assert.equal(waiting.manualCommand, null);
  sessions.set(parent, { id: parent, directory: f.cwd });
  current = { name: 'session', params: { sessionID: parent } };
  await probe;
  const row = f.store.status(owner.coreId).invocations[0];
  assert.equal(row.automatic, false);
  assert.deepEqual(row.manualCommand, {
    argv: ['opencode', '--session', parent], cwd: f.cwd, env: {},
    unsetEnv: ['OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME'],
  });
  const next = 'ses_888888888888AB1234567abcde';
  sessions.set(next, { id: next, directory: f.cwd });
  current = { name: 'session', params: { sessionID: next } };
  const deadline = Date.now() + 5000;
  while (f.store.status(owner.coreId).invocations[0].manualCommand?.argv.at(-1) !== next) {
    assert.ok(Date.now() < deadline, 'session switch was not recorded');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
});

test('OpenCode accepts the physical lead directory and keeps the requested launch alias in the recipe', async t => {
  const f = fixture(t);
  const alias = join(f.home, 'workspace-alias');
  symlinkSync(f.cwd, alias, windows ? 'junction' : 'dir');
  const overlay = join(f.home, 'user-tui.json');
  f.write(overlay, JSON.stringify({ plugin: [pathToFileURL(join(dirname(runtimePath), 'capture-opencode.mjs')).href] }));
  const originalEnv = { ...f.env, OPENCODE_TUI_CONFIG: overlay };
  const env = f.begin('opencode', f.plan('opencode', ['opencode'], '1.19.6', { cwd: alias, env: originalEnv }));
  const id = 'ses_123456789abcAB1234567abcde';
  let dispose;
  t.after(() => dispose?.());
  assert.equal(await captureNativeReport('opencode', { sessionID: id, cwd: f.home }, env), false);
  const otherDirectory = join(f.home, 'other-workspace');
  mkdirSync(otherDirectory);
  rmSync(alias);
  symlinkSync(otherDirectory, alias, windows ? 'junction' : 'dir');
  assert.equal(await captureNativeReport('opencode', { sessionID: id, cwd: f.cwd }, env), false);
  rmSync(alias);
  symlinkSync(f.cwd, alias, windows ? 'junction' : 'dir');
  const report = observeOpenCodeSelection({
    route: { current: { name: 'session', params: { sessionID: id } } },
    state: { session: { get: () => ({ id, directory: f.cwd }) } },
    lifecycle: { onDispose: handler => { dispose = handler; } },
  }, env, { poll: 10 });
  let timeout;
  const delivered = await Promise.race([
    report, new Promise(resolve => { timeout = setTimeout(() => resolve(false), 3500); }),
  ]).finally(() => clearTimeout(timeout));
  assert.equal(delivered, true);
  assert.equal(f.store.status(owner.coreId).invocations[0].manualCommand.cwd, alias);
});

test('DSH explains why each launcher falls back to its native invocation', t => {
  const f = fixture(t);
  assert.match(f.plan('dsh', ['dsh-tui', '--backend=dsh'], '0.2.0').reason, /legacy.*hook/);
  assert.match(f.plan('dsh', ['dst', '--backend=other'], '0.2.0').reason, /backend is unverified/);
  assert.match(f.plan('dsh', ['dsh', '--profile', 'web'], '0.2.2').reason, /unverified as a local TUI/);
  assert.match(f.plan('dsh', ['dsh', '--profile', 'tui'], '0.2.2').reason, /shell bridge strips the recovery token/);
  assert.match(f.plan('dsh', ['deepseek'], '0.2.2').reason, /Unknown.*launcher/);
});

test('provider aliases are resolved in JS without identifying a model as its launcher', () => {
  const executable = name => join(tmpdir(), windows ? name.toUpperCase() + '.EXE' : name);
  const aliases = { codex: 'codex', agy: 'antigravity', opencode: 'opencode', opencode2: 'opencode2',
    dsh: 'dsh', 'dsh-tui': 'dsh', dst: 'dsh' };
  for (const [program, agent] of Object.entries(aliases)) assert.equal(captureAgentForCommand(executable(program)), agent);
  assert.equal(captureAgentForCommand(executable('deepseek')), null);
  assert.equal(captureAgentForCommand('codex --no-daemon'), null);
});

test('the default Codex menu launch on 0.177.3 captures the exact thread with local hooks', async t => {
  const f = fixture(t);
  const plan = f.plan('codex', ['codex', 'a task'], '0.177.3');
  assert.equal(plan.supported, true, plan.reason);
  assert.deepEqual(plan.argv, ['codex', '--no-daemon', 'a task']);
  const env = f.begin('codex', plan);
  const payload = codexPayload(f);
  f.write(payload.transcript_path, '{}\n');
  assert.equal(await captureNativeReport('codex', payload, env), true);
  assert.deepEqual(f.store.status(owner.coreId).invocations[0].manualCommand.argv, ['codex', 'resume', '--no-daemon', first]);
  for (const args of [['exec'], ['--remote', 'unix://'], ['resume', '--last'], ['--disable', 'hooks']]) {
    assert.equal(f.plan('codex', ['codex', ...args], '0.177.3').supported, false);
  }
});

test('Codex 0.177 follows /new in a resumed terminal and rejects an older callback', async t => {
  const f = fixture(t);
  const env = f.begin('codex', f.plan('codex', ['codex', 'resume', first], '0.177.3'));
  const original = codexPayload(f, first, { source: 'resume' });
  const next = codexPayload(f, second);
  for (const payload of [original, next]) f.write(payload.transcript_path, '{}\n');
  assert.equal(await captureNativeReport('codex', { ...next, source: 'resume' }, env, 900), false);
  assert.equal(await captureNativeReport('codex', original, env, 1000), true);
  assert.equal(await captureNativeReport('codex', next, env, 1010), true);
  assert.equal(await captureNativeReport('codex', original, env, 1005), false);
  assert.deepEqual(f.store.status(owner.coreId).invocations[0].manualCommand.argv, ['codex', 'resume', '--no-daemon', second]);
});
