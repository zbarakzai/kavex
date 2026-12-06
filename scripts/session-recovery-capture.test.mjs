import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { prepareCaptureLaunch, managedReporter } from '../defaults/mods/session-recovery/capture.js';
import { createPiCapture, registerPiCapture } from '../defaults/mods/session-recovery/capture-pi.ts';
import { captureClaudeStart } from '../defaults/mods/session-recovery/capture-claude.mjs';
import { openStore } from '../defaults/mods/session-recovery/runtime.mjs';

const runtimePath = fileURLToPath(new URL('../defaults/mods/session-recovery/runtime.mjs', import.meta.url));
const planContext = { cwd: resolve('project with spaces'), nodePath: process.execPath, runtimePath, phase: 'start', version: '1.7.0', env: {} };
const sessionId = '12345678-1234-1234-1234-123456789abc';
const otherId = '87654321-1234-1234-1234-123456789abc';
const managedEnv = {
  HC_TERMINAL_ID: 't-test',
  KAVEX_RECOVERY_CORE_ID: 'test-core',
  KAVEX_RECOVERY_ENROLLMENT_ID: 'test-enrollment',
  KAVEX_RECOVERY_DB: join(planContext.cwd, 'scratch.sqlite'),
  KAVEX_RECOVERY_NODE: process.execPath,
  KAVEX_RECOVERY_RUNTIME: runtimePath,
  KAVEX_RECOVERY_REPORT_TOKEN: 'a'.repeat(64),
};

function fakePi(capture, file, mode = 'tui', controls = {}) {
  const handlers = new Map();
  const notices = [];
  let active = true;
  const cwd = controls.cwd ?? dirname(file);
  const pi = { on: (name, callback) => handlers.set(name, [...(handlers.get(name) ?? []), callback]) };
  const ctx = {
    mode, hasUI: mode === 'tui' || mode === 'rpc',
    get cwd() { assert.ok(active, 'stale Pi context'); return cwd; },
    get sessionManager() {
      assert.ok(active, 'stale Pi context');
      return {
        getSessionFile: () => file,
        getSessionDir: () => controls.sessionDir ?? dirname(file),
        getHeader: () => Object.hasOwn(controls, 'header') ? controls.header : { cwd },
      };
    },
    ui: { notify: text => notices.push(text), select: controls.select },
    shutdown: controls.shutdown,
  };
  async function emit(name, fields = {}) {
    for (const handler of handlers.get(name) ?? []) {
      const result = await handler({ type: name, ...fields }, ctx);
      if ((name === 'session_before_switch' || name === 'session_before_fork') && result?.cancel) return result;
    }
  }
  capture?.(pi);
  return { pi, notices, handlers,
    start: (reason, previousSessionFile) => emit('session_start', { reason, previousSessionFile }),
    beforeSwitch: (reason, targetSessionFile) => emit('session_before_switch', { reason, targetSessionFile }),
    beforeFork: () => emit('session_before_fork', { entryId: 'fixture-entry', position: 'before' }),
    turnEnd: () => emit('turn_end', { turnIndex: 0, outcome: 'completed', toolResults: [] }),
    async shutdown(reason, targetSessionFile) {
      await emit('session_shutdown', { reason, targetSessionFile });
      active = false;
    },
  };
}

async function sessionFiles(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'kavex-capture-'));
  let store;
  t.after(async () => {
    store?.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const first = join(cwd, 'first.jsonl');
  const second = join(cwd, 'second.jsonl');
  await writeFile(first, '{}\n');
  return { cwd, first, second, openDatabase() {
    const db = join(cwd, 'runtime.sqlite');
    store = openStore(db);
    return { db, store };
  } };
}

function fakeReporter(record, beforeCommit = () => undefined) {
  let generation = 0;
  return async event => {
    record.push(event);
    assert.equal(event.generation, generation);
    await beforeCommit(event);
    return { ok: true, generation: ++generation, sequence: event.sequence };
  };
}

test('launch planning preserves a transient Pi task and scopes both profile switches', () => {
  const agentDir = resolve('another profile');
  const sessionDir = resolve('saved sessions');
  const original = ['pi', '--agent-dir', agentDir, '--session-dir', sessionDir, '--', 'initial task --no-session'];
  const launch = prepareCaptureLaunch('pi', original, planContext);
  assert.equal(launch.supported, true);
  assert.equal(launch.argv[1], '--extension');
  assert.match(launch.argv[2], /capture-pi\.ts$/);
  assert.deepEqual([launch.argv[0], ...launch.argv.slice(3)], original);
  assert.doesNotMatch(JSON.stringify(launch.env), /initial task/);
  assert.equal(prepareCaptureLaunch('pi', original, { ...planContext, version: '1.7.1' }).supported, false);
  assert.equal(prepareCaptureLaunch('pi', original, { ...planContext, version: undefined }).supported, false);
  assert.equal(prepareCaptureLaunch('pi', ['pi', 'install', 'package'], planContext).supported, false);
  for (const args of [['--extension', 'my extension.ts'], ['--no-extensions'], ['--no-tools'], ['--agent-dir', 'relative']]) {
    const argv = ['pi', ...args];
    const refused = prepareCaptureLaunch('pi', argv, planContext);
    assert.equal(refused.supported, false);
    assert.equal(refused.argv, undefined);
  }
});

test('Pi RPC has a dialog UI but only TUI bindings may report terminal recovery', async t => {
  const { first } = await sessionFiles(t);
  const events = [];
  const capture = createPiCapture({ report: fakeReporter(events), launchContext: {}, profileEnv: {} });
  for (const mode of ['rpc', 'print', 'json']) {
    const noninteractive = fakePi(capture, first, mode);
    await noninteractive.start('startup');
    await noninteractive.turnEnd();
  }
  assert.deepEqual(events, []);
  const tui = fakePi(capture, first);
  await tui.start('startup');
  assert.equal(events[0].locator.value, first);
});

test('Pi withholds automatic recovery when the saved header cannot establish the live project', async t => {
  const { first, cwd, openDatabase } = await sessionFiles(t);
  const { store } = openDatabase();
  const owner = { coreId: 'test-core', enrollmentId: 'test-enrollment', terminalId: 't-test' };
  const events = [];
  const entry = store.start(owner, 'pi', process.pid, true);
  assert.equal(entry.ok, true);
  const capture = createPiCapture({ report: async event => {
    events.push(event);
    return store.report(owner, entry.token, event, {});
  }, profileEnv: {}, launchContext: {} });
  const unavailableProject = join(cwd, 'original project');
  const fallback = fakePi(capture, first, 'tui', { header: { cwd: unavailableProject } });
  await fallback.start('startup');
  const [status] = store.status(owner.coreId, owner.terminalId).invocations;
  assert.equal(status.manualCommand.cwd, cwd);
  assert.equal(status.manualCommand.argv.at(-1), first);
  assert.equal(status.automatic, false);
  assert.equal(store.nativeRecord(entry.id), null);

  await fallback.shutdown('reload');
  const legacy = fakePi(capture, first, 'tui', { header: null });
  await legacy.start('reload');
  assert.equal(events.at(-1).automatic, false);
  assert.equal(store.nativeRecord(entry.id), null);
});

test('Pi captures each rebound session directory from its active manager', async t => {
  const { first, second, cwd, openDatabase } = await sessionFiles(t);
  const { store } = openDatabase();
  const owner = { coreId: 'test-core', enrollmentId: 'test-enrollment', terminalId: 't-test' };
  const entry = store.start(owner, 'pi', process.pid, true);
  assert.equal(entry.ok, true);
  await writeFile(second, '{}\n');
  const launchDir = join(cwd, 'initial --session-dir');
  const activeDir = dirname(second);
  const capture = createPiCapture({ report: async event => store.report(owner, entry.token, event, {}),
    profileEnv: {}, launchContext: { sessionDir: launchDir } });
  const old = fakePi(capture, first, 'tui', { sessionDir: launchDir });
  await old.start('startup');
  assert.equal(await old.beforeSwitch('resume', second), undefined);
  await old.shutdown('resume', second);
  const next = fakePi(capture, second, 'tui', { sessionDir: activeDir });
  await next.start('resume', first);
  const [status] = store.status(owner.coreId, owner.terminalId).invocations;
  assert.deepEqual(status.manualCommand.argv, ['pi', '--session-dir', activeDir, '--session', second]);
  assert.equal(status.automatic, true);
});

test('Pi waits for a saved file and invalidates before an empty new session or a saved resume', async t => {
  const { first, second } = await sessionFiles(t);
  const events = [];
  const capture = createPiCapture({ report: fakeReporter(events), launchContext: {}, profileEnv: {} });
  const oldSession = fakePi(capture, first);
  await oldSession.start('startup');
  assert.equal(await oldSession.beforeSwitch('new'), undefined);
  assert.deepEqual(events.map(e => e.event), ['exact', 'invalidate']);
  await oldSession.shutdown('new', second);
  const newSession = fakePi(capture, second);
  await newSession.start('new', first);
  assert.equal(events.length, 2);
  assert.equal(await newSession.beforeSwitch('resume', first), undefined);
  await newSession.shutdown('resume', first);
  const resumed = fakePi(capture, first);
  await resumed.start('resume', second);
  assert.deepEqual(events.map(e => [e.event, e.generation, e.sequence]), [['exact', 0, 1], ['invalidate', 1, 2], ['exact', 2, 3]]);
  assert.equal(events[2].locator.value, first);
  assert.equal(await resumed.beforeFork(), undefined);
  await resumed.shutdown('fork', second);
  const fork = fakePi(capture, second);
  await fork.start('fork', first);
  assert.equal(events.at(-1).event, 'invalidate');
  await writeFile(second, '{}\n');
  await fork.turnEnd();
  assert.equal(events.at(-1).locator.value, second);
  await fork.turnEnd();
  assert.equal(events.length, 5);
  await fork.shutdown('quit');
  assert.equal(events.length, 5);
  assert.ok(events.every(e => e.event !== 'end'));
});

test('Pi serializes an in-flight report across replacement and suppresses stale callbacks', async t => {
  const { first, second } = await sessionFiles(t);
  const events = [];
  const { promise, resolve: release } = Promise.withResolvers();
  await writeFile(second, '{}\n');
  const report = fakeReporter(events, event => event.sequence === 1 ? promise : undefined);
  const capture = createPiCapture({ report, launchContext: {}, profileEnv: {} });
  const oldSession = fakePi(capture, first);
  const exact = oldSession.start('startup');
  await Promise.resolve();
  const fence = oldSession.beforeSwitch('resume', second);
  const staleTurn = oldSession.turnEnd();
  assert.equal(events.length, 1);
  release();
  await Promise.all([exact, fence, staleTurn]);
  await oldSession.shutdown('resume', second);
  const replacement = fakePi(capture, second);
  await replacement.start('resume', first);
  // Fault injection: a late callback must never dereference the torn-down ctx.
  await oldSession.turnEnd();
  assert.deepEqual(events.map(e => e.locator?.value ?? e.event), [first, 'invalidate', second]);
});

for (const { name, exact, invalidate, generations } of [
  { name: 'lost exact before commit', exact: 'uncommitted', generations: [0, 0, 1] },
  { name: 'lost exact after commit', exact: 'committed', generations: [0, 0, 1, 2] },
  { name: 'lost invalidation before commit', invalidate: 'uncommitted', generations: [0, 1, 1, 2] },
  { name: 'lost invalidation after commit', invalidate: 'committed', generations: [0, 1, 1, 2] },
  { name: 'both committed reports lost', exact: 'committed', invalidate: 'committed', generations: [0, 0, 1, 1, 2] },
]) {
  test(`Pi fences a replacement using the real store after ${name}`, async t => {
    const { first, second, openDatabase } = await sessionFiles(t);
    await writeFile(second, '{}\n');
    const { store } = openDatabase();
    const owner = { coreId: 'test-core', enrollmentId: 'test-enrollment', terminalId: 't-test' };
    const entry = store.start(owner, 'pi', process.pid, true);
    assert.equal(entry.ok, true);
    const events = [];
    const oldGeneration = exact === 'uncommitted' ? 0 : 1;
    const unavailable = { ok: false, code: 'report-unavailable' };
    let dropInvalidation = invalidate;
    const report = async event => {
      events.push(event);
      if (event.sequence === 1 && exact === 'uncommitted') return unavailable;
      if (event.event === 'invalidate' && event.generation === oldGeneration && dropInvalidation) {
        const lost = dropInvalidation;
        dropInvalidation = undefined;
        if (lost === 'uncommitted') throw new Error('fixture transport failed before delivering the report');
        assert.equal(store.report(owner, entry.token, event, {}).ok, true);
        return unavailable;
      }
      const result = store.report(owner, entry.token, event, {});
      if (event.sequence === 1 && exact === 'committed') {
        assert.equal(result.ok, true);
        return unavailable;
      }
      return result;
    };
    const capture = createPiCapture({ report, launchContext: {}, profileEnv: {} });
    const pi = fakePi(capture, first);
    await pi.start('startup');
    const original = store.nativeRecord(entry.id);
    assert.equal(Boolean(original), exact !== 'uncommitted');

    const switching = await pi.beforeSwitch('resume', second);
    if (invalidate) {
      assert.deepEqual(switching, { cancel: true });
      assert.equal(pi.notices.length, 1);
      assert.deepEqual(store.nativeRecord(entry.id), invalidate === 'uncommitted' ? original : null);
      assert.equal(await pi.beforeSwitch('resume', second), undefined);
    } else {
      assert.equal(switching, undefined);
    }
    assert.equal(store.nativeRecord(entry.id), null);
    await pi.shutdown('resume', second);
    const next = fakePi(capture, second);
    await next.start('resume', first);
    assert.ok(store.nativeRecord(entry.id));
    assert.notEqual(store.nativeRecord(entry.id).recordId, original?.recordId);
    const resume = store.status(owner.coreId, owner.terminalId).invocations[0].manualCommand;
    assert.deepEqual(resume.argv, ['pi', '--session-dir', dirname(second), '--session', second]);
    assert.deepEqual(events.map(e => e.generation), generations);
    assert.deepEqual(events.map(e => e.sequence), generations.map((_, i) => i + 1));
  });
}

for (const committed of [false, true]) {
  test(`Pi retries a stable saved session when the first exact reply is lost ${committed ? 'after' : 'before'} commit`, async t => {
    const { first, openDatabase } = await sessionFiles(t);
    const { store } = openDatabase();
    const owner = { coreId: 'test-core', enrollmentId: 'test-enrollment', terminalId: 't-test' };
    const entry = store.start(owner, 'pi', process.pid, true);
    assert.equal(entry.ok, true);
    const events = [];
    const capture = createPiCapture({ report: async event => {
      events.push(event);
      if (event.sequence !== 1) return store.report(owner, entry.token, event, {});
      if (committed) assert.equal(store.report(owner, entry.token, event, {}).ok, true);
      return { ok: false, code: 'report-unavailable' };
    }, profileEnv: {}, launchContext: {} });
    const pi = fakePi(capture, first);
    await pi.start('startup');
    const initial = store.nativeRecord(entry.id);
    assert.equal(Boolean(initial), committed);
    await pi.turnEnd();
    const confirmed = store.nativeRecord(entry.id);
    assert.ok(confirmed);
    if (committed) assert.deepEqual(confirmed, initial);
    await pi.turnEnd();
    assert.deepEqual(events.map(event => [event.event, event.generation]),
      committed ? [['exact', 0], ['exact', 0], ['exact', 1]] : [['exact', 0], ['exact', 0]]);
  });
}

test('Pi leaves a cancelled replacement fenced until a fresh runtime confirms the same session', async t => {
  const { first } = await sessionFiles(t);
  const events = [];
  const capture = createPiCapture({ report: fakeReporter(events), launchContext: {}, profileEnv: {} });
  const before = fakePi(capture, first);
  before.pi.on('session_before_fork', () => ({ cancel: true }));
  await before.start('startup');
  assert.deepEqual(await before.beforeFork(), { cancel: true });
  // A later extension cancels the fork and the outgoing runtime keeps running.
  await before.turnEnd();
  assert.deepEqual(events.map(e => e.event), ['exact', 'invalidate']);
  await before.shutdown('reload');
  const reloaded = fakePi(capture, first);
  await reloaded.start('reload');
  assert.deepEqual(events.map(e => e.event), ['exact', 'invalidate', 'exact']);
  await reloaded.shutdown('reload');
  assert.deepEqual(events.map(e => e.event), ['exact', 'invalidate', 'exact', 'invalidate']);
});

test('Pi holds reload and declines a concurrent switch until an unavailable store confirms the fence', async t => {
  const { first, second, openDatabase } = await sessionFiles(t);
  const { store } = openDatabase();
  const owner = { coreId: 'test-core', enrollmentId: 'test-enrollment', terminalId: 't-test' };
  const entry = store.start(owner, 'pi', process.pid, true);
  assert.equal(entry.ok, true);
  const prompt = Promise.withResolvers();
  const retry = Promise.withResolvers();
  const events = [];
  let transportReady = true;
  const capture = createPiCapture({
    report: async event => {
      events.push(event);
      return transportReady ? store.report(owner, entry.token, event, {}) : { ok: false, code: 'report-unavailable' };
    },
    launchContext: {}, profileEnv: {},
  });
  const old = fakePi(capture, first, 'tui', { select: (_title, options, settings) => {
    prompt.resolve({ options, timeout: settings.timeout });
    return retry.promise;
  } });
  await old.start('startup');
  const original = store.nativeRecord(entry.id);
  assert.ok(original);
  transportReady = false;
  let reloaded = false;
  const reload = old.shutdown('reload').then(() => { reloaded = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reloaded, false);
  assert.deepEqual(await prompt.promise, { options: ['Retry now', 'Quit Pi'], timeout: 5_000 });
  assert.deepEqual(await old.beforeSwitch('resume', second), { cancel: true });
  assert.deepEqual(store.nativeRecord(entry.id), original);
  assert.equal(events.length, 2);
  transportReady = true;
  retry.resolve('Retry now');
  await reload;
  assert.equal(store.nativeRecord(entry.id), null);

  // The reload drops our extension. Pi can now switch without any handlers.
  const withoutCapture = fakePi(null, first);
  await withoutCapture.start('reload');
  assert.equal(await withoutCapture.beforeSwitch('resume', second), undefined);
  await withoutCapture.shutdown('resume', second);
  assert.equal(store.nativeRecord(entry.id), null);
  assert.equal(store.status(owner.coreId, owner.terminalId).invocations[0].recordId, null);
});

test('Pi quit returns immediately during a reload fence and keeps the reload held until exit', async t => {
  const { first } = await sessionFiles(t);
  const reportStarted = Promise.withResolvers();
  const stalledReport = Promise.withResolvers();
  const capture = createPiCapture({
    report: async event => {
      if (event.event === 'exact') return { ok: true, generation: 1, sequence: event.sequence };
      reportStarted.resolve();
      return stalledReport.promise;
    },
    launchContext: {}, profileEnv: {},
  });
  const pi = fakePi(capture, first);
  await pi.start('startup');
  let reloaded = false;
  let quit = false;
  void pi.shutdown('reload').then(() => { reloaded = true; });
  await reportStarted.promise;
  void pi.shutdown('quit').then(() => { quit = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(quit, true);
  assert.equal(reloaded, false);
  stalledReport.resolve({ ok: false, code: 'report-unavailable' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reloaded, false);
});

test('Pi quit from the retry dialog uses its ordinary shutdown callback', async t => {
  const { first } = await sessionFiles(t);
  const events = [];
  let quitRequested = false;
  const capture = createPiCapture({
    report: async event => {
      events.push(event);
      return event.event === 'exact' ? { ok: true, generation: 1 } : { ok: false, code: 'stale-report' };
    },
    launchContext: {}, profileEnv: {},
  });
  const pi = fakePi(capture, first, 'tui', { select: async () => 'Quit Pi', shutdown: () => { quitRequested = true; } });
  await pi.start('startup');
  let reloaded = false;
  void pi.shutdown('reload').then(() => { reloaded = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(quitRequested, true);
  await pi.shutdown('quit');
  assert.equal(reloaded, false);
  assert.deepEqual(events.map(event => [event.event, event.generation]), [['exact', 0], ['invalidate', 1]]);
});

test('Pi retires recovery if a late overlapping reload can replace a fresh binding', async t => {
  const { first } = await sessionFiles(t);
  const events = [];
  const capture = createPiCapture({ report: fakeReporter(events), launchContext: {}, profileEnv: {} });
  const old = fakePi(capture, first);
  await old.start('startup');
  await old.shutdown('reload');
  const fresh = fakePi(capture, first);
  await fresh.start('reload');

  // A second host reload took the same old-runner snapshot and reached the
  // capture handler only after the first reload installed a fresh runner.
  await old.shutdown('reload');
  const next = fakePi(capture, first);
  await next.start('reload');
  await next.turnEnd();
  assert.deepEqual(events.map(event => event.event), ['exact', 'invalidate', 'exact', 'invalidate']);
});

test('Pi and Claude only install capture in an explicitly managed child', () => {
  const { pi, handlers } = fakePi(null, resolve('session.jsonl'));
  registerPiCapture(pi, {});
  registerPiCapture(pi, managedEnv);
  assert.equal(handlers.size, 0);
  assert.equal(managedReporter('claude', managedEnv), null);
});

test('Claude launch settings are additive and capture only the launch session and later switches', async () => {
  const profile = resolve('custom Claude profile');
  const context = { ...planContext, version: '2.1.332', env: { CLAUDE_CONFIG_DIR: profile } };
  const original = ['claude', '--effort', 'high', '--resume', sessionId, 'Do not persist this task'];
  const launch = prepareCaptureLaunch('claude', original, context);
  assert.equal(launch.supported, true);
  assert.deepEqual([launch.argv[0], ...launch.argv.slice(3)], original);
  const settings = JSON.parse(launch.argv[2]);
  assert.deepEqual(Object.keys(settings), ['hooks']);
  assert.deepEqual(Object.keys(settings.hooks), ['SessionStart']);
  const [registration] = settings.hooks.SessionStart;
  assert.equal(registration.matcher, 'startup|resume|clear');
  assert.equal(registration.hooks[0].command, process.execPath);
  assert.match(registration.hooks[0].args[0], /capture-claude\.mjs$/);
  const events = [];
  const env = { ...context.env, ...managedEnv, ...launch.env };
  const report = async event => { events.push(event); return { ok: true }; };
  const payload = { hook_event_name: 'SessionStart', source: 'resume', session_id: sessionId, cwd: planContext.cwd, extra: 'discard this' };
  const now = () => 1000;
  await captureClaudeStart({ ...payload, source: 'startup' }, env, report, now);
  await captureClaudeStart({ ...payload, source: 'compact' }, env, report, now);
  await captureClaudeStart({ ...payload, hook_event_name: 'SessionEnd' }, env, report, now);
  await captureClaudeStart({ ...payload, agent_id: 'agent-fixture' }, env, report, now);
  await captureClaudeStart(payload, env, report, now);
  assert.deepEqual(events, [{ event: 'exact', generation: 0, sequence: 2000, locator: { kind: 'id', value: sessionId },
    cwd: planContext.cwd, profileEnv: { CLAUDE_CONFIG_DIR: profile }, launchContext: { effort: 'high' }, automatic: false }]);
  for (const args of [['--bare'], ['--settings', 'my-settings.json'], ['--print'], ['--resume', 'named-session']]) {
    const argv = ['claude', ...args];
    const refused = prepareCaptureLaunch('claude', argv, context);
    assert.equal(refused.supported, false);
    assert.equal(refused.argv, undefined);
  }
  assert.equal(prepareCaptureLaunch('claude', original, { ...context, phase: 'recover' }).supported, false);
  assert.equal(prepareCaptureLaunch('claude', ['claude'], { ...context, env: { CLAUDE_CODE_SIMPLE: '1' } }).supported, false);
  assert.equal(prepareCaptureLaunch('claude', ['claude'], { ...context, env: { CLAUDE_CONFIG_DIR: 'relative' } }).supported, false);
});

test('Claude recovery follows /clear and in-app /resume, and an older hook stays stale', async t => {
  const { cwd, openDatabase } = await sessionFiles(t);
  const { store } = openDatabase();
  const owner = { coreId: 'test-core', enrollmentId: 'test-enrollment', terminalId: 't-test' };
  const { token } = store.start(owner, 'claude', process.pid, false);
  const launch = prepareCaptureLaunch('claude', ['claude'], { ...planContext, cwd, version: '2.1.332' });
  const env = { ...managedEnv, ...launch.env };
  const report = async event => store.report(owner, token, event, {});
  const hook = (source, id, at) => captureClaudeStart({ hook_event_name: 'SessionStart', source, session_id: id, cwd }, env, report, () => at);
  const saved = () => JSON.parse(store.recipe(store.current(owner).record_id).payload).locator.value;
  assert.equal((await hook('startup', sessionId, 1000)).ok, true);
  assert.equal(saved(), sessionId);
  assert.equal((await hook('clear', otherId, 3000)).ok, true);
  assert.equal(saved(), otherId);
  assert.equal((await hook('resume', sessionId, 2000)).code, 'stale-report');
  assert.equal(saved(), otherId);
  assert.equal((await hook('resume', sessionId, 4000)).ok, true);
  assert.equal(saved(), sessionId);
  assert.equal(store.current(owner).phase, 'active');
});

test('Claude management and noninteractive commands preserve their ordinary launch', () => {
  const context = { ...planContext, version: '2.1.332' };
  for (const argv of [
    ['claude', 'ultrareview', 'HEAD'], ['claude', 'self-hosted-runner', 'setup'], ['claude', 'gateway'],
    ['claude', 'purge'], ['claude', 'respawn'], ['claude', 'rm'], ['claude', 'stop'], ['claude', 'kill'],
  ]) {
    const original = [...argv];
    assert.equal(prepareCaptureLaunch('claude', argv, context).supported, false);
    assert.deepEqual(argv, original);
  }
  assert.equal(prepareCaptureLaunch('claude', ['claude', '--', 'ultrareview'], context).supported, true);
});

test('real report CLI accepts the Pi profile and keeps the token out of the recipe', async t => {
  const { cwd, first, second, openDatabase } = await sessionFiles(t);
  const { db, store } = openDatabase();
  const owner = { coreId: 'test-core', enrollmentId: 'test-enrollment', terminalId: 't-test' };
  const entry = store.start(owner, 'pi', process.pid, false);
  assert.equal(entry.ok, true);
  const agentDir = join(cwd, 'profile');
  const sessionDir = join(cwd, 'sessions');
  const launch = prepareCaptureLaunch('pi', ['pi', '--agent-dir', agentDir, '--session-dir', sessionDir], planContext);
  const env = { ...managedEnv, ...launch.env, PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessionDir,
    KAVEX_RECOVERY_DB: db, KAVEX_RECOVERY_REPORT_TOKEN: entry.token };
  const fake = fakePi(null, first, 'tui', { sessionDir });
  registerPiCapture(fake.pi, env);
  await fake.start('startup');
  const [status] = store.status(owner.coreId, owner.terminalId, owner.enrollmentId).invocations;
  assert.deepEqual(status.manualCommand, { argv: ['pi', '--agent-dir', agentDir, '--session-dir', sessionDir, '--session', first], cwd,
    env: { PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessionDir }, unsetEnv: [] });
  assert.doesNotMatch(JSON.stringify(status), new RegExp(entry.token));
  assert.equal(await fake.beforeSwitch('new'), undefined);
  assert.equal(store.status(owner.coreId, owner.terminalId, owner.enrollmentId).invocations[0].manualCommand, null);
  await fake.shutdown('new', second);
  await writeFile(second, '{}\n');
  const replacement = fakePi(null, second, 'tui', { sessionDir });
  registerPiCapture(replacement.pi, env);
  await replacement.start('new', first);
  await replacement.shutdown('quit');
  assert.equal(store.status(owner.coreId, owner.terminalId, owner.enrollmentId).invocations[0].phase, 'active');
  store.finish(entry.id, 'ended');
  const [ended] = store.status(owner.coreId, owner.terminalId, owner.enrollmentId).invocations;
  assert.equal(ended.phase, 'ended');
  assert.equal(ended.automatic, false);
});

test('Claude hook subprocess keeps runtime output off stdout and rejects malformed stdin', async t => {
  const { cwd, openDatabase } = await sessionFiles(t);
  const { db, store } = openDatabase();
  const owner = { coreId: 'test-core', enrollmentId: 'test-enrollment', terminalId: 't-test' };
  const entry = store.start(owner, 'claude', process.pid, false);
  assert.equal(entry.ok, true);
  const launch = prepareCaptureLaunch('claude', ['claude'], { ...planContext, version: '2.1.332' });
  const { command, args } = JSON.parse(launch.argv[2]).hooks.SessionStart[0].hooks[0];
  const env = { HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, HERDR_APP_HOME: cwd,
    HC_SESSION: 'kavex-claude-capture-fixture', ...managedEnv, ...launch.env,
    KAVEX_RECOVERY_DB: db, KAVEX_RECOVERY_REPORT_TOKEN: entry.token };
  for (const input of ['{"session_id":', ' '.repeat(70_000)]) {
    const hook = spawnSync(command, args, { encoding: 'utf8', input, env });
    assert.equal(hook.status, 0);
    assert.equal(hook.stdout, '');
    assert.equal(hook.stderr, '');
    assert.equal(store.status(owner.coreId, owner.terminalId, owner.enrollmentId).invocations[0].manualCommand, null);
  }
  const input = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: sessionId, cwd });
  const imported = spawnSync(command, ['-e', `import(${JSON.stringify(pathToFileURL(args[0]).href)})`], { encoding: 'utf8', input, env });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(store.status(owner.coreId).invocations[0].manualCommand, null);
  const alias = join(cwd, 'hook alias');
  await symlink(dirname(args[0]), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const hook = spawnSync(command, [join(alias, 'capture-claude.mjs')], { encoding: 'utf8', input, env });
  assert.equal(hook.status, 0);
  assert.equal(hook.stdout, '');
  assert.equal(hook.stderr, '');
  const [status] = store.status(owner.coreId, owner.terminalId, owner.enrollmentId).invocations;
  assert.equal(status.automatic, false);
  assert.deepEqual(status.manualCommand, { argv: ['claude', '--resume', sessionId], cwd, env: {}, unsetEnv: ['CLAUDE_CONFIG_DIR'] });
  store.finish(entry.id, 'ended');
  const next = store.start(owner, 'claude', process.pid, false);
  assert.equal(next.ok, true);
  const bootstrapped = spawnSync(command, ['-e', 'import(require("node:url").pathToFileURL(process.argv[1]).href)', join(alias, 'capture-claude.mjs')], {
    encoding: 'utf8', input, env: { ...env, KAVEX_RECOVERY_REPORT_TOKEN: next.token }, timeout: 5000,
  });
  assert.equal(bootstrapped.status, 0, bootstrapped.stderr);
  assert.equal(bootstrapped.stdout + bootstrapped.stderr, '');
  assert.deepEqual(store.status(owner.coreId).invocations[0].manualCommand, status.manualCommand);
});
