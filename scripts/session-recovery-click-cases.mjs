import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openStore } from '../defaults/mods/session-recovery/runtime.mjs';

const runtime = fileURLToPath(new URL('../defaults/mods/session-recovery/runtime.mjs', import.meta.url));
const session = '12345678-1234-1234-1234-123456789abc';
const core = 'click-fixture';

function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'click-resume-')));
  const cwd = join(home, 'saved workspace');
  mkdirSync(cwd);
  const db = join(home, 'recovery.sqlite');
  const store = openStore(db);
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, HERDR_APP_HOME: home,
    TEMP: home, TMP: home, HC_SESSION: core, SystemRoot: process.env.SystemRoot, PATH: home, KAVEX_RECOVERY_DB: db };
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  return { home, cwd, db, env, store };
}

function saved(f, agent, launchContext = {}, profileEnv = {}, terminalId = 'old', ended = true) {
  const address = { coreId: core, terminalId, enrollmentId: 'known-enrollment' };
  const start = f.store.start(address, agent, process.pid, false);
  assert.ok(start.ok);
  const record = f.store.report(address, start.token, { event: 'exact', generation: 0, sequence: 1,
    locator: { kind: 'id', value: session }, cwd: f.cwd, profileEnv, launchContext, automatic: false }, profileEnv);
  assert.ok(record.ok, JSON.stringify(record));
  if (ended) f.store.finish(start.id, 'ended');
  return f.store.status(core, terminalId).invocations[0];
}

function cli(f, args, env = f.env) {
  return run(f, process.execPath, [runtime, ...args], env);
}

function run(f, program, args, env) {
  const child = spawn(program, args, { cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', value => { stdout += value; });
  child.stderr.on('data', value => { stderr += value; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

function receiver(f, agent, expected) {
  const windows = process.platform === 'win32';
  const shell = windows && agent === 'claude' ? '.ps1' : windows ? '.cmd' : '';
  const name = agent === 'antigravity' ? 'agy' : agent;
  const program = join(f.home, name + shell);
  const script = join(f.home, 'receiver.cjs');
  const output = join(f.home, 'received.json');
  const release = join(f.home, 'release');
  writeFileSync(script, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    if (process.argv[2] === '--version') { console.log('unsupported fixture version'); process.exit(0); }
    const actual = { argv: process.argv.slice(2), cwd: process.cwd(), profile: process.env.CLAUDE_CONFIG_DIR ?? process.env.CODEX_HOME ?? null };
    assert.deepEqual(actual, ${JSON.stringify(expected)});
    assert.equal(process.env.KAVEX_RECOVERY_REPORT_TOKEN, undefined);
    assert.equal(process.env.OSC7577_TOKEN, undefined);
    fs.writeFileSync(process.env.CLICK_OUTPUT + '.tmp', JSON.stringify(actual));
    fs.renameSync(process.env.CLICK_OUTPUT + '.tmp', process.env.CLICK_OUTPUT);
    const stop = Date.now() + 12000;
    const timer = setInterval(() => {
      if (fs.existsSync(process.env.CLICK_RELEASE) || Date.now() > stop) clearInterval(timer);
    }, 20);
  `);
  if (shell === '.ps1') {
    writeFileSync(program, [
      'if ($PSCommandPath -cne $env:CLICK_LAUNCHER -or $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { exit 77 }',
      '& $env:CLICK_NODE $env:CLICK_SCRIPT @args', '$code = $LASTEXITCODE',
      'for ($i = 0; $i -lt 150 -and ![IO.File]::Exists($env:CLICK_RELEASE); $i++) { Start-Sleep -Milliseconds 100 }',
      'exit $code',
    ].join('\r\n'));
  } else if (windows) {
    writeFileSync(program, '@"%CLICK_NODE%" "%CLICK_SCRIPT%" %*\r\n@exit /b %ERRORLEVEL%\r\n');
  } else {
    writeFileSync(program, '#!/bin/sh\nexec "$CLICK_NODE" "$CLICK_SCRIPT" "$@"\n', { mode: 0o700 });
  }
  assert.equal(realpathSync.native(program), program);
  return { output, release, env: { ...f.env, HC_TERMINAL_ID: 'new-tab', CLICK_NODE: realpathSync.native(process.execPath),
    CLICK_SCRIPT: script, CLICK_LAUNCHER: program, CLICK_OUTPUT: output, CLICK_RELEASE: release, OSC7577_TOKEN: 'must-be-removed',
    PSExecutionPolicyPreference: 'Bypass', ...(windows && { PSModulePath: join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') }) } };
}

test('concurrent exact claims spend the displayed revision once', async t => {
  const f = fixture(t);
  const row = saved(f, 'codex', { mode: 'no-daemon' });
  assert.equal(row.canResume, true);
  const claim = ['resume-claim', core, row.recordId, String(row.revision)];
  const replies = await Promise.all([cli(f, claim), cli(f, claim)]);
  assert.deepEqual(replies.map(reply => reply.code).sort(), [0, 1]);
  assert.match(JSON.parse(replies.find(reply => reply.code === 0).stdout).ticket, /^[a-f0-9]{64}$/u);
});

for (const agent of ['claude', 'codex', 'antigravity']) {
  test(`click launches the exact saved ${agent} session from an exited terminal`, async t => {
    const f = fixture(t);
    const profile = join(f.home, 'recorded profile');
    const config = agent === 'codex' ? { CODEX_HOME: profile } : {};
    const context = agent === 'codex' ? { mode: 'no-daemon', profile: 'fixture' } : agent === 'claude' ? { effort: 'high' } : {};
    const row = saved(f, agent, context, config);
    const recipes = { claude: ['--effort', 'high', '--resume', session],
      codex: ['resume', '--no-daemon', '--profile', 'fixture', session], antigravity: ['--conversation', session] };
    const expected = { argv: recipes[agent], cwd: f.cwd, profile: agent === 'codex' ? profile : null };
    const launch = receiver(f, agent, expected);
    if (agent === 'claude') launch.env.CLAUDE_CONFIG_DIR = join(f.home, 'other profile');
    if (agent === 'codex') launch.env.CODEX_HOME = join(f.home, 'other profile');
    const { ticket } = f.store.claimResume(core, row.recordId, row.revision);
    assert.match(ticket, /^[a-f0-9]{64}$/u);
    const result = cli(f, ['resume-start', f.db, ticket], launch.env);
    try {
      const ready = (async () => {
        const deadline = Date.now() + 40000;
        while (!existsSync(launch.output)) {
          assert(Date.now() < deadline, 'synthetic receiver startup exceeded deadline');
          await delay(50);
        }
      })();
      await Promise.race([ready, result.then(reply => assert.fail(JSON.stringify(reply)))]);
      assert.deepEqual(JSON.parse(readFileSync(launch.output)), expected);
      // The launcher records the spawn in its own write after the child starts, so
      // the receiver can report first; poll as the recovery UI does.
      const opened = Date.now() + 10000;
      let state = f.store.resumeResult(ticket);
      while (state.state === 'starting' && Date.now() < opened) {
        await delay(50);
        state = f.store.resumeResult(ticket);
      }
      assert.deepEqual(state, { ok: true, state: 'opened', terminalId: 'new-tab' });
      const live = f.store.status(core, 'new-tab').invocations[0];
      assert.equal(live.phase, 'unconfirmed');
      assert.equal(live.ownerAlive, true);
      assert.equal(live.native, false);
      const again = await cli(f, ['resume-start', f.db, ticket], { ...launch.env, HC_TERMINAL_ID: 'another-tab' });
      assert.equal(JSON.parse(again.stdout).code, 'ticket-unavailable');
      assert.equal(f.store.status(core, 'old').invocations[0].canResume, false);
    } finally {
      writeFileSync(launch.release, '');
      const reply = await result;
      assert.equal(reply.code, 0, reply.stderr || reply.stdout);
    }
    assert.equal(f.store.status(core, 'old').invocations[0].canResume, true);
  });
}

test('a competing owner in a different profile vetoes the final spawn', t => {
  const f = fixture(t);
  const row = saved(f, 'codex', { mode: 'no-daemon' }, { CODEX_HOME: f.home });
  const { ticket } = f.store.claimResume(core, row.recordId, row.revision);
  const bound = f.store.bindResume(ticket, 'new-tab', process.pid);
  assert.ok(bound.ok);
  saved(f, 'codex', { mode: 'no-daemon', profile: 'different' }, {}, 'competing-tab', false);
  assert.deepEqual(f.store.allowResumeSpawn(ticket, bound, false), { ok: false, code: 'duplicate-session' });
  assert.deepEqual(f.store.resumeResult(ticket), { ok: true, state: 'failed', detail: 'duplicate-session' });
});

function clickLaunch(store, row, pid) {
  const { ticket } = store.claimResume(core, row.recordId, row.revision);
  const bound = store.bindResume(ticket, 'new-tab', pid);
  assert.ok(bound.ok);
  assert.ok(store.allowResumeSpawn(ticket, bound, true).ok);
  return bound;
}

test('a possible spawn with a lost supervisor keeps its reservation until resolution', t => {
  const f = fixture(t);
  const row = saved(f, 'antigravity');
  let live = true;
  const store = openStore(f.db, { isAlive: pid => pid === 700 && live });
  try {
    clickLaunch(store, row, 700);
    live = false;
    const spawned = store.status(core, 'new-tab').invocations[0];
    assert.equal(spawned.phase, 'unconfirmed');
    assert.equal(spawned.canResolve, true);
    assert.equal(spawned.canResume, false);
    const refreshed = store.status(core, 'old').invocations[0];
    assert.equal(store.claimResume(core, row.recordId, refreshed.revision).code, 'duplicate-session');
    assert.ok(store.decide(spawned.attemptId, spawned.revision, 'resolve').ok);
    assert.equal(store.status(core, 'old').invocations[0].canResume, true);
  } finally { store.close(); }
});

test('a clicked launch that reported its session is resumable after its supervisor is lost', t => {
  const f = fixture(t);
  const row = saved(f, 'antigravity');
  let live = true;
  const store = openStore(f.db, { isAlive: pid => pid === 700 && live });
  try {
    const bound = clickLaunch(store, row, 700);
    const reported = store.report(bound.owner, bound.token, { event: 'exact', generation: 0, sequence: 1,
      locator: { kind: 'id', value: session }, cwd: f.cwd, profileEnv: {}, launchContext: {}, automatic: false }, {});
    assert.equal(reported.generation, 1);
    assert.equal(store.nativeRecord(bound.id), null);
    live = false;
    const lost = store.status(core, 'new-tab').invocations[0];
    assert.equal(lost.phase, 'active');
    assert.equal(lost.ownerAlive, false);
    assert.equal(lost.canResolve, false);
    assert.equal(lost.canResume, true);
    // Either saved row reopens the same session, once.
    const refreshed = store.status(core, 'old').invocations[0];
    assert.equal(refreshed.canResume, true);
    assert.equal(refreshed.resumeKey, lost.resumeKey);
    assert.match(store.claimResume(core, row.recordId, refreshed.revision).ticket, /^[a-f0-9]{64}$/u);
    const again = store.status(core, 'new-tab').invocations[0];
    assert.equal(store.claimResume(core, again.recordId, again.revision).code, 'duplicate-session');
  } finally { store.close(); }
});

test('an expired unbound ticket cannot launch', t => {
  const f = fixture(t);
  const row = saved(f, 'claude');
  let now = Date.now();
  const store = openStore(f.db, { now: () => now });
  try {
    const { ticket } = store.claimResume(core, row.recordId, row.revision);
    now += 20_001;
    assert.deepEqual(store.resumeResult(ticket), { ok: true, state: 'failed', detail: 'ticket-expired' });
    assert.equal(store.bindResume(ticket, 'new-tab', process.pid).code, 'ticket-expired');
    assert.equal(store.status(core, 'old').invocations[0].canResume, true);
  } finally { store.close(); }
});

test('a failed click launch returns control to the staying shell', async t => {
  const f = fixture(t);
  const row = saved(f, 'claude');
  const { ticket } = f.store.claimResume(core, row.recordId, row.revision);
  const words = [realpathSync.native(process.execPath), runtime, 'resume-start', f.db, ticket];
  const env = { ...f.env, HC_TERMINAL_ID: 'new-tab' };
  const result = process.platform === 'win32'
    ? await run(f, join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoLogo', '-NoProfile', '-Command', `& ${words.map(word => `'${word.replaceAll("'", "''")}'`).join(' ')}; Write-Output 'shell available'`,
    ], env)
    : await run(f, '/bin/sh', ['-c', '"$@"; printf \'shell available\\n\'', 'sh', ...words], env);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /shell available/);
  assert.deepEqual(f.store.resumeResult(ticket), { ok: true, state: 'failed', detail: 'program-unavailable' });
});

test('Resume accepts all exact agent families, including profile-aware and file selections', t => {
  const f = fixture(t);
  const file = join(f.cwd, 'A session.jsonl');
  writeFileSync(file, '{}');
  const agents = {
    claude: [], codex: [session, { mode: 'no-daemon' }], pi: [file],
    opencode: ['ses_3975b29b7ffeDyjus9LjxKUoeX', { mode: 'legacy' }],
    opencode2: ['ses_4975b29b7ffeDyjus9LjxKUoeX', { mode: 'shared' }],
    cursor: [], copilot: [], amp: ['T-' + session], grok: [], antigravity: [], kimi: [], kiro: [],
    hermes: ['20261201_100000_abcd1234'], qoder: [], mastracode: [], muse: [], crush: [],
    'command-code': [file], 'prime-agent': [file], gemini: [], dsh: [session, { launcher: 'dsh-tui' }],
    omp: [], codebuddy: [], 'qoder-cn': [], 'qwen-code': [], 'mimo-code': [], droid: [], devin: [], zcode: [], jcode: [],
  };
  for (const [agent, [value = session, launchContext = {}]] of Object.entries(agents)) {
    const owner = { coreId: core, terminalId: agent, enrollmentId: 'enrolled' };
    const { id, token } = f.store.start(owner, agent, process.pid, false);
    const locator = { kind: value === file ? 'file' : 'id', value };
    const report = f.store.report(owner, token, { event: 'exact', generation: 0, sequence: 1,
      locator, cwd: f.cwd, launchContext, profileEnv: {}, automatic: false }, {});
    assert.equal(report.ok, true, agent);
    f.store.finish(id, 'ended');
    const [row] = f.store.status(core, agent).invocations;
    assert.equal(row.canResume, true, agent);
    const claim = f.store.claimResume(core, row.recordId, row.revision);
    assert.equal(claim.ok, true, agent);
    const resume = f.store.bindResume(claim.ticket, 'new-' + agent, process.pid);
    assert.deepEqual(resume.command.argv, row.manualCommand.argv, agent);
    assert.equal(resume.command.cwd, f.cwd);
    assert.equal(f.store.status(core, agent).invocations[0].canResume, false);
  }
});
