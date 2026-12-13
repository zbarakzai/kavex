import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import './session-recovery-click-cases.mjs';

const runtimeUrl = new URL('../defaults/mods/session-recovery/runtime.mjs', import.meta.url);
const runtime = fileURLToPath(runtimeUrl);
const owner = { coreId: 'scratch-core', terminalId: 't1', enrollmentId: 'scratch-enrollment' };
const other = { ...owner, terminalId: 't2' };
const first = '12345678-1234-1234-1234-123456789abc';
const second = 'abcd1234-1234-1234-1234-123456789abc';

function scratch(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'kavex-recovery-'));
  const connections = [];
  t.after(() => {
    for (const connection of connections) connection.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, db: join(cwd, 'recovery.sqlite'), connections };
}

function exact(cwd, generation = 0, sequence = 1, value = first) {
  return { event: 'exact', generation, sequence, locator: { kind: 'id', value }, cwd, profileEnv: {}, launchContext: {}, automatic: true };
}

function childEnv(fixture, address = owner) {
  return {
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: fixture.cwd, USERPROFILE: fixture.cwd, APPDATA: fixture.cwd, LOCALAPPDATA: fixture.cwd,
    XDG_CONFIG_HOME: fixture.cwd, XDG_STATE_HOME: fixture.cwd, XDG_CACHE_HOME: fixture.cwd,
    HERDR_APP_HOME: fixture.cwd, HC_SESSION: 'kavex-recovery-fixture',
    KAVEX_RECOVERY_DB: fixture.db,
    KAVEX_RECOVERY_CORE_ID: address.coreId,
    HC_TERMINAL_ID: address.terminalId,
    KAVEX_RECOVERY_ENROLLMENT_ID: address.enrollmentId,
  };
}

function syntheticProgram(fixture, name, version, source) {
  const windows = process.platform === 'win32';
  const program = join(fixture.cwd, windows ? `${name}.cmd` : name);
  const agent = join(fixture.cwd, `${name}-fixture.cjs`);
  writeFileSync(agent, source);
  if (windows) {
    writeFileSync(program, `@if "%~1"=="--version" (echo ${version}& exit /b 0)\r\n@"%FIXTURE_NODE%" "%FIXTURE_AGENT%" %*\r\n@exit /b %ERRORLEVEL%\r\n`);
  } else {
    writeFileSync(program, `#!/bin/sh\nif [ "$1" = --version ]; then echo '${version}'; exit; fi\nexec "$FIXTURE_NODE" "$FIXTURE_AGENT" "$@"\n`, { mode: 0o700 });
  }
  assert.equal(realpathSync.native(program), join(realpathSync.native(fixture.cwd), process.platform === 'win32' ? `${name}.cmd` : name));
  return { program, env: { ...childEnv(fixture), PATH: fixture.cwd, FIXTURE_NODE: process.execPath, FIXTURE_AGENT: agent } };
}

function powerShellEnvironment(fixture) {
  const cwd = realpathSync.native(fixture.cwd);
  return {
    ...childEnv(fixture), Path: cwd, HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd,
    XDG_CONFIG_HOME: cwd, XDG_DATA_HOME: cwd, XDG_STATE_HOME: cwd, XDG_CACHE_HOME: cwd, TEMP: cwd, TMP: cwd,
    PSExecutionPolicyPreference: 'Bypass',
    PSModulePath: join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
  };
}

const powerShellStage = stage =>
  `[IO.File]::AppendAllText($env:FIXTURE_STAGES, '${stage} ' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + [Environment]::NewLine)`;

function powerShellPositive(t, fixture, args, env, output) {
  const stages = join(fixture.cwd, 'powershell-stages.txt');
  const startedMs = Date.now();
  // Both fixtures hit 15 seconds on Windows CI before we had stage evidence.
  // The diagnostic ceiling lets CI observe the complete cold shell startup.
  const result = spawnSync(process.execPath, [runtime, ...args], {
    cwd: fixture.cwd, env: { ...env, FIXTURE_STAGES: stages }, encoding: 'utf8', timeout: 45_000,
  });
  const events = existsSync(stages) ? readFileSync(stages, 'utf8').trim().split(/\r?\n/u).map(line => {
    const [stage, at] = line.split(' ');
    return [stage, Number(at) - startedMs];
  }) : [];
  t.diagnostic(JSON.stringify({ elapsedMs: Date.now() - startedMs, stagesMs: events, outputPresent: existsSync(output),
    error: result.error?.code, status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }));
  assert.ifError(result.error);
  return result;
}

function powerShellPi(fixture) {
  const env = powerShellEnvironment(fixture);
  const program = join(env.Path, 'pi.ps1');
  const receiver = join(env.Path, 'receiver.cjs');
  const output = join(env.Path, 'received.json');
  writeFileSync(receiver, [
    "const { renameSync, writeFileSync } = require('node:fs');",
    'const target = process.env.FIXTURE_OUTPUT;',
    'writeFileSync(target + ".tmp", JSON.stringify(process.argv.slice(2)));',
    'renameSync(target + ".tmp", target);',
  ].join('\n'));
  writeFileSync(program, [
    'if ($PSCommandPath -cne $env:FIXTURE_LAUNCHER -or $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { exit 77 }',
    `if ($env:FIXTURE_STAGES) { ${powerShellStage('script-entry')} }`,
    "if ($args.Count -eq 1 -and $args[0] -ceq '--version') {",
    "  [IO.File]::WriteAllText($env:FIXTURE_OUTPUT, 'version probe'); [Console]::WriteLine('1.7.0'); exit 0",
    '}',
    '& $env:FIXTURE_NODE $env:FIXTURE_AGENT @args',
    `if ($env:FIXTURE_STAGES) { ${powerShellStage('receiver-return')} }`,
    // The native receiver may start asynchronously in a redirected console.
    'for ($i = 0; $i -lt 100 -and ![IO.File]::Exists($env:FIXTURE_OUTPUT); $i++) { Start-Sleep -Milliseconds 20 }',
    'if (![IO.File]::Exists($env:FIXTURE_OUTPUT)) { exit 78 }',
    `if ($env:FIXTURE_STAGES) { ${powerShellStage('output-observed')} }`,
    'exit $LASTEXITCODE',
  ].join('\r\n'));
  assert.equal(realpathSync.native(program), program);
  return { program, output, env: { ...env, FIXTURE_LAUNCHER: program, FIXTURE_NODE: realpathSync.native(process.execPath),
    FIXTURE_AGENT: receiver, FIXTURE_OUTPUT: output } };
}

// A CLI call takes well under a second, but a busy Windows CI runner has stalled
// one past 5 seconds. The limit only catches hangs.
const cliTimeout = 30_000;

function syncCli(fixture, args, options = {}) {
  const result = spawnSync(process.execPath, [runtime, ...args], {
    cwd: fixture.cwd, env: childEnv(fixture), encoding: 'utf8', timeout: cliTimeout, ...options,
  });
  assert.ifError(result.error);
  assert(result.stdout, result.stderr);
  return { status: result.status, output: JSON.parse(result.stdout) };
}

function subprocess(args, options = {}) {
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'], ...options });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const finished = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
  return { child, finished };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await delay(25);
  }
  assert.fail('Timed out waiting for the synthetic child');
}

test('stable-core CLI captures an exact session from a real child and tombstones before returning', async t => {
  const fixture = scratch(t);
  const ready = join(fixture.cwd, 'ready');
  const release = join(fixture.cwd, 'release');
  const saved = join(fixture.cwd, 'synthetic.jsonl');
  writeFileSync(saved, '{"type":"session"}\n');
  const report = { ...exact(fixture.cwd), locator: { kind: 'file', value: saved }, automatic: false };
  const agent = `
    const { spawnSync } = require('node:child_process');
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    assert.equal(process.env.OSC7577_TOKEN, undefined);
    assert.equal(JSON.parse(process.env.KAVEX_RECOVERY_CAPTURE_CONTEXT).agent, 'pi');
    assert.equal(process.argv[2], '--extension');
    assert.match(process.argv[3], /capture-pi\\.ts$/);
    assert.equal(process.argv[4], 'prompt-that-must-stay-transient');
    const reply = spawnSync(process.env.KAVEX_RECOVERY_NODE, [process.env.KAVEX_RECOVERY_RUNTIME, 'report'], {
      input: JSON.stringify(${JSON.stringify(report)}), encoding: 'utf8',
    });
    assert.equal(reply.status, 0, reply.stderr || reply.stdout);
    fs.writeFileSync(${JSON.stringify(ready)}, reply.stdout);
    const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) clearInterval(timer); }, 20);
  `;
  const fakeAgent = join(fixture.cwd, 'agent.cjs');
  writeFileSync(fakeAgent, agent);
  const program = join(fixture.cwd, process.platform === 'win32' ? 'pi.cmd' : 'pi');
  if (process.platform === 'win32') {
    writeFileSync(program, '@if "%~1"=="--version" (echo 1.7.0& exit /b 0)\r\n@"%FIXTURE_NODE%" "%FIXTURE_AGENT%" %*\r\n@exit /b %ERRORLEVEL%\r\n');
  } else {
    writeFileSync(program, '#!/bin/sh\nif [ "$1" = --version ]; then echo 1.7.0; exit; fi\nexec "$FIXTURE_NODE" "$FIXTURE_AGENT" "$@"\n', { mode: 0o700 });
  }
  assert.equal(realpathSync.native(program), join(realpathSync.native(fixture.cwd), process.platform === 'win32' ? 'pi.cmd' : 'pi'));
  const preflightEnv = { ...childEnv(fixture) };
  delete preflightEnv.HC_TERMINAL_ID;
  delete preflightEnv.KAVEX_RECOVERY_ENROLLMENT_ID;
  const args = ['probe', 'pi', '--', program, 'prompt-that-must-stay-transient'];
  assert.equal(syncCli(fixture, args, { env: preflightEnv }).output.code, 'database-unavailable');
  assert.equal(existsSync(fixture.db), false);
  assert.deepEqual(syncCli(fixture, ['status', owner.coreId]).output.invocations, []);
  assert.deepEqual(syncCli(fixture, args, { env: preflightEnv }).output, { ok: true });
  assert.deepEqual(syncCli(fixture, ['status', owner.coreId]).output.invocations, []);
  const result = subprocess([runtime, 'start', 'pi', '--', program, 'prompt-that-must-stay-transient'], {
    cwd: fixture.cwd,
    env: {
      ...childEnv(fixture), FIXTURE_NODE: process.execPath, FIXTURE_AGENT: fakeAgent,
      UNRELATED_PRIVATE_TOKEN: 'test-secret-that-must-stay-transient',
    },
  });
  let capture;
  try {
    await waitFor(() => {
      try { capture = JSON.parse(readFileSync(ready, 'utf8')); return true; } catch { return false; }
    });
    const observed = syncCli(fixture, ['status', owner.coreId, owner.terminalId, owner.enrollmentId]).output;
    assert.equal(observed.invocations[0].phase, 'active');
    assert.equal(observed.invocations[0].recordId, capture.recordId);
    assert.equal(observed.invocations[0].native, false);
    assert.equal(observed.invocations[0].automatic, false);
    assert.deepEqual(observed.invocations[0].manualCommand, { argv: ['pi', '--session', saved], cwd: fixture.cwd, env: {},
      unsetEnv: ['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'] });
    assert.equal(syncCli(fixture, ['recover', capture.recordId]).output.code, 'native-unavailable');
  } finally {
    writeFileSync(release, '');
  }
  const finished = await result.finished;
  assert.equal(finished.code, 0, finished.stderr);
  assert.equal(syncCli(fixture, ['status', owner.coreId]).output.invocations[0].phase, 'ended');
  const onDisk = readFileSync(fixture.db);
  assert(!onDisk.includes('prompt-that-must-stay-transient'));
  assert(!onDisk.includes('test-secret-that-must-stay-transient'));
  assert(!finished.stdout.includes('\x1b]7577;'));
});

test('an unsupported managed start preserves the original argv and native token without opening the store', async t => {
  const fixture = scratch(t);
  const agent = `
    console.log(JSON.stringify({ argv: process.argv.slice(1), native: process.env.OSC7577_TOKEN,
      managed: Boolean(process.env.KAVEX_RECOVERY_REPORT_TOKEN) }));
    process.exitCode = 23;
  `;
  const marker = 'synthetic-native-token';
  const result = spawnSync(process.execPath, [runtime, 'start', 'gemini', '--', process.execPath, '-e', agent, 'original'], {
    cwd: fixture.cwd, env: { ...childEnv(fixture), OSC7577_TOKEN: marker }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 23, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { argv: ['original'], native: marker, managed: false });
  assert.equal(existsSync(fixture.db), false);
});

test('an upgraded Pi falls back to an ordinary launch despite a stale version hint', t => {
  const fixture = scratch(t);
  const windows = process.platform === 'win32';
  const program = join(fixture.cwd, windows ? 'pi.cmd' : 'pi');
  if (windows) {
    writeFileSync(program, '@if "%~1"=="--version" (echo 1.8.0& exit /b 0)\r\n@echo %~1 %OSC7577_TOKEN%\r\n');
  } else {
    writeFileSync(program, '#!/bin/sh\nif [ "$1" = --version ]; then echo 1.8.0; exit; fi\necho "$1 $OSC7577_TOKEN"\n', { mode: 0o700 });
  }
  const result = spawnSync(process.execPath, [runtime, 'start', 'pi', '--', program, 'original'], {
    cwd: fixture.cwd,
    env: { ...childEnv(fixture), OSC7577_TOKEN: 'fixture-native', KAVEX_RECOVERY_AGENT_VERSION: '1.7.0' },
    encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'original fixture-native');
  assert.equal(existsSync(fixture.db), false);
});

test('Windows preflight declines capture argv that a CMD shim cannot represent', { skip: process.platform !== 'win32' }, t => {
  const f = scratch(t);
  const program = join(f.cwd, 'pi.cmd');
  writeFileSync(program, '@if "%~1"=="--version" (echo 1.7.0& exit /b 0)\r\n@echo ran\r\n');
  assert.equal(syncCli(f, ['status', owner.coreId]).output.ok, true);
  assert.deepEqual(syncCli(f, ['probe', 'pi', '--', program, 'safe task']).output, { ok: true });
  const argv = ['pi', '--', program, 'reach 90% coverage'];
  assert.equal(syncCli(f, ['probe', ...argv]).output.code, 'capture-unavailable');
  const result = spawnSync(process.execPath, [runtime, 'start', ...argv], {
    cwd: f.cwd, env: childEnv(f), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(syncCli(f, ['status', owner.coreId]).output.invocations, []);
});

test('a launch the store refuses after the shell handed it over still starts the agent', async t => {
  const f = scratch(t);
  const { program, env } = syntheticProgram(f, 'pi', '1.7.0', 'console.log(JSON.stringify(process.argv.slice(2)))');
  const { openStore } = await import(runtimeUrl);
  const store = openStore(f.db);
  f.connections.push(store);
  // A live managed owner already holds this terminal, so the store refuses.
  assert.ok(store.start(owner, 'pi', process.pid, false).ok);
  const launched = syncCli(f, ['start', 'pi', '--', program, 'task'], { env });
  assert.equal(launched.status, 0);
  assert.deepEqual(launched.output, ['task']);
  assert.equal(syncCli(f, ['status', owner.coreId]).output.invocations.length, 1);
});

test('Windows CMD preflight protects final receiver argv from a trailing backslash', { skip: process.platform !== 'win32' }, t => {
  const f = scratch(t);
  const { program, env } = syntheticProgram(f, 'pi', '1.7.0', 'console.log(JSON.stringify(process.argv.slice(2)))');
  assert.equal(syncCli(f, ['status', owner.coreId]).output.ok, true);
  const path = join(f.cwd, 'directory with spaces');
  const good = ['pi', '--', program, '--agent-dir', path, 'task'];
  assert.deepEqual(syncCli(f, ['probe', ...good], { env }).output, { ok: true });
  const received = syncCli(f, ['start', ...good], { env });
  assert.equal(received.status, 0);
  assert.deepEqual(received.output, ['--extension', join(dirname(runtime), 'capture-pi.ts'), '--agent-dir', path, 'task']);

  const unsafe = ['pi', '--', program, '--agent-dir', `${path}\\`, 'task'];
  assert.equal(syncCli(f, ['probe', ...unsafe], { env }).output.code, 'capture-unavailable');
  const attempted = spawnSync(process.execPath, [runtime, 'start', ...unsafe], { cwd: f.cwd, env, encoding: 'utf8', timeout: 5000 });
  assert.equal(attempted.status, 1);
  assert.equal(attempted.stdout, '');
  assert.equal(syncCli(f, ['status', owner.coreId]).output.invocations[0].phase, 'ended');
});

test('Windows CMD declines an oversized managed command and sends the full ordinary task', { skip: process.platform !== 'win32' }, t => {
  const f = scratch(t);
  const execute = 'console.log(JSON.stringify(process.argv.slice(2)))';
  const shorter = syntheticProgram(f, 'pi', '1.7.0', execute);
  const shellDir = join(f.cwd, 'launcher selected by the staying shell');
  mkdirSync(shellDir);
  const selected = syntheticProgram({ ...f, cwd: shellDir }, 'pi', '1.7.0', execute);
  const { program } = selected;
  const env = { ...selected.env, ...childEnv(f), PATH: shellDir };
  const cmd = join(process.env.SystemRoot, 'System32', 'cmd.exe');
  const extension = join(dirname(runtime), 'capture-pi.ts');
  const overhead = `${cmd} /d /v:off /s /c ""${program}" "--extension" "${extension}" """`.length;
  const task = 'x'.repeat(8191 - overhead + 16);
  const args = ['pi', '--', program, task];
  const baseline = syncCli(f, ['start', ...args], { env: { ...env, KAVEX_RECOVERY_ENROLLMENT_ID: '' } });
  assert.deepEqual(baseline, { status: 0, output: [task] });
  assert.equal(syncCli(f, ['status', owner.coreId]).output.ok, true);
  assert.deepEqual(syncCli(f, ['probe', 'pi', '--', 'pi', task], { env: shorter.env }).output, { ok: true });
  assert.deepEqual(syncCli(f, ['probe', ...args], { env }).output, { ok: false, code: 'capture-unavailable' });
  assert.deepEqual(syncCli(f, ['start', ...args], { env }), baseline);
  assert.deepEqual(syncCli(f, ['status', owner.coreId]).output.invocations, []);
});

test('runtime CLI and app import bootstrap run through a real directory alias', t => {
  const f = scratch(t);
  const alias = join(f.cwd, 'runtime alias');
  symlinkSync(dirname(runtime), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const entry = join(alias, 'runtime.mjs');
  const run = args => spawnSync(process.execPath, args, { cwd: f.cwd, env: childEnv(f), encoding: 'utf8', timeout: 5000 });
  for (const args of [
    [entry, 'status', owner.coreId],
    ['-e', 'import(require("node:url").pathToFileURL(process.argv[1]).href)', entry, 'status', owner.coreId],
  ]) {
    const result = run(args);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, true);
  }
  const imported = run(['-e', `import(${JSON.stringify(runtimeUrl.href)})`]);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, '');
});

test('Windows PowerShell 5.1 lossy script arguments decline capture and start as the shell would', { skip: process.platform !== 'win32' }, t => {
  const f = scratch(t);
  const { program, output, env } = powerShellPi(f);
  assert.equal(syncCli(f, ['status', owner.coreId]).output.ok, true);
  const path = join(f.cwd, 'profile with spaces');
  const received = result => {
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const words = JSON.parse(readFileSync(output, 'utf8'));
    unlinkSync(output);
    return words;
  };
  // The shell's own launch: the script forwards these words with legacy quoting.
  const shell = args => received(spawnSync(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoLogo', '-NoProfile', '-Command', `& ${[program, ...args].map(word => `'${word.replaceAll("'", "''")}'`).join(' ')}; exit $LASTEXITCODE`,
  ], { cwd: f.cwd, env, encoding: 'utf8', timeout: 45_000 }));
  // The helper's ordinary path after a decline.
  const start = args => received(spawnSync(process.execPath, [runtime, 'start', 'pi', '--', program, ...args], {
    cwd: f.cwd, env, encoding: 'utf8', timeout: 45_000,
  }));
  for (const args of [
    ['--agent-dir', path + '\\', 'task'],
    ['before', 'say "hello world"', 'after'],
    ['before', '', 'after'],
  ]) {
    assert.deepEqual(syncCli(f, ['probe', 'pi', '--', program, ...args], { env }).output, { ok: false, code: 'capture-unavailable' });
    assert.equal(existsSync(output), false);
    assert.deepEqual(start(args), shell(args));
  }
  assert.deepEqual(syncCli(f, ['status', owner.coreId]).output.invocations, []);
});

test('generic probe returns the canonical agent of an eligible launcher and declines unknown agents', t => {
  const f = scratch(t);
  const { program, env } = syntheticProgram(f, 'agy', '1.4.4', 'console.log(process.env.KAVEX_RECOVERY_CAPTURE_CONTEXT)');
  const home = f.cwd;
  const profile = join(home, '.gemini', 'antigravity-cli');
  const folder = join(home, '.kavex', 'antigravity');
  const windows = process.platform === 'win32';
  const agentEnv = { ...env, [windows ? 'USERPROFILE' : 'HOME']: home };
  assert.equal(syncCli(f, ['status', owner.coreId]).output.ok, true);
  assert.deepEqual(syncCli(f, ['probe', '--', program], { env: agentEnv }).output, {
    ok: true, agent: 'antigravity', manual: true, reason: 'Antigravity settings are unreadable or the Kavex title bridge is missing.',
  });
  assert.equal(existsSync(profile), false);
  mkdirSync(profile, { recursive: true });
  mkdirSync(folder, { recursive: true });
  const launcher = `${home}/.kavex/antigravity/title.${windows ? 'cmd' : 'sh'}`;
  const command = windows
    ? launcher.replaceAll('/', '\\').replace(/[\^ &()<>|,;=+`]/g, '^$&')
    : `sh '${launcher.replaceAll("'", "'\\''")}'`;
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({ title: { type: 'command', command: `${command} --kavex-antigravity` } }));
  writeFileSync(join(folder, windows ? 'title.cmd' : 'title.sh'), 'fixture launcher');
  const bridge = join(folder, 'title.cjs');
  writeFileSync(bridge, 'old bridge');
  assert.deepEqual(syncCli(f, ['probe', '--', program], { env: agentEnv }).output, {
    ok: true, agent: 'antigravity', manual: true, reason: 'The installed Kavex Antigravity title bridge needs the recovery-capable update.',
  });
  assert.equal(readFileSync(bridge, 'utf8'), 'old bridge');
  writeFileSync(bridge, 'KAVEX_RECOVERY_ANTIGRAVITY_V1');
  assert.deepEqual(syncCli(f, ['probe', '--', program], { env: agentEnv }).output, { ok: true, agent: 'antigravity' });
  assert.deepEqual(syncCli(f, ['probe', 'antigravity', '--', program], { env: agentEnv }).output, { ok: true });
  assert.equal(syncCli(f, ['start', 'antigravity', '--', program], { env: agentEnv }).output.agent, 'antigravity');
  const codex = syntheticProgram(f, 'codex', 'codex-cli 0.172.0', 'throw new Error("probe started the agent")');
  const codexHome = join(home, '.codex');
  const hookBase = `${home}/.kavex/codex-session`;
  const probeCodex = () => syncCli(f, ['probe', '--', 'codex', '--no-daemon'], { env: { ...agentEnv, ...codex.env } }).output;
  assert.deepEqual(probeCodex(), {
    ok: false, code: 'capture-unavailable', reason: 'The effective Codex profile needs the existing Kavex SessionStart hook.',
  });
  assert.equal(existsSync(codexHome), false);
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{
    type: 'command', command: `sh '${hookBase.replaceAll("'", "'\\''")}.sh'`,
    commandWindows: `powershell -NoProfile -ExecutionPolicy Bypass -File "${hookBase}.ps1"`,
  }] }] } }));
  const hook = join(home, '.kavex', windows ? 'codex-session.ps1' : 'codex-session.sh');
  writeFileSync(hook, '# old file');
  assert.deepEqual(probeCodex(), {
    ok: false, code: 'capture-unavailable', reason: 'The installed Kavex Codex hook script needs the recovery-capable update.',
  });
  assert.equal(readFileSync(hook, 'utf8'), '# old file');
  writeFileSync(hook, '# KAVEX_RECOVERY_CODEX_V1');
  const config = join(codexHome, 'config.toml');
  assert.deepEqual(probeCodex(), {
    ok: false, code: 'capture-unavailable', reason: 'Approve the Kavex SessionStart hook in Codex /hooks before enabling recovery.',
  });
  assert.equal(existsSync(config), false);
  writeFileSync(config, '[features]\nhooks = true\n');
  assert.deepEqual(probeCodex(), { ok: true, agent: 'codex' });
  assert.equal(syncCli(f, ['probe', '--', process.execPath], { env: agentEnv }).output.code, 'capture-unavailable');
  const unsupported = syntheticProgram(f, 'dst', '0.2.2', 'throw new Error("unexpected launch")');
  const refused = syncCli(f, ['probe', '--', unsupported.program, '--backend=other'], { env: agentEnv }).output;
  assert.equal(refused.code, 'capture-unavailable');
  assert.match(refused.reason, /legacy DeepSeek TUI backend is unverified/);
});

test('generic probe only exposes bounded single-line planner reasons', t => {
  const f = scratch(t);
  const bundle = join(f.cwd, 'bundle');
  mkdirSync(bundle);
  const localRuntime = join(bundle, 'runtime.mjs');
  copyFileSync(runtime, localRuntime);
  copyFileSync(join(dirname(runtime), 'adapters.js'), join(bundle, 'adapters.js'));
  copyFileSync(join(dirname(runtime), 'shared.js'), join(bundle, 'shared.js'));
  copyFileSync(join(dirname(runtime), 'entry.mjs'), join(bundle, 'entry.mjs'));
  copyFileSync(join(dirname(runtime), 'owner-lifetime.mjs'), join(bundle, 'owner-lifetime.mjs'));
  writeFileSync(join(bundle, 'capture-more.js'), `
    export function captureAgentForCommand() { return 'dsh'; }
    export function prepareCaptureMore(_agent, argv) { return { supported: false, reason: argv[1] }; }
  `);
  const { program, env } = syntheticProgram(f, 'dsh', '0.2.2', 'throw new Error("unexpected launch")');
  assert.equal(syncCli(f, ['status', owner.coreId]).output.ok, true);
  const probe = reason => {
    const result = spawnSync(process.execPath, [localRuntime, 'probe', '--', program, reason], { cwd: f.cwd, env, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1, result.stderr);
    return JSON.parse(result.stdout);
  };
  const exact = 'x'.repeat(400);
  assert.deepEqual(probe(exact), { ok: false, code: 'capture-unavailable', reason: exact });
  assert.deepEqual(probe('x'.repeat(401)), { ok: false, code: 'capture-unavailable' });
  assert.deepEqual(probe('two\nlines'), { ok: false, code: 'capture-unavailable' });
});

test('Windows manual transport uses the resolved launcher and applies the recorded profile only to its child', { skip: process.platform !== 'win32' }, t => {
  const f = scratch(t);
  const cwd = join(f.cwd, 'project with spaces');
  const saved = join(cwd, "agent's saved session.jsonl");
  const profile = join(f.cwd, 'recorded profile');
  mkdirSync(cwd);
  mkdirSync(profile);
  writeFileSync(saved, '{}\n');
  const receiver = `
    console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), preset: process.env.TEST_PRESET,
      agentDir: process.env.PI_CODING_AGENT_DIR, sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR,
      osc: process.env.OSC7577_TOKEN, managed: Boolean(process.env.KAVEX_RECOVERY_REPORT_TOKEN) }));
    process.exitCode = 19;
  `;
  const { program, env } = syntheticProgram(f, 'pi', '1.7.0', receiver);
  const competingPath = join(f.cwd, 'different launcher');
  mkdirSync(competingPath);
  writeFileSync(join(competingPath, 'pi.cmd'), '@exit /b 77\r\n');
  const original = { ...env, PATH: competingPath, TEST_PRESET: 'literal', OSC7577_TOKEN: 'synthetic-native',
    PI_CODING_AGENT_DIR: f.cwd, PI_CODING_AGENT_SESSION_DIR: f.cwd };
  const packet = { agent: 'pi', argv: ['pi', '--session', saved], cwd,
    env: { PI_CODING_AGENT_DIR: profile }, unsetEnv: ['PI_CODING_AGENT_SESSION_DIR'] };
  const result = syncCli(f, ['manual', encodeURIComponent(JSON.stringify(packet)), program], { env: original });
  assert.equal(result.status, 19);
  assert.deepEqual(result.output, {
    argv: ['--session', saved], cwd, preset: 'literal', agentDir: profile, osc: 'synthetic-native', managed: false,
  });
  assert.equal(existsSync(f.db), false);
});

test('Windows manual transport rejects invalid packets and CMD arguments before starting a child', { skip: process.platform !== 'win32' }, t => {
  const f = scratch(t);
  const marker = join(f.cwd, 'started');
  const saved = join(f.cwd, 'saved.jsonl');
  writeFileSync(saved, '{}\n');
  const { program, env } = syntheticProgram(f, 'pi', '1.7.0', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '')`);
  const valid = { agent: 'pi', argv: ['pi', '--session', saved], cwd: f.cwd, env: {},
    unsetEnv: ['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'] };
  const invalid = [
    { ...valid, extra: true },
    { ...valid, agent: 'Pi' },
    { ...valid, cwd: 'relative' },
    { ...valid, env: { PATH: f.cwd }, unsetEnv: ['PI_CODING_AGENT_SESSION_DIR'] },
    { ...valid, env: { PI_CODING_AGENT_DIR: f.cwd }, unsetEnv: ['PI_CODING_AGENT_DIR'] },
    { ...valid, unsetEnv: ['PI_CODING_AGENT_DIR'] },
    { ...valid, argv: ['pi', '--session', `${saved}\nsecond word`] },
    { ...valid, argv: [...valid.argv, 'prompt'] },
  ];
  for (const packet of invalid) {
    const result = syncCli(f, ['manual', encodeURIComponent(JSON.stringify(packet)), program], { env });
    assert.equal(result.status, 1);
    assert.equal(result.output.code, 'invalid-manual-payload');
  }
  const encoded = encodeURIComponent(JSON.stringify(valid));
  assert.equal(syncCli(f, ['manual', '%FF', program], { env }).output.code, 'invalid-manual-payload');
  assert.equal(syncCli(f, ['manual', 'x'.repeat(16_385), program], { env }).output.code, 'invalid-manual-payload');
  assert.equal(syncCli(f, ['manual', encoded, 'pi.cmd'], { env }).output.code, 'invalid-manual-launcher');
  const wrongProgram = join(f.cwd, 'agy.cmd');
  writeFileSync(wrongProgram, '@exit /b 77\r\n');
  assert.equal(syncCli(f, ['manual', encoded, wrongProgram], { env }).output.code, 'invalid-manual-launcher');
  const unsafe = { ...valid, argv: ['pi', '--agent-dir', `${f.cwd}\\`, '--session', saved] };
  assert.equal(syncCli(f, ['manual', encodeURIComponent(JSON.stringify(unsafe)), program], { env }).output.code, 'manual-arguments-unrepresentable');
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(f.db), false);
});

test('Windows PowerShell 5.1 manual launch preserves native receiver argv or refuses before launch', { skip: process.platform !== 'win32' }, t => {
  const f = scratch(t);
  const { program, output, env } = powerShellPi(f);
  const profile = join(f.cwd, 'profile with spaces');
  const saved = join(f.cwd, "agent's 90% !saved session!.jsonl");
  mkdirSync(profile);
  writeFileSync(saved, '{}\n');
  const packet = { agent: 'pi', cwd: f.cwd, env: {}, unsetEnv: ['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'] };
  const args = profile => ['manual', encodeURIComponent(JSON.stringify({
    ...packet, argv: ['pi', '--agent-dir', profile, '--session', saved],
  })), program];

  const received = powerShellPositive(t, f, args(profile), env, output);
  assert.equal(received.status, 0, received.stderr);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), ['--agent-dir', profile, '--session', saved]);
  unlinkSync(output);

  const refused = spawnSync(process.execPath, [runtime, ...args(profile + '\\')], { cwd: f.cwd, env, encoding: 'utf8', timeout: 15000 });
  assert.ifError(refused.error);
  const actual = existsSync(output) ? readFileSync(output, 'utf8') : refused.stdout;
  assert.equal(refused.status, 1, actual);
  assert.deepEqual(JSON.parse(refused.stdout), { ok: false, code: 'manual-arguments-unrepresentable' });
  assert.equal(existsSync(output), false);
  assert.equal(existsSync(f.db), false);
});

async function database(t) {
  const fixture = scratch(t);
  const { openStore } = await import(runtimeUrl);
  const alive = new Set();
  let now = 1900000000000;
  const open = () => openStore(fixture.db, { now: () => now, isAlive: pid => alive.has(pid) });
  const store = open();
  fixture.connections.push(store);
  return { ...fixture, store, alive, open, advance: ms => { now += ms; } };
}

function captured(fixture, address = owner, pid = 701, value = first) {
  const entry = fixture.store.start(address, 'claude', pid, true);
  assert.equal(entry.ok, true);
  const wasAlive = fixture.alive.has(pid);
  fixture.alive.add(pid);
  const report = fixture.store.report(address, entry.token, exact(fixture.cwd, 0, 1, value), {});
  if (!wasAlive) fixture.alive.delete(pid);
  assert.equal(report.ok, true);
  return { ...report, token: entry.token, invocationId: entry.id };
}

test('generation and sequence fence wrong owners, stale switches and ended hooks across reopen', async t => {
  const f = await database(t);
  const session = captured(f);
  f.alive.add(701);
  assert.deepEqual(f.store.report(other, session.token, exact(f.cwd), {}), { ok: false, code: 'wrong-owner' });
  assert.deepEqual(f.store.report(owner, '0'.repeat(64), exact(f.cwd), {}), { ok: false, code: 'invalid-token' });
  assert.deepEqual(f.store.report(owner, session.token, exact(f.cwd, 1, 1, second), {}), {
    ok: false, code: 'stale-report', generation: 1, sequence: 1, hasRecord: true,
  });
  assert.equal(f.store.report(owner, session.token, exact(f.cwd, 1, 2, second), {}).code, 'invalidate-required');
  const invalidated = f.store.report(owner, session.token, { event: 'invalidate', generation: 1, sequence: 2 }, {});
  assert.equal(invalidated.generation, 2);
  assert.deepEqual(f.store.report(owner, session.token, exact(f.cwd, 1, 3), {}), {
    ok: false, code: 'stale-report', generation: 2, sequence: 2, hasRecord: false,
  });
  const replacement = f.store.report(owner, session.token, exact(f.cwd, 2, 3, second), {});
  assert.equal(replacement.ok, true);
  assert.notEqual(replacement.recordId, session.recordId);
  const observed = f.open();
  try {
    assert.equal(observed.reserve(owner, session.recordId, 801).code, 'stale-record');
    assert.equal(observed.status(owner.coreId).invocations[0].recordId, replacement.recordId);
    assert.equal(observed.report(owner, session.token, { event: 'end', generation: 3, sequence: 4 }, {}).ok, true);
  } finally {
    observed.close();
  }
  assert.deepEqual(f.store.report(owner, session.token, exact(f.cwd, 4, 5), {}), { ok: false, code: 'ended-invocation' });
  assert.equal(f.store.reserve(owner, replacement.recordId, 801).code, 'stale-record');
});

test('a late callback from an orphaned child cannot change the dead supervisor record', async t => {
  const f = await database(t);
  const session = captured(f);
  assert.deepEqual(f.store.report(owner, session.token, { event: 'invalidate', generation: 0, sequence: 1 }, {}), {
    ok: false, code: 'owner-gone',
  });
  assert.equal(f.store.status(owner.coreId).invocations[0].recordId, session.recordId);
});

test('a persisted owner does not inherit liveness from an unrelated process with its PID', async t => {
  const f = scratch(t);
  const { openStore } = await import(runtimeUrl);
  const source = exact(f.cwd);
  const supervisor = subprocess(['--input-type=module', '-e', `
    import { openStore } from ${JSON.stringify(runtimeUrl.href)};
    const store = openStore(${JSON.stringify(f.db)});
    const owner = ${JSON.stringify(owner)};
    const entry = store.start(owner, 'claude', process.pid, true);
    const report = store.report(owner, entry.token, ${JSON.stringify(source)}, {});
    console.log(JSON.stringify({ ...report, invocationId: entry.id, token: entry.token }));
    process.stdin.resume();
  `], { cwd: f.cwd, env: childEnv(f) });
  try {
    let response = '';
    for await (const chunk of supervisor.child.stdout.iterator({ destroyOnReturn: false })) {
      response += chunk;
      if (response.includes('\n')) break;
    }
    const entry = JSON.parse(response);
    assert.equal(entry.ok, true);
    const store = openStore(f.db);
    f.connections.push(store);
    assert.match(store.invocation(entry.invocationId).owner_lifetime, /^[a-f0-9]{32}$/u);
    assert.equal(store.status(owner.coreId).invocations[0].ownerAlive, true);
    assert.equal(store.reserve(owner, entry.recordId, process.pid).code, 'owner-live');
    supervisor.child.stdin.end();
    assert.equal((await supervisor.finished).code, 0);
    assert.notEqual(supervisor.child.pid, process.pid);
    const raw = new DatabaseSync(f.db);
    try { raw.prepare('UPDATE invocations SET pid = ? WHERE id = ?').run(process.pid, entry.invocationId); }
    finally { raw.close(); }
    assert.equal(process.kill(process.pid, 0), true);
    const reopened = openStore(f.db);
    f.connections.push(reopened);
    assert.equal(reopened.status(owner.coreId).invocations[0].ownerAlive, false);
    assert.equal(reopened.status(owner.coreId).invocations[0].canCopy, true);
    assert.equal(reopened.report(owner, entry.token, { ...source, generation: 1, sequence: 2 }, {}).code, 'owner-gone');
    const updatePhase = phase => {
      const db = new DatabaseSync(f.db);
      try { db.prepare('UPDATE invocations SET phase = ? WHERE id = ?').run(phase, entry.invocationId); }
      finally { db.close(); }
    };
    updatePhase('unconfirmed');
    assert.equal(reopened.status(owner.coreId).invocations[0].canResolve, true);
    updatePhase('active');
    assert.equal(reopened.reserve(owner, entry.recordId, process.pid).phase, 'pending');
  } finally {
    supervisor.child.stdin.end();
    await supervisor.finished;
  }
});

test('a legacy owner with unavailable lifetime evidence remains conservatively live', async t => {
  const f = await database(t);
  const source = captured(f, owner, process.pid);
  const { openStore } = await import(runtimeUrl);
  const store = openStore(f.db);
  f.connections.push(store);
  assert.equal(store.status(owner.coreId).invocations[0].ownerAlive, true);
  assert.equal(store.status(owner.coreId).invocations[0].canCopy, false);
  assert.equal(store.reserve(owner, source.recordId, process.pid).code, 'owner-live');
});

test('ask requires an explicit decision for the current attempt and revision', async t => {
  const f = await database(t);
  const source = captured(f);
  f.alive.add(701);
  assert.equal(f.store.reserve(owner, source.recordId, 801).code, 'owner-live');
  f.alive.delete(701);
  f.alive.add(801);
  const pending = f.store.reserve(owner, source.recordId, 801);
  assert.equal(pending.phase, 'pending');
  assert.equal(f.store.prepare(pending.id, {}).code, 'decision-required');
  assert.equal(syncCli(f, ['decide', pending.id, `${pending.revision + 1}`, 'resume']).output.code, 'stale-decision');
  assert.equal(f.store.status(owner.coreId).invocations[0].phase, 'pending');
  assert.equal(f.store.decide(pending.id, pending.revision, 'resume').ok, true);
  assert.equal(f.store.decide(pending.id, pending.revision, 'skip').code, 'stale-decision');
  const prepared = f.store.prepare(pending.id, {});
  assert.deepEqual(prepared.command, { ok: true, argv: ['claude', '--resume', first], cwd: realpathSync.native(f.cwd), env: {} });
  assert.equal(f.store.prepare(pending.id, {}).code, 'already-attempted');
});

test('policy revisions invalidate pending approvals and workspace-only consumes a replay without launch', async t => {
  const f = await database(t);
  const source = captured(f);
  const pending = f.store.reserve(owner, source.recordId, 801);
  f.alive.add(801);
  assert.equal(syncCli(f, ['policy', owner.coreId, 'workspace-only', '0']).output.mode, 'workspace-only');
  assert.equal(syncCli(f, ['policy', owner.coreId, 'auto', '0']).output.code, 'stale-policy');
  assert.equal(syncCli(f, ['policy', 'other-core']).output.mode, 'ask');
  assert.equal(f.store.decide(pending.id, pending.revision, 'resume').code, 'policy-changed');
  const workspace = captured(f, other, 702, second);
  assert.equal(f.store.reserve(other, workspace.recordId, 802).phase, 'workspace-only');
  assert.equal(f.store.reserve(other, workspace.recordId, 803).code, 'already-attempted');
});

test('concurrent processes cannot claim the same exact session in two panes', async t => {
  const f = await database(t);
  assert.equal(f.store.policy(owner.coreId, 'auto', 0).ok, true);
  const sources = [captured(f), captured(f, other, 702)];
  const workers = [owner, other].map((address, index) => subprocess(['--input-type=module', '-e', `
    import { openStore } from ${JSON.stringify(runtimeUrl.href)};
    const store = openStore(${JSON.stringify(f.db)}, { isAlive: pid => pid !== 701 && pid !== 702 });
    try { console.log(JSON.stringify(store.reserve(${JSON.stringify(address)}, ${JSON.stringify(sources[index].recordId)}, process.pid))); }
    finally { store.close(); }
  `]));
  const outcomes = await Promise.all(workers.map(worker => worker.finished));
  const results = outcomes.map(result => {
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  });
  assert.deepEqual(results.map(result => result.phase ?? result.code).sort(), ['approved', 'duplicate-session']);
});

test('live Pi sessions reserve canonical file and profile identity while keeping the reported recipe', async t => {
  const f = await database(t);
  const directory = join(f.cwd, 'real sessions');
  const alias = join(f.cwd, 'linked sessions');
  mkdirSync(directory);
  symlinkSync(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const file = join(directory, 'saved.jsonl');
  const aliasedFile = join(alias, 'saved.jsonl');
  writeFileSync(file, '{}\n');
  // Both the environment profile and a launch-context override use the alias.
  const publish = (address, pid, value, profile) => {
    f.alive.add(pid);
    const invocation = f.store.start(address, 'pi', pid, true);
    const env = { PI_CODING_AGENT_DIR: profile };
    const report = f.store.report(address, invocation.token, {
      ...exact(f.cwd), locator: { kind: 'file', value }, profileEnv: env, launchContext: { sessionDir: profile },
    }, env);
    assert.equal(report.ok, true);
    return report.recordId;
  };
  const source = publish(owner, 701, file, directory);
  publish(other, 702, aliasedFile, alias);
  const live = f.store.status(owner.coreId, other.terminalId).invocations[0];
  assert.deepEqual(live.manualCommand, {
    argv: ['pi', '--session-dir', alias, '--session', aliasedFile], cwd: f.cwd, env: { PI_CODING_AGENT_DIR: alias },
    unsetEnv: ['PI_CODING_AGENT_SESSION_DIR'],
  });
  f.alive.delete(701);
  assert.equal(f.store.reserve(owner, source, 801).code, 'duplicate-session');
  assert.equal(f.store.status(owner.coreId, owner.terminalId).invocations[0].canCopy, false);
  f.alive.delete(702);
  assert.equal(f.store.status(owner.coreId, owner.terminalId).invocations[0].canCopy, false);
});

async function piBinding(f, address, pid, file, sessionDir) {
  const { createPiCapture } = await import(new URL('./capture-pi.ts', runtimeUrl));
  f.alive.add(pid);
  const entry = f.store.start(address, 'pi', pid, true);
  const handlers = new Map();
  let capture;
  createPiCapture({
    profileEnv: {}, launchContext: {},
    report: async event => {
      capture = f.store.report(address, entry.token, event, {});
      return capture;
    },
  })({ on: (event, handler) => handlers.set(event, handler) });
  await handlers.get('session_start')({}, {
    cwd: f.cwd, mode: 'tui',
    sessionManager: { getHeader: () => ({ cwd: f.cwd }), getSessionDir: () => sessionDir, getSessionFile: () => file },
  });
  assert.equal(capture?.ok, true);
  return capture;
}

test('two live Pi bindings with different active session directories own the same exact file', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const a = join(f.cwd, 'sessions A');
  const b = join(f.cwd, 'sessions B');
  mkdirSync(a);
  mkdirSync(b);
  const sharedFile = join(a, 'shared.jsonl');
  writeFileSync(sharedFile, '{"type":"session"}\n');
  const firstBinding = await piBinding(f, owner, 701, sharedFile, a);
  await piBinding(f, other, 702, sharedFile, b);
  assert.deepEqual(f.store.status(owner.coreId).invocations.map(row => row.manualCommand.argv), [
    ['pi', '--session-dir', a, '--session', sharedFile],
    ['pi', '--session-dir', b, '--session', sharedFile],
  ]);
  f.alive.delete(701);
  assert.deepEqual(f.store.reserve(owner, firstBinding.recordId, 801), { ok: false, code: 'duplicate-session' });
});

test('a Pi binding opened after the recovery claim blocks spawn across different session directories', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const a = join(f.cwd, 'sessions A');
  const b = join(f.cwd, 'sessions B');
  mkdirSync(a);
  mkdirSync(b);
  const sharedFile = join(a, 'shared.jsonl');
  writeFileSync(sharedFile, '{"type":"session"}\n');
  const firstBinding = await piBinding(f, owner, 701, sharedFile, a);
  f.alive.delete(701);
  f.alive.add(801);
  const attempt = f.store.reserve(owner, firstBinding.recordId, 801);
  const prepared = f.store.prepare(attempt.id, {});
  assert.equal(prepared.ok, true);
  await piBinding(f, other, 702, sharedFile, b);
  assert.deepEqual(f.store.allowSpawn(attempt.id, prepared.command), { ok: false, code: 'duplicate-session' });
});

test('Pi uses a hard-linked file identity at claim and final spawn', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const file = join(f.cwd, 'first.jsonl');
  const alias = join(f.cwd, 'second.jsonl');
  writeFileSync(file, '{}\n');
  linkSync(file, alias);
  const source = await piBinding(f, owner, 701, file, f.cwd);
  f.alive.delete(701);
  f.alive.add(801);
  const attempt = f.store.reserve(owner, source.recordId, 801);
  const prepared = f.store.prepare(attempt.id, {});
  assert.equal(prepared.ok, true);
  assert.equal(prepared.command.argv.at(-1), realpathSync.native(file));
  const competing = await piBinding(f, other, 702, alias, f.cwd);
  assert.equal(f.store.status(owner.coreId, other.terminalId).invocations[0].manualCommand.argv.at(-1), alias);
  assert.deepEqual(f.store.allowSpawn(attempt.id, prepared.command), { ok: false, code: 'duplicate-session' });
  const raw = new DatabaseSync(f.db);
  try {
    // A still-running staged v4 helper can only write the canonical path key.
    raw.prepare('UPDATE invocations SET pi_file_key = NULL WHERE record_id = ?').run(competing.recordId);
  } finally { raw.close(); }
  const third = { ...owner, terminalId: 't3' };
  const pendingSource = await piBinding(f, third, 703, file, f.cwd);
  f.alive.delete(703);
  assert.deepEqual(f.store.reserve(third, pendingSource.recordId, 802), { ok: false, code: 'duplicate-session' });
  assert.equal(f.store.status(owner.coreId, other.terminalId).invocations[0].recordId, competing.recordId);
});

test('schema v3 Pi bindings are reindexed under the same file ownership key', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const a = join(f.cwd, 'sessions A');
  const b = join(f.cwd, 'sessions B');
  mkdirSync(a);
  mkdirSync(b);
  const sharedFile = join(a, 'shared.jsonl');
  writeFileSync(sharedFile, '{"type":"session"}\n');
  const first = await piBinding(f, owner, 701, sharedFile, a);
  await piBinding(f, other, 702, sharedFile, b);
  const raw = new DatabaseSync(f.db);
  try {
    raw.exec(`DROP INDEX exact_session;
      ALTER TABLE invocations DROP COLUMN session_key;
      ALTER TABLE invocations DROP COLUMN pi_file_key;
      CREATE INDEX exact_session ON invocations (core_id, exact_key);
      PRAGMA user_version = 3`);
  } finally { raw.close(); }
  const reopened = f.open();
  f.connections.push(reopened);
  f.alive.delete(701);
  assert.equal(reopened.reserve(owner, first.recordId, 801).code, 'duplicate-session');
  assert.deepEqual(reopened.status(owner.coreId, other.terminalId).invocations[0].manualCommand.argv,
    ['pi', '--session-dir', b, '--session', sharedFile]);
});

test('a v3 pinned Pi replay can restore its missing ownership key after the source alias moves', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const a = join(f.cwd, 'directory A');
  const b = join(f.cwd, 'directory B');
  const alias = join(f.cwd, 'old alias');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const dir of [a, b]) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'saved.jsonl'), '{}\n');
  }
  symlinkSync(a, alias, linkType);
  const source = await piBinding(f, owner, 701, join(alias, 'saved.jsonl'), a);
  f.alive.delete(701);
  f.alive.add(801);
  const attempt = f.store.reserve(owner, source.recordId, 801);
  const prepared = f.store.prepare(attempt.id, {});
  assert.equal(f.store.allowSpawn(attempt.id, prepared.command).ok, true);
  f.store.ackSpawn(attempt.id);
  const pin = f.store.invocation(attempt.id).pinned_key;
  assert.equal(typeof pin, 'string');
  unlinkSync(alias);
  symlinkSync(b, alias, linkType);

  const raw = new DatabaseSync(f.db);
  try {
    raw.exec(`DROP INDEX exact_session;
      ALTER TABLE invocations DROP COLUMN session_key;
      ALTER TABLE invocations DROP COLUMN pi_file_key;
      CREATE INDEX exact_session ON invocations (core_id, exact_key);
      PRAGMA user_version = 3`);
  } finally { raw.close(); }
  const reopened = f.open();
  f.connections.push(reopened);
  assert.equal(reopened.invocation(attempt.id).session_key, null);
  const event = {
    ...exact(f.cwd), locator: { kind: 'file', value: join(a, 'saved.jsonl') }, launchContext: { sessionDir: a },
  };
  assert.equal(reopened.report(other, prepared.token, event, {}).code, 'wrong-owner');
  assert.equal(reopened.report(owner, '0'.repeat(64), event, {}).code, 'invalid-token');
  assert.equal(reopened.report(owner, prepared.token, { ...event, cwd: b }, {}).code, 'session-mismatch');
  assert.equal(reopened.report(owner, prepared.token, { ...event, locator: { kind: 'file', value: join(b, 'saved.jsonl') } }, {}).code, 'session-mismatch');
  const setPin = value => {
    const update = new DatabaseSync(f.db);
    try { update.prepare('UPDATE invocations SET pinned_key = ? WHERE id = ?').run(value, attempt.id); }
    finally { update.close(); }
  };
  setPin(null);
  assert.equal(reopened.report(owner, prepared.token, event, {}).code, 'session-mismatch');
  setPin(pin);
  assert.equal(reopened.invocation(attempt.id).session_key, null);
  const before = await piBinding(f, other, 702, join(b, 'saved.jsonl'), b);
  f.alive.delete(702);
  assert.equal(reopened.reserve(other, before.recordId, 802).code, 'duplicate-session');

  const confirmed = reopened.report(owner, prepared.token, event, {});
  assert.equal(confirmed.ok, true);
  const active = reopened.invocation(attempt.id);
  assert.equal(active.phase, 'active');
  assert.match(active.session_key, /^[a-f0-9]{64}$/u);
  const third = { ...owner, terminalId: 't3' };
  const after = await piBinding(f, third, 703, join(b, 'saved.jsonl'), b);
  f.alive.delete(703);
  assert.equal(reopened.reserve(third, after.recordId, 803).phase, 'approved');
});

test('retargeting a file alias cannot change an armed generation in place', async t => {
  const f = await database(t);
  const directory = join(f.cwd, 'origin');
  const replacement = join(f.cwd, 'replacement');
  const alias = join(f.cwd, 'alias');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const dir of [directory, replacement]) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'saved.jsonl'), '{}\n');
  }
  symlinkSync(directory, alias, linkType);
  f.alive.add(701);
  const invocation = f.store.start(owner, 'pi', 701, true);
  const original = { ...exact(f.cwd), locator: { kind: 'file', value: join(alias, 'saved.jsonl') } };
  const armed = f.store.report(owner, invocation.token, original, {});
  assert.equal(f.store.nativeRecord(invocation.id).recordId, armed.recordId);
  unlinkSync(alias);
  symlinkSync(replacement, alias, linkType);
  const repeated = f.store.report(owner, invocation.token, { ...original, generation: armed.generation, sequence: 2 }, {});
  assert.equal(repeated.code, 'invalidate-required');
  assert.equal(f.store.nativeRecord(invocation.id), null);
});

test('native replay pins the session and profile when a junction changes after the receiver gets argv', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const a = join(f.cwd, 'directory A');
  const b = join(f.cwd, 'directory B');
  const alias = join(f.cwd, 'changing alias');
  const stableAlias = join(f.cwd, 'equivalent alias');
  const filename = 'same.jsonl';
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const [directory, label] of [[a, 'A'], [b, 'B']]) {
    mkdirSync(join(directory, 'profile'), { recursive: true });
    writeFileSync(join(directory, filename), label);
  }
  symlinkSync(a, alias, linkType);
  symlinkSync(a, stableAlias, linkType);
  const publish = (address, pid, directory, launcher) => {
    f.alive.add(pid);
    const entry = f.store.start(address, 'pi', pid, true, launcher);
    const env = { PI_CODING_AGENT_DIR: join(directory, 'profile') };
    const report = f.store.report(address, entry.token, {
      ...exact(f.cwd), locator: { kind: 'file', value: join(directory, filename) },
      profileEnv: env, launchContext: { sessionDir: directory },
    }, env);
    assert.equal(report.ok, true);
    return report.recordId;
  };
  // The replay subprocess checks OS liveness, so use a reaped child as its prior owner.
  const predecessor = spawnSync(process.execPath, ['-e', ''], { cwd: f.cwd, env: childEnv(f), timeout: 5000 });
  assert.ifError(predecessor.error);
  assert.equal(predecessor.status, 0);
  assert(predecessor.pid > 0);
  publish(other, process.pid, b);

  const ready = join(f.cwd, 'argv.json');
  const openFile = join(f.cwd, 'open-file');
  const evidence = join(f.cwd, 'evidence.json');
  const agent = `
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const paths = process.argv.slice(2);
    const word = name => paths[paths.indexOf(name) + 1];
    const locator = word('--session');
    fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ locator, sessionDir: word('--session-dir'), profile: process.env.PI_CODING_AGENT_DIR }));
    const callback = (directory, sessionDir, sequence) => {
      const event = { event: 'exact', generation: 0, sequence, automatic: false, cwd: process.cwd(),
        locator: { kind: 'file', value: require('node:path').join(directory, ${JSON.stringify(filename)}) },
        profileEnv: { PI_CODING_AGENT_DIR: require('node:path').join(${JSON.stringify(stableAlias)}, 'profile') }, launchContext: { sessionDir } };
      const result = spawnSync(process.env.KAVEX_RECOVERY_NODE, [process.env.KAVEX_RECOVERY_RUNTIME, 'report'], {
        input: JSON.stringify(event), encoding: 'utf8',
      });
      return JSON.parse(result.stdout);
    };
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(openFile)})) return;
      clearInterval(timer);
      fs.writeFileSync(${JSON.stringify(evidence)}, JSON.stringify({ opened: fs.readFileSync(locator, 'utf8'),
        wrong: callback(${JSON.stringify(alias)}, ${JSON.stringify(stableAlias)}, 1),
        wrongProfile: callback(${JSON.stringify(stableAlias)}, ${JSON.stringify(alias)}, 2),
        exact: callback(${JSON.stringify(stableAlias)}, ${JSON.stringify(stableAlias)}, 3) }));
    }, 20);
  `;
  const { program, env } = syntheticProgram(f, 'pi', '1.7.0', agent);
  const target = realpathSync.native(program);
  const stat = statSync(target, { bigint: true });
  const source = publish(owner, predecessor.pid, alias, JSON.stringify({ path: program, target, fileKey: `${stat.dev}:${stat.ino}` }));
  f.alive.delete(predecessor.pid);
  assert.equal(f.store.status(owner.coreId, owner.terminalId).invocations[0].manualCommand.argv.at(-1), join(alias, filename));
  const run = subprocess(['--input-type=module', '-e', `
    process.stdout.isTTY = true;
    process.argv = [process.execPath, ${JSON.stringify(runtime)}, 'recover', ${JSON.stringify(source)}];
    await import(${JSON.stringify(runtimeUrl.href)});
  `], { cwd: f.cwd, env: { ...env, OSC7577_TOKEN: 'synthetic-native-pty' } });
  try {
    await waitFor(() => existsSync(ready));
    const received = JSON.parse(readFileSync(ready, 'utf8'));
    unlinkSync(alias);
    symlinkSync(b, alias, linkType);
    writeFileSync(openFile, '');
    const result = await run.finished;
    assert.equal(result.code, 0, result.stderr);
    const observed = JSON.parse(readFileSync(evidence, 'utf8'));
    assert.equal(observed.opened, 'A');
    assert.deepEqual(received, { locator: realpathSync.native(join(a, filename)), sessionDir: realpathSync.native(a), profile: realpathSync.native(join(a, 'profile')) });
    assert.equal(observed.wrong.code, 'session-mismatch');
    assert.equal(observed.wrongProfile.code, 'session-mismatch');
    assert.equal(observed.exact.ok, true);
  } finally {
    writeFileSync(openFile, '');
    await run.finished;
  }
});

test('managed Pi replay uses the shell-selected launcher outside PATH and probes its version again', async t => {
  for (const updated of [false, true]) {
    await t.test(updated ? 'updated launcher declines even with a supported Pi on PATH' : 'same-version Pi on PATH is ignored', async t => {
      const f = scratch(t);
      const bin = join(f.cwd, 'explicit launcher');
      const pathBin = join(f.cwd, 'competing path');
      mkdirSync(bin);
      mkdirSync(pathBin);
      const saved = join(realpathSync.native(f.cwd), 'saved.jsonl');
      writeFileSync(saved, '{}\n');
      const ready = join(f.cwd, 'ready');
      const released = join(f.cwd, 'released');
      const competitor = join(f.cwd, 'competitor');
      const exactEvent = { ...exact(realpathSync.native(f.cwd)), locator: { kind: 'file', value: saved } };
      const selected = syntheticProgram({ ...f, cwd: bin }, 'pi', '1.7.0', `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const { spawnSync } = require('node:child_process');
        const args = process.argv.slice(2);
        assert.equal(args[0], '--extension');
        if (args[2] === '--session') {
          assert.deepEqual(args.slice(2), ['--session', ${JSON.stringify(saved)}]);
          console.log('selected launcher received exact argv');
        } else {
          const reply = spawnSync(process.env.KAVEX_RECOVERY_NODE, [process.env.KAVEX_RECOVERY_RUNTIME, 'report'], {
            input: JSON.stringify(${JSON.stringify(exactEvent)}), encoding: 'utf8',
          });
          assert.equal(reply.status, 0, reply.stderr || reply.stdout);
          fs.writeFileSync(${JSON.stringify(ready)}, reply.stdout);
          const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(released)})) clearInterval(timer); }, 20);
        }
      `);
      const onPath = syntheticProgram({ ...f, cwd: pathBin }, 'pi', '1.7.0', 'process.exit(77)');
      const hook = process.platform === 'win32' ? `@echo selected>"${competitor}"\r\n` : `printf selected >'${competitor.replaceAll("'", "'\\''")}'\n`;
      const shim = readFileSync(onPath.program, 'utf8');
      writeFileSync(onPath.program, process.platform === 'win32' ? hook + shim : shim.replace('#!/bin/sh\n', '#!/bin/sh\n' + hook));
      const env = { ...selected.env, ...childEnv(f), PATH: pathBin, OSC7577_TOKEN: 'synthetic-native-pty' };
      const bootstrap = `
        process.stdout.isTTY = true;
        await import(${JSON.stringify(runtimeUrl.href)});
      `;
      const cli = (...args) => ['--input-type=module', '-e', bootstrap, runtime, ...args];
      const started = subprocess(cli('start', 'pi', '--', selected.program), { cwd: f.cwd, env });
      let recordId;
      try {
        await Promise.race([
          waitFor(() => {
            try { recordId = JSON.parse(readFileSync(ready, 'utf8')).recordId; return Boolean(recordId); } catch { return false; }
          }),
          started.finished.then(result => assert.fail(JSON.stringify(result))),
        ]);
        assert.equal(syncCli(f, ['status', owner.coreId]).output.invocations[0].automatic, true);
        assert.equal(started.child.kill('SIGKILL'), true);
      } finally {
        writeFileSync(released, '');
        await started.finished;
      }
      assert.equal(syncCli(f, ['policy', owner.coreId, 'auto', '0']).output.ok, true);
      if (updated) writeFileSync(selected.program, readFileSync(selected.program, 'utf8').replace('1.7.0', '1.8.0'));
      const replay = spawnSync(process.execPath, cli('recover', recordId), { cwd: f.cwd, env, encoding: 'utf8', timeout: cliTimeout });
      assert.ifError(replay.error);
      assert.equal(existsSync(competitor), false);
      if (updated) {
        assert.match(replay.stderr, /capture integration is unavailable/);
        assert.doesNotMatch(replay.stdout, /received exact argv/);
        assert.equal(syncCli(f, ['status', owner.coreId]).output.invocations[0].detail, 'capture-unavailable');
      } else {
        assert.equal(replay.status, 0, replay.stderr);
        assert.match(replay.stdout, /selected launcher received exact argv/);
      }
    });
  }
});

test('reopening v1 indexes an existing alias for duplicate detection and requires a fresh capture before replay', async t => {
  const f = await database(t);
  const directory = join(f.cwd, 'directory');
  const alias = join(f.cwd, 'alias');
  mkdirSync(directory);
  symlinkSync(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const file = join(directory, 'saved.jsonl');
  const aliasFile = join(alias, 'saved.jsonl');
  writeFileSync(file, '{}\n');
  f.alive.add(701);
  const invocation = f.store.start(owner, 'pi', 701, true);
  const event = { ...exact(f.cwd), locator: { kind: 'file', value: aliasFile } };
  const source = f.store.report(owner, invocation.token, event, {});
  const legacyPath = process.platform === 'win32' ? normalize(aliasFile).toLowerCase() : normalize(aliasFile);
  const legacyKey = createHash('sha256').update(JSON.stringify(['pi', 'file', legacyPath, {}, null, null])).digest('hex');
  const raw = new DatabaseSync(f.db);
  try {
    raw.prepare('UPDATE invocations SET exact_key = ? WHERE id = ?').run(legacyKey, invocation.id);
    raw.exec(`DROP INDEX exact_session;
      ALTER TABLE invocations DROP COLUMN session_key;
      ALTER TABLE invocations DROP COLUMN pi_file_key;
      CREATE INDEX exact_session ON invocations (core_id, exact_key);
      ALTER TABLE invocations DROP COLUMN pinned_key;
      ALTER TABLE invocations DROP COLUMN spawned_ms;
      PRAGMA user_version = 1`);
  } finally { raw.close(); }
  const reopened = f.open();
  f.connections.push(reopened);
  assert.equal(reopened.invocation(invocation.id).spawned_ms, null);
  assert.equal(reopened.nativeRecord(invocation.id), null);
  assert.equal(reopened.status(owner.coreId, owner.terminalId).invocations[0].manualCommand.argv.at(-1), aliasFile);
  f.alive.add(702);
  const secondOwner = reopened.start(other, 'pi', 702, true);
  const competing = reopened.report(other, secondOwner.token, { ...event, locator: { kind: 'file', value: file } }, {});
  f.alive.delete(702);
  assert.equal(reopened.reserve(other, competing.recordId, 801).code, 'duplicate-session');
  const fresh = reopened.report(owner, invocation.token, { ...event, generation: source.generation, sequence: 2 }, {});
  assert.notEqual(fresh.recordId, source.recordId);
  assert.equal(reopened.nativeRecord(invocation.id).recordId, fresh.recordId);
});

test('two startup slots apply across core namespaces and a queued launch can take a freed slot', async t => {
  const f = await database(t);
  const anotherCore = { ...owner, coreId: 'scratch-other-core' };
  const third = { ...owner, terminalId: 't3' };
  for (const coreId of [owner.coreId, anotherCore.coreId]) f.store.policy(coreId, 'auto', 0);
  const addresses = [owner, anotherCore, third];
  const reports = addresses.map((address, index) => captured(f, address, 701 + index, index === 2 ? second : first));
  const launches = reports.map((report, index) => {
    const pid = 801 + index;
    f.alive.add(pid);
    return f.store.reserve(addresses[index], report.recordId, pid);
  });
  const firstPrepared = f.store.prepare(launches[0].id, {});
  assert.equal(f.store.allowSpawn(launches[0].id, firstPrepared.command).ok, true);
  f.alive.delete(801);
  assert.equal(f.store.prepare(launches[1].id, {}).ok, true);
  assert.equal(f.store.prepare(launches[2].id, {}).code, 'startup-queued');
  const queued = f.store.status(owner.coreId, third.terminalId).invocations[0];
  assert.equal(queued.detail, 'startup-queued');
  f.advance(120_000);
  assert.equal(f.store.prepare(launches[2].id, {}).code, 'startup-queued');
  assert.equal(f.store.status(owner.coreId, third.terminalId).invocations[0].revision, queued.revision);
  const orphan = f.store.status(owner.coreId, owner.terminalId).invocations[0];
  assert.equal(f.store.decide(orphan.attemptId, orphan.revision, 'resolve').phase, 'resolved');
  assert.equal(f.store.prepare(launches[2].id, {}).ok, true);
});

test('acknowledged startup releases its slot at the capture deadline but retains the live session', async t => {
  const f = await database(t);
  const third = { ...owner, terminalId: 't3' };
  const spare = { ...owner, terminalId: 't4' };
  f.store.policy(owner.coreId, 'auto', 0);
  const addresses = [owner, other, third];
  const ids = [first, second, 'baac1234-1234-1234-1234-123456789abc'];
  const launches = addresses.map((address, index) => {
    const pid = 801 + index;
    const source = captured(f, address, 701 + index, ids[index]);
    f.alive.add(pid);
    return f.store.reserve(address, source.recordId, pid);
  });
  for (const launch of launches.slice(0, 2)) {
    const prepared = f.store.prepare(launch.id, {});
    assert.equal(f.store.allowSpawn(launch.id, prepared.command).ok, true);
  }
  f.advance(5000);
  f.store.ackSpawn(launches[0].id);
  f.store.ackSpawn(launches[1].id);
  f.advance(29_999);
  assert.equal(f.store.prepare(launches[2].id, {}).code, 'startup-queued');
  assert.equal(f.store.status(owner.coreId, owner.terminalId).invocations[0].needsAttention, false);
  f.advance(1);
  assert.equal(f.store.prepare(launches[2].id, {}).ok, true);
  const waiting = f.store.status(owner.coreId, owner.terminalId).invocations[0];
  assert.equal(waiting.phase, 'awaiting-capture');
  assert.equal(waiting.ownerAlive, true);
  assert.equal(waiting.needsAttention, true);
  const sameSession = captured(f, spare, 705);
  assert.equal(f.store.reserve(spare, sameSession.recordId, 805).code, 'duplicate-session');
});

test('a policy change during launch preparation vetoes the child and releases the startup slot', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const source = captured(f);
  const launch = f.store.reserve(owner, source.recordId, 801);
  f.alive.add(801);
  const prepared = f.store.prepare(launch.id, {});
  assert.equal(prepared.ok, true);
  f.store.policy(owner.coreId, 'workspace-only', 1);
  assert.equal(f.store.allowSpawn(launch.id, prepared.command).code, 'policy-changed');
  assert.equal(f.store.status(owner.coreId).invocations[0].phase, 'skipped');
});

test('a dead metadata probe can release its slot and reservation before the child-spawn boundary', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const source = captured(f);
  const launch = f.store.reserve(owner, source.recordId, 801);
  f.alive.add(801);
  assert.equal(f.store.prepare(launch.id, {}).ok, true);
  assert.equal(f.store.status(owner.coreId).invocations[0].phase, 'starting');
  f.alive.delete(801);
  const duplicate = captured(f, other, 702);
  assert.equal(f.store.reserve(other, duplicate.recordId, 802).phase, 'approved');
});

test('a dead pre-spawn owner releases its duplicate reservation but cannot replay its source', async t => {
  const f = await database(t);
  const source = captured(f);
  const pending = f.store.reserve(owner, source.recordId, 801);
  assert.equal(pending.phase, 'pending');
  const duplicate = captured(f, other, 702);
  assert.equal(f.store.reserve(other, duplicate.recordId, 803).phase, 'pending');
  assert.equal(f.store.prepare(pending.id, {}).code, 'owner-gone');
  assert.equal(f.store.status(owner.coreId, owner.terminalId).invocations[0].phase, 'abandoned');
  assert.equal(f.store.reserve(owner, source.recordId, 802).code, 'already-attempted');
});

test('a superseded possibly spawned attempt requires revisioned manual resolution', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const source = captured(f);
  const launch = f.store.reserve(owner, source.recordId, 801);
  f.alive.add(801);
  const prepared = f.store.prepare(launch.id, {});
  assert.equal(f.store.allowSpawn(launch.id, prepared.command).ok, true);
  const live = f.store.status(owner.coreId).invocations[0];
  assert.equal(f.store.decide(launch.id, live.revision, 'resolve').code, 'owner-live');
  f.alive.delete(801);
  assert.equal(f.store.start(owner, 'claude', 901, true).ok, true);
  const [unresolved] = f.store.status(owner.coreId).unresolvedAttempts;
  assert.equal(unresolved.attemptId, launch.id);
  assert.equal(unresolved.canResolve, true);
  assert.equal(f.store.decide(launch.id, live.revision, 'resolve').code, 'stale-decision');
  assert.equal(f.store.decide(launch.id, unresolved.revision, 'resolve').phase, 'resolved');
  assert.deepEqual(f.store.status(owner.coreId).unresolvedAttempts, []);
  assert.equal(f.store.reserve(owner, source.recordId, 903).code, 'already-attempted');
  f.advance(60_001);
  const duplicate = captured(f, other, 702);
  assert.equal(f.store.reserve(other, duplicate.recordId, 804).phase, 'approved');
});

test('status allows copy after resolution and checks live and hidden competing owners', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const current = () => f.store.status(owner.coreId, owner.terminalId, owner.enrollmentId);
  const lookup = () => current().invocations[0];
  const source = captured(f);
  f.alive.add(701);
  assert.equal(lookup().canCopy, false);
  f.alive.delete(701);
  assert.equal(lookup().canCopy, true);
  const attempt = f.store.reserve(owner, source.recordId, 801);
  f.alive.add(801);
  const prepared = f.store.prepare(attempt.id, {});
  assert.equal(f.store.allowSpawn(attempt.id, prepared.command).ok, true);
  assert.equal(lookup().canCopy, false);
  f.alive.delete(801);
  const uncertain = lookup();
  assert.equal(uncertain.canResolve, true);
  assert.equal(uncertain.canCopy, false);
  assert.equal(f.store.decide(uncertain.attemptId, uncertain.revision, 'resolve').phase, 'resolved');
  assert.equal(lookup().canCopy, true);

  const competing = captured(f, other, 702);
  f.alive.add(702);
  assert.equal(lookup().canCopy, false);
  f.alive.delete(702);
  f.advance(60_001);
  const laterAttempt = f.store.reserve(other, competing.recordId, 802);
  f.alive.add(802);
  const later = f.store.prepare(laterAttempt.id, {});
  assert.equal(f.store.allowSpawn(laterAttempt.id, later.command).ok, true);
  f.alive.delete(802);
  assert.equal(f.store.start(other, 'claude', 901, true).ok, true);
  assert.deepEqual(current().unresolvedAttempts, []);
  assert.equal(lookup().canCopy, false);
  const [hidden] = f.store.status(owner.coreId).unresolvedAttempts;
  assert.equal(hidden.attemptId, laterAttempt.id);
  assert.equal(f.store.decide(hidden.attemptId, hidden.revision, 'resolve').phase, 'resolved');
  assert.equal(lookup().canCopy, true);
});

test('manual Copy for a changed profile explicitly removes absent Pi overrides', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const saved = join(f.cwd, 'saved.jsonl');
  const selected = join(f.cwd, 'other profile');
  writeFileSync(saved, '{}\n');
  mkdirSync(selected);
  const session = await piBinding(f, owner, 701, saved, f.cwd);
  f.alive.delete(701);
  f.alive.add(801);
  const attempt = f.store.reserve(owner, session.recordId, 801);
  assert.equal(f.store.prepare(attempt.id, { PI_CODING_AGENT_DIR: selected }).code, 'profile-changed');
  const blocked = f.store.status(owner.coreId, owner.terminalId).invocations[0];
  assert.equal(blocked.canCopy, true);
  assert.deepEqual(blocked.manualCommand, {
    argv: ['pi', '--session-dir', f.cwd, '--session', saved], cwd: f.cwd, env: {},
    unsetEnv: ['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'],
  });
});

test('lazy or injected recipes cannot reserve or introduce arbitrary argv, tokens or profile environment', async t => {
  const f = await database(t);
  const invocation = f.store.start(owner, 'pi', 701, true);
  f.alive.add(701);
  const lazy = { ...exact(f.cwd), locator: { kind: 'file', value: join(f.cwd, 'not-saved.jsonl') } };
  assert.equal(f.store.report(owner, invocation.token, lazy, {}).code, 'session-file-unavailable');
  writeFileSync(lazy.locator.value, '{}\n');
  assert.equal(f.store.report(owner, invocation.token, { ...lazy, launcher: process.execPath }, {}).code, 'invalid-event');
  assert.equal(f.store.report(owner, invocation.token, { ...lazy, launchContext: { launcher: process.execPath } }, {}).code, 'invalid-launch-context');
  assert.equal(f.store.status(owner.coreId).invocations[0].phase, 'unknown');
  const source = captured(f, other, 702);
  assert.equal(f.store.reserve({ ...other, coreId: 'other-core' }, source.recordId, 801).code, 'wrong-owner');
  assert.equal(f.store.reserve({ ...other, enrollmentId: 'old-enrollment' }, source.recordId, 801).code, 'wrong-owner');
  const raw = new DatabaseSync(f.db);
  try {
    raw.prepare('UPDATE recipes SET payload = ? WHERE id = ?').run(JSON.stringify({
      agent: 'claude', locator: { kind: 'id', value: first }, cwd: f.cwd, profileEnv: {}, launchContext: {}, argv: ['arbitrary-executable'],
    }), source.recordId);
  } finally {
    raw.close();
  }
  assert.equal(f.store.reserve(other, source.recordId, 801).code, 'invalid-record');
  assert.equal(f.store.status(owner.coreId, other.terminalId).invocations[0].canCopy, false);
  assert.equal(f.store.report(other, source.token, { ...exact(f.cwd, 1, 2), prompt: 'raw prompt' }, {}).code, 'invalid-event');
});

test('unconfirmed claims stay reserved and a new generation after a rapid recovered loss hits the cutoff', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const source = captured(f);
  const attempt = f.store.reserve(owner, source.recordId, 801);
  f.alive.add(801);
  const prepared = f.store.prepare(attempt.id, {});
  assert.equal(f.store.allowSpawn(attempt.id, prepared.command).ok, true);
  f.advance(120_000);
  assert.equal(f.store.status(owner.coreId).invocations[0].phase, 'awaiting-capture');
  assert.equal(f.store.status(owner.coreId).invocations[0].needsAttention, true);
  const duplicate = captured(f, other, 702);
  assert.equal(f.store.reserve(other, duplicate.recordId, 802).code, 'duplicate-session');
  f.alive.delete(801);
  assert.equal(f.store.reserve(owner, source.recordId, 803).code, 'already-attempted');
  assert.equal(f.store.status(owner.coreId, owner.terminalId).invocations[0].needsAttention, true);

  const fresh = captured(f, { ...owner, terminalId: 't3' }, 703, second);
  const third = { ...owner, terminalId: 't3' };
  const next = f.store.reserve(third, fresh.recordId, 803);
  f.alive.add(803);
  const resumed = f.store.prepare(next.id, {});
  assert.equal(f.store.allowSpawn(next.id, resumed.command).ok, true);
  assert.equal(f.store.report(third, resumed.token, exact(f.cwd, 0, 1, first), {}).code, 'session-mismatch');
  const confirmed = f.store.report(third, resumed.token, exact(f.cwd, 0, 1, second), {});
  assert.equal(confirmed.ok, true);
  assert.notEqual(confirmed.recordId, fresh.recordId);
  assert.notEqual(prepared.token, resumed.token);
  f.alive.delete(803);
  assert.equal(f.store.reserve(third, confirmed.recordId, 804).code, 'crash-cutoff');
  assert.equal(f.store.status(owner.coreId, third.terminalId).invocations[0].canCopy, true);
});

test('exact manual capture cannot arm OSC, and downgrading eligibility invalidates earlier native replay', async t => {
  const f = await database(t);
  const entry = f.store.start(owner, 'claude', 701, true);
  f.alive.add(701);
  const { automatic: _ignored, ...manualEvent } = exact(f.cwd);
  const manual = f.store.report(owner, entry.token, manualEvent, {});
  assert.equal(f.store.nativeRecord(entry.id), null);
  assert.equal(f.store.reserve(owner, manual.recordId, 801).code, 'stale-record');
  const armed = f.store.report(owner, entry.token, exact(f.cwd, manual.generation, 2), {});
  assert.equal(f.store.nativeRecord(entry.id).recordId, armed.recordId);
  const downgraded = f.store.report(owner, entry.token, { ...exact(f.cwd, armed.generation, 3), automatic: false }, {});
  assert.notEqual(downgraded.recordId, armed.recordId);
  assert.equal(f.store.nativeRecord(entry.id), null);
  assert.equal(f.store.reserve(owner, armed.recordId, 801).code, 'stale-record');
});

test('Ask Skip closes the claim without preparing a child', async t => {
  const f = await database(t);
  const source = captured(f);
  const pending = f.store.reserve(owner, source.recordId, 801);
  f.alive.add(801);
  assert.equal(f.store.decide(pending.id, pending.revision, 'skip').phase, 'skipped');
  assert.deepEqual(f.store.prepare(pending.id, {}), { ok: true, phase: 'skipped' });
  assert.equal(f.store.reserve(owner, source.recordId, 802).code, 'already-attempted');
});

test('a failed child leaves its prior recipe available for status and cannot replay the same claim', async t => {
  const { supervise } = await import(runtimeUrl);
  const f = await database(t);
  const { openStore } = await import(runtimeUrl);
  const store = openStore(f.db, {
    isAlive: pid => pid === process.pid,
    buildCommand: record => ({ ok: true, cwd: record.cwd, env: {}, argv: [process.execPath, '-e', 'process.exit(17)'] }),
  });
  f.connections.push(store);
  const source = captured(f);
  f.store.policy(owner.coreId, 'auto', 0);
  const attempt = store.reserve(owner, source.recordId, process.pid);
  const prepared = store.prepare(attempt.id, {});
  assert.equal(store.allowSpawn(attempt.id, prepared.command).ok, true);
  const exit = await supervise(store, attempt.id, prepared.token, prepared.command, { env: childEnv(f) });
  assert.equal(exit, 17);
  const status = f.store.status(owner.coreId).invocations[0];
  assert.equal(status.phase, 'failed');
  assert.equal(status.recordId, source.recordId);
  assert.equal(f.store.reserve(owner, source.recordId, 999).code, 'already-attempted');
});

test('a signalled direct initial child releases its reservation after confirmed exit', async t => {
  const { supervise } = await import(runtimeUrl);
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const session = captured(f);
  f.alive.add(701);
  const command = { argv: [process.execPath, '-e', 'setTimeout(() => {}, 4000)'], cwd: f.cwd, env: {} };
  const finished = supervise(f.store, session.invocationId, session.token, command, { env: childEnv(f) });
  // Simulate TERM delivered to this test supervisor. It signals only its disposable child.
  process.emit('SIGTERM');
  assert.equal(f.store.status(owner.coreId).invocations[0].phase, 'unconfirmed');
  await finished;
  assert.equal(f.store.status(owner.coreId).invocations[0].phase, 'failed');
  f.alive.delete(701);
  const fresh = captured(f, owner, 702);
  assert.equal(f.store.reserve(owner, fresh.recordId, 801).phase, 'approved');
});

test('an ambiguous initial shutdown remains discoverable and revisioned after supersession', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'auto', 0);
  const session = captured(f);
  f.store.finish(session.invocationId, 'unconfirmed', 'supervisor-signal');
  const current = f.store.status(owner.coreId).invocations[0];
  assert.equal(current.canResolve, true);
  assert.equal(current.attemptId, session.invocationId);
  const fresh = captured(f, owner, 702);
  const [uncertain] = f.store.status(owner.coreId).unresolvedAttempts;
  assert.equal(uncertain.attemptId, session.invocationId);
  assert.equal(f.store.decide(uncertain.attemptId, current.revision, 'resolve').code, 'stale-decision');
  assert.equal(f.store.decide(uncertain.attemptId, uncertain.revision, 'resolve').phase, 'resolved');
  assert.equal(f.store.reserve(owner, fresh.recordId, 801).phase, 'approved');
});

test('a synthetic resumed child confirms exact ownership through the report CLI and clears OSC on invalidation and exit', async t => {
  const { openStore, supervise } = await import(runtimeUrl);
  const f = await database(t);
  const source = captured(f);
  const output = join(f.cwd, 'frames');
  const capturedAgain = join(f.cwd, 'capture');
  const invalidate = join(f.cwd, 'invalidate');
  const invalidated = join(f.cwd, 'invalidated');
  const switchToNext = join(f.cwd, 'switch');
  const nextCapture = join(f.cwd, 'next-capture');
  const release = join(f.cwd, 'release');
  const token = 'synthetic-native-token';
  const agent = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    assert.equal(process.env.OSC7577_TOKEN, undefined);
    const report = event => {
      const result = spawnSync(process.env.KAVEX_RECOVERY_NODE, [process.env.KAVEX_RECOVERY_RUNTIME, 'report'], {
        input: JSON.stringify(event), encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    };
    const session = report(${JSON.stringify(exact(f.cwd))});
    fs.writeFileSync(${JSON.stringify(capturedAgain)}, JSON.stringify(session));
    let fence;
    let switched = false;
    const timer = setInterval(() => {
      if (!fence && fs.existsSync(${JSON.stringify(invalidate)})) {
        fence = report({ event: 'invalidate', generation: session.generation, sequence: session.sequence + 1 });
        fs.writeFileSync(${JSON.stringify(invalidated)}, '');
      }
      if (fence && !switched && fs.existsSync(${JSON.stringify(switchToNext)})) {
        const next = report({ ...${JSON.stringify(exact(f.cwd, 0, 1, second))}, generation: fence.generation, sequence: fence.sequence + 1 });
        fs.writeFileSync(${JSON.stringify(nextCapture)}, JSON.stringify(next));
        switched = true;
      }
      if (fs.existsSync(${JSON.stringify(release)})) clearInterval(timer);
    }, 20);
  `;
  const store = openStore(f.db, {
    isAlive: pid => pid === process.pid,
    buildCommand: record => ({ ok: true, cwd: record.cwd, env: {}, argv: [process.execPath, '-e', agent] }),
  });
  f.connections.push(store);
  const attempt = store.reserve(owner, source.recordId, process.pid);
  assert.equal(attempt.phase, 'pending');
  assert.equal(syncCli(f, ['decide', attempt.id, `${attempt.revision}`, 'resume']).output.phase, 'approved');
  const prepared = store.prepare(attempt.id, {});
  assert.equal(store.allowSpawn(attempt.id, prepared.command).ok, true);
  const fd = openSync(output, 'w');
  const finished = supervise(store, attempt.id, prepared.token, prepared.command, {
    stdout: { isTTY: true, fd }, env: { ...childEnv(f), OSC7577_TOKEN: token },
  });
  try {
    await waitFor(() => existsSync(capturedAgain) && readFileSync(output, 'utf8').includes(':argv='));
    const { recordId } = JSON.parse(readFileSync(capturedAgain, 'utf8'));
    assert.notEqual(recordId, source.recordId);
    assert.equal(store.status(owner.coreId).invocations[0].phase, 'active');
    assert(Number.isSafeInteger(store.invocation(attempt.id).spawned_ms));
    const set = readFileSync(output, 'utf8');
    assert.match(set, new RegExp(`^\\x1b\\]7577;pid=${process.pid}:`));
    assert(set.includes(Buffer.from(recordId).toString('base64')));
    assert(!set.includes(token));
    writeFileSync(invalidate, '');
    await waitFor(() => {
      try { readFileSync(invalidated); return true; } catch { return false; }
    });
    assert.equal(store.reserve(owner, recordId, 904).code, 'stale-record');
    await waitFor(() => readFileSync(output, 'utf8').includes(':clear=1:'));
    assert.equal(store.status(owner.coreId).invocations[0].manualCommand, null);
    writeFileSync(switchToNext, '');
    await waitFor(() => existsSync(nextCapture) && readFileSync(output, 'utf8').split(':argv=').length === 3);
    const next = JSON.parse(readFileSync(nextCapture, 'utf8'));
    assert.notEqual(next.recordId, recordId);
  } finally {
    writeFileSync(release, '');
    try { assert.equal(await finished, 0); } finally { closeSync(fd); }
  }
  assert.equal(store.status(owner.coreId).invocations[0].phase, 'ended');
  const frames = readFileSync(output, 'utf8').split('\x1b]7577;').slice(1);
  assert.deepEqual(frames.map(frame => frame.includes(':clear=1:')), [false, true, false, true]);
});

test('Windows script shims receive literal arguments and return the real child code', { skip: process.platform !== 'win32' }, t => {
  const f = scratch(t);
  const env = powerShellEnvironment(f);
  const psProgram = join(env.Path, 'kavex-fixture.ps1');
  const psOutput = join(f.cwd, 'powershell.txt');
  const cmdOutput = join(f.cwd, 'cmd.txt');
  writeFileSync(psProgram, ['param($output, $value)',
    'if ($PSCommandPath -cne $env:FIXTURE_LAUNCHER -or $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { exit 77 }',
    powerShellStage('script-entry'), '[IO.File]::WriteAllText($output, $value)', powerShellStage('output-written'), 'exit 19',
  ].join('\r\n'));
  const cmdProgram = join(env.Path, 'kavex-fixture.cmd');
  writeFileSync(cmdProgram, '@echo off\r\nsetlocal DisableDelayedExpansion\r\n> "%~1" echo %2\r\nexit /b 23\r\n');
  function start(program, ...args) {
    return spawnSync(process.execPath, [runtime, 'start', 'claude', '--', program, ...args], {
      cwd: f.cwd, env, encoding: 'utf8', timeout: 15000,
    });
  }
  const literal = "single quotes 'b', & | $HOME";
  assert.equal(realpathSync.native(psProgram), psProgram);
  assert.equal(realpathSync.native(cmdProgram), cmdProgram);
  const ps = powerShellPositive(t, f, ['start', 'claude', '--', psProgram, psOutput, literal], { ...env, FIXTURE_LAUNCHER: psProgram }, psOutput);
  assert.equal(ps.status, 19, ps.stderr);
  assert.equal(readFileSync(psOutput, 'utf8'), literal);
  const cmd = start('kavex-fixture.cmd', cmdOutput, 'two & eight');
  assert.equal(cmd.status, 23, cmd.stderr);
  assert.equal(readFileSync(cmdOutput, 'utf8').trim(), '"two & eight"');
  const unsafe = start('kavex-fixture.cmd', cmdOutput, '%PATH%');
  assert.equal(unsafe.status, 1, unsafe.stderr);
  assert.equal(readFileSync(cmdOutput, 'utf8').trim(), '"two & eight"');
});

test('OSC 7577 emits one signed frame with absolute argv and rejects malformed paths', async t => {
  const { oscFrame } = await import(runtimeUrl);
  const f = scratch(t);
  const token = 'synthetic-pty-token';
  const now = 1900000000123;
  const recordId = 'a'.repeat(32);
  const frame = oscFrame(token, { pid: 837, now, recordId, cwd: f.cwd });
  const match = /^\x1b\]7577;(pid=837:time=1900000000:argv=([^:]+):cwd=([^:]+)):mac=([a-f0-9]{64})\x07$/.exec(frame);
  assert(match);
  const [, body, encodedArgv, encodedCwd, mac] = match;
  assert.deepEqual(encodedArgv.split(',').map(word => Buffer.from(word, 'base64').toString()), [process.execPath, runtime, 'recover', recordId]);
  assert.equal(Buffer.from(encodedCwd, 'base64').toString(), f.cwd);
  assert.equal(mac, createHash('sha256').update(`${body}:${token}`).digest('hex'));
  assert.match(oscFrame(token, { pid: 837, now }), /^\x1b\]7577;pid=837:time=1900000000:clear=1:mac=[a-f0-9]{64}\x07$/);
  assert.equal(oscFrame('', { pid: 837, now, recordId, cwd: f.cwd }), null);
  assert.equal(oscFrame(token, { pid: 837, now, recordId, cwd: '/bad\npath' }), null);
});

test('an enrolled Codex terminal keeps its space and exact recipe through a shutdown and Ask', async t => {
  const f = await database(t);
  const location = { space: 'sp1', tab: 'tb2', where: 'Alpha / Review' };
  const entry = f.store.start(owner, 'codex', 701, true, 'pinned-launcher', location);
  f.alive.add(701);
  const report = f.store.report(owner, entry.token, {
    ...exact(f.cwd), launchContext: { mode: 'no-daemon' }, automatic: false,
  }, {});
  assert.ok(report.ok);
  const reopened = f.open();
  f.connections.push(reopened);
  assert.deepEqual(reopened.status(owner.coreId).invocations[0].location, location);
  assert.equal(reopened.nativeRecord(entry.id)?.recordId, report.recordId);
  f.store.finish(entry.id, 'unconfirmed', 'supervisor-signal');
  f.alive.delete(701);
  assert.equal(reopened.reserve(other, report.recordId, 802).code, 'wrong-owner');
  const pending = reopened.reserve(owner, report.recordId, 802);
  assert.equal(pending.phase, 'pending');
  f.alive.add(802);
  assert.equal(reopened.prepare(pending.id, {}).code, 'decision-required');
  assert.ok(reopened.decide(pending.id, 0, 'resume').ok);
  const prepared = reopened.prepare(pending.id, {});
  assert.deepEqual(prepared.command.argv, ['codex', 'resume', '--no-daemon', first]);
  assert.equal(prepared.command.cwd, realpathSync.native(f.cwd));
  reopened.finish(pending.id, 'blocked', 'capture-unavailable');
  const blocked = reopened.status(owner.coreId).invocations[0];
  assert.deepEqual(blocked.location, location);
  assert.equal(blocked.canResume, true);
  assert.equal(reopened.claimResume(owner.coreId, blocked.recordId, blocked.revision).ok, true);
});

test('Manual policy leaves the exact conversation available to Resume after native recovery', async t => {
  const f = await database(t);
  f.store.policy(owner.coreId, 'workspace-only', 0);
  const entry = f.store.start(owner, 'claude', 701, true, 'pinned-launcher', { space: 'sp1', tab: 'tb2' });
  f.alive.add(701);
  const report = f.store.report(owner, entry.token, { ...exact(f.cwd), automatic: false }, {});
  f.alive.delete(701);
  assert.equal(f.store.reserve(owner, report.recordId, 802).phase, 'workspace-only');
  const row = f.store.status(owner.coreId).invocations[0];
  assert.equal(row.canResume, true);
  assert.deepEqual(row.manualCommand.argv, ['claude', '--resume', first]);
});

test('parking an enrolled terminal preserves the last signed restart command through hangup', async t => {
  const { supervise } = await import(runtimeUrl);
  const f = await database(t);
  const entry = f.store.start(owner, 'claude', 701, true, 'launcher', { space: 'sp1', tab: 'tb2' });
  f.alive.add(701);
  const report = f.store.report(owner, entry.token, { ...exact(f.cwd), automatic: false }, {});
  const output = join(f.cwd, 'frames');
  const fd = openSync(output, 'w');
  const command = { argv: [process.execPath, '-e', 'setTimeout(() => {}, 5000)'], cwd: f.cwd, env: {} };
  const finished = supervise(f.store, entry.id, entry.token, command, {
    stdout: { isTTY: true, fd }, env: { ...childEnv(f), OSC7577_TOKEN: 'fixture' },
  });
  try {
    await waitFor(() => readFileSync(output, 'utf8').includes(':argv='));
  } finally {
    process.emit('SIGHUP');
    try { await finished; } finally { closeSync(fd); }
  }
  const frames = readFileSync(output, 'utf8');
  assert.ok(frames.includes(Buffer.from(report.recordId).toString('base64')));
  assert.ok(frames.includes(Buffer.from(f.db).toString('base64')));
  assert.ok(!frames.includes(':clear=1:'));
});

test('Codex re-arms the exact pinned resume before its delayed first-turn hook', async t => {
  const f = await database(t);
  const path = process.execPath;
  const stat = statSync(path, { bigint: true });
  const launcher = JSON.stringify({ path, target: realpathSync.native(path), fileKey: String(stat.dev) + ':' + stat.ino });
  const entry = f.store.start(owner, 'codex', 701, true, launcher, { space: 'sp1', tab: 'tb2' });
  f.alive.add(701);
  const event = { ...exact(f.cwd), launchContext: { mode: 'no-daemon' }, automatic: false };
  const report = f.store.report(owner, entry.token, event, {});
  f.alive.delete(701);
  f.store.policy(owner.coreId, 'auto', 0);
  const next = f.store.reserve(owner, report.recordId, 802);
  f.alive.add(802);
  const prepared = f.store.prepare(next.id, {});
  assert.ok(f.store.allowSpawn(next.id, prepared.command).ok);
  assert.equal(f.store.nativeRecord(next.id), null);
  f.store.ackSpawn(next.id);
  const rearmed = f.store.nativeRecord(next.id);
  assert.ok(rearmed);
  assert.notEqual(rearmed.recordId, report.recordId);
  assert.deepEqual(f.store.status(owner.coreId).invocations[0].manualCommand.argv, ['codex', 'resume', '--no-daemon', first]);
  const confirmed = f.store.report(owner, prepared.token, event, {});
  assert.ok(confirmed.ok);
  assert.equal(f.store.nativeRecord(next.id).recordId, confirmed.recordId);
});

test('launchers without a hook keep native reporting and accept only exact manual selections', t => {
  const f = scratch(t);
  const { program, env } = syntheticProgram(f, 'gemini', 'fixture', `
    const assert = require('node:assert/strict');
    assert.equal(process.env.KAVEX_RECOVERY_REPORT_TOKEN, undefined);
    assert.equal(process.env.OSC7577_TOKEN, 'native');
    console.log(JSON.stringify(process.argv.slice(2)));
  `);
  env.OSC7577_TOKEN = 'native';
  env.GEMINI_CLI_HOME = realpathSync.native(f.cwd);
  const status = () => syncCli(f, ['status', owner.coreId]).output.invocations[0];
  status();
  const probe = (...args) => syncCli(f, ['probe', '--', program, ...args], { env }).output;
  assert.deepEqual(probe(), { ok: true, agent: 'gemini' });
  assert.equal(probe('--resume', 'latest').ok, false);
  assert.equal(probe('--resume', first, '--other-flag').ok, false);
  assert.deepEqual(syncCli(f, ['start', 'gemini', '--', program], { env }).output, []);
  const row = status();
  assert.equal(row.selectionKind, 'id');
  assert.equal(row.canResume, false);
  const select = (value, revision = row.revision) => syncCli(f, ['select', owner.coreId, row.enrollmentId, String(revision), value]).output;
  assert.equal(select('latest').ok, false);
  assert.equal(select(first, row.revision + 1).ok, false);
  assert.equal(select(first).ok, true);
  assert.equal(select(second).ok, false);
  assert.equal(status().canResume, true);
  assert.deepEqual(status().manualCommand.argv, ['gemini', '--resume', first]);
  assert.deepEqual(status().manualCommand.env, { GEMINI_CLI_HOME: env.GEMINI_CLI_HOME });
  assert.deepEqual(probe('--resume', second), { ok: true, agent: 'gemini' });
  assert.deepEqual(syncCli(f, ['start', 'gemini', '--', program, '--resume', second], { env }).output, ['--resume', second]);
  assert.deepEqual(status().manualCommand.argv, ['gemini', '--resume', second]);
  assert.equal(status().automatic, false);
});

for (const [agent, name] of [['cursor', 'cursor-agent'], ['copilot', 'copilot']]) {
  test(`${agent} selects a fresh conversation only at launch and stores its exact ID`, t => {
    const f = scratch(t);
    const { program, env } = syntheticProgram(f, name, 'fixture', `
      const args = process.argv.slice(2);
      if (args[0] === '--help') console.log('--resume [chatId]\\ncreate-chat   Create a new empty chat and return its ID\\n--session-id <id> Resume an existing session or task by ID, or set the UUID for a new session');
      else if (args[0] === 'create-chat') {
        require('node:fs').writeFileSync('created', '1', { flag: 'wx' });
        console.log('${first}');
      } else console.log(JSON.stringify(args));
    `);
    const status = () => syncCli(f, ['status', owner.coreId]).output.invocations;
    status();
    assert.deepEqual(syncCli(f, ['probe', '--', program], { env }).output, { ok: true, agent });
    assert.equal(existsSync(join(f.cwd, 'created')), false);
    assert.equal(status().length, 0);
    const args = syncCli(f, ['start', agent, '--', program], { env }).output;
    if (agent === 'copilot') {
      const empty = status()[0];
      assert.equal(empty.canResume, false);
      assert.equal(empty.manualCommand, null);
      assert.equal(empty.detail, 'session-not-saved');
      assert.equal(syncCli(f, ['resume-claim', owner.coreId, empty.recordId, String(empty.revision)]).output.code, 'session-not-saved');
      const sessionDir = join(f.cwd, '.copilot', 'session-state', args[0].split('=')[1]);
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, 'events.jsonl'), '{}\n');
    }
    const row = status()[0];
    if (agent === 'cursor') {
      assert.deepEqual(args, ['--resume', first]);
      assert.deepEqual(row.manualCommand.argv, [name, '--resume', first]);
    } else {
      assert.match(args[0], /^--session-id=[a-f0-9-]{36}$/);
      assert.deepEqual(row.manualCommand.argv, [name, args[0].replace('--session-id=', '--resume=')]);
    }
    assert.equal(row.canResume, true);
    assert.equal(row.automatic, false);
  });
}

test('a second loss before an Ask decision keeps the exact recipe available for manual recovery', async t => {
  const f = await database(t);
  const entry = f.store.start(owner, 'claude', 701, true, 'launcher', { space: 'sp1', tab: 'tb2' });
  f.alive.add(701);
  const report = f.store.report(owner, entry.token, { ...exact(f.cwd), automatic: false }, {});
  f.alive.delete(701);
  const pending = f.store.reserve(owner, report.recordId, 802);
  assert.equal(pending.phase, 'pending');
  const row = f.store.status(owner.coreId).invocations[0];
  assert.equal(row.ownerAlive, false);
  assert.equal(row.canResume, true);
  assert.equal(row.needsAttention, false);
  assert.equal(f.store.claimResume(owner.coreId, row.recordId, row.revision).ok, true);
});

test('Resume cannot use another file name to start a second copy of a live Pi session', async t => {
  const f = await database(t);
  const file = join(f.cwd, 'saved.jsonl');
  const alias = join(f.cwd, 'alias.jsonl');
  writeFileSync(file, '{}');
  linkSync(file, alias);
  for (const [address, pid, value] of [[owner, 701, file], [other, 702, alias]]) {
    f.alive.add(pid);
    const entry = f.store.start(address, 'pi', pid, false);
    assert.ok(f.store.report(address, entry.token, {
      ...exact(f.cwd), automatic: false, locator: { kind: 'file', value },
    }, {}).ok);
  }
  f.alive.delete(701);
  const [row] = f.store.status(owner.coreId, owner.terminalId).invocations;
  assert.equal(row.canResume, false);
  assert.equal(f.store.claimResume(owner.coreId, row.recordId, row.revision).code, 'duplicate-session');
  f.alive.delete(702);
  assert.equal(f.store.claimResume(owner.coreId, row.recordId, row.revision).ok, true);
});
