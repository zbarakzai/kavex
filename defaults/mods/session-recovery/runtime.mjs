import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readSync, realpathSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, normalize, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildResumeCommand, recoveryCapability, resumeAgentForProgram } from './adapters.js';
import { isEntryPoint } from './entry.mjs';
import { holdOwnerLifetime, ownerLifetimeEnded } from './owner-lifetime.mjs';
import { copyPhases, envValue, hostPath as sharedHostPath, maxManualPacketLength, uuid } from './shared.js';

const runtimePath = fileURLToPath(import.meta.url);
const windows = process.platform === 'win32';
const version = 1;
const schemaVersion = 4;
const invocationMetadata = ['pi_file_key', 'launcher', 'owner_lifetime', 'location', 'selection'];
const pollMs = 200;
const recentLaunchMs = 60_000;
const captureDeadlineMs = 30_000;
const startupLimit = 2;
const maxReportBytes = 16_384;
const maxProbeReasonLength = 400;
const modes = new Set(['ask', 'auto', 'workspace-only']);
const ownerPhases = new Set(['unknown', 'active', 'ending', 'pending', 'approved', 'starting', 'awaiting-capture', 'unconfirmed']);
const hookAgents = new Set(['claude', 'codex', 'antigravity', 'opencode', 'opencode2']);
const clickTicketMs = 20_000;
const control = /[\x00-\x1f\x7f-\x9f]/u;
const opaque = /^[a-f0-9]{32}$/u;
const ownerPart = /^[a-zA-Z0-9_.:-]{1,200}$/u;
const sha256 = text => createHash('sha256').update(text).digest('hex');
const randomId = () => randomBytes(16).toString('hex');
const newToken = () => randomBytes(32).toString('hex');
const refusal = code => ({ ok: false, code });

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Processes we cannot inspect conservatively block replay.
    return error.code !== 'ESRCH';
  }
}

function ownerFromEnv(env) {
  return { coreId: env.KAVEX_RECOVERY_CORE_ID, terminalId: env.HC_TERMINAL_ID, enrollmentId: env.KAVEX_RECOVERY_ENROLLMENT_ID };
}

function validOwner(owner) {
  return [owner?.coreId, owner?.terminalId, owner?.enrollmentId].every(value => typeof value === 'string' && ownerPart.test(value));
}

// The core keeps these labels with the terminal across a restart. Launch
// environment overrides, in contrast, belong to the original process only.
function hc(env, ...args) {
  try {
    const executable = windows ? windowsProgram('hc.exe', dirname(runtimePath), env) : 'hc';
    if (!executable) return null;
    const childEnv = overlayEnv(env, {}, ['OSC7577_TOKEN', 'KAVEX_RECOVERY_REPORT_TOKEN']);
    return JSON.parse(execFileSync(executable, [...args, '--json'], {
      cwd: dirname(runtimePath), env: childEnv, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 2000,
      killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1024 * 1024,
    }));
  } catch { return null; }
}

function keptTerminal(env) {
  const id = env.HC_TERMINAL_ID;
  if (!id || !ownerPart.test(id)) return null;
  const terminal = hc(env, 'get', id);
  return terminal?.address === id && terminal.keep && terminal.state === 'live' ? terminal : null;
}

function terminalLocation(env, owner, enroll = false) {
  const terminal = keptTerminal(env);
  const labels = terminal?.labels;
  const space = labels?.['kavex.space'];
  const tab = labels?.['kavex.tab'];
  if (!space || !tab || !ownerPart.test(space) || !ownerPart.test(tab)) return null;
  if (enroll && !labels['kavex.recovery-enrollment']) {
    // A ticket starts through the ordinary pane/tab commands.
    if (!hc(env, 'label', owner.terminalId, 'kavex.recovery-enrollment=' + owner.enrollmentId)) return null;
  } else if (labels['kavex.recovery-enrollment'] !== owner.enrollmentId) return null;
  const where = typeof labels.where === 'string' ? labels.where.slice(0, 1024) : undefined;
  return { space, tab, where };
}

function sameOwner(row, owner) {
  return row.core_id === owner.coreId && row.terminal_id === owner.terminalId && row.enrollment_id === owner.enrollmentId;
}

function unresolvedOwner(row) {
  if (row.phase === 'unconfirmed' && row.exact_key !== null) return true;
  // Until a clicked launch reports its exact session, a lost owner may have
  // left the agent running. Once it reports, it is an ordinary managed session.
  if (clickMayHaveSpawned(row) && !row.capture_seen) return ownerPhases.has(row.phase);
  return row.source_record_id !== null && row.launched_ms !== null &&
    (['awaiting-capture', 'unconfirmed'].includes(row.phase) || (row.phase === 'ending' && !row.capture_seen));
}

function clickMayHaveSpawned(row) {
  return row.source_record_id === null && row.launched_ms !== null;
}

function mayReopen(row) {
  return row.phase === 'ended' || copyPhases.has(row.phase) ||
    (row.launched_ms === null && ['pending', 'approved', 'starting', 'abandoned'].includes(row.phase));
}

function clickKey(record) {
  const { agent, locator } = record;
  const key = locator.kind === 'file' ? physicalFileKey(locator.value) ?? pathKey(locator.value)
    : uuid.test(locator.value) ? locator.value.toLowerCase() : locator.value;
  return sha256(JSON.stringify([agent === 'opencode2' ? 'opencode' : agent, key]));
}

function defaultDbPath(env) {
  if (env.KAVEX_RECOVERY_DB !== undefined) return env.KAVEX_RECOVERY_DB;
  if (windows) return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'kavex', 'session-recovery', 'recovery.sqlite');
  const state = isAbsolute(env.XDG_STATE_HOME ?? '') ? env.XDG_STATE_HOME : join(homedir(), '.local', 'state');
  return join(state, 'kavex', 'session-recovery', 'recovery.sqlite');
}

function assertPrivatePath(path, isDirectory) {
  const stat = lstatSync(path);
  // Windows inherits the current user's LocalAppData ACL on the private directory.
  if ((isDirectory ? !stat.isDirectory() : !stat.isFile()) ||
      (!windows && ((stat.mode & 0o077) || stat.uid !== process.getuid()))) {
    throw new Error('Recovery database requires a private file and directory.');
  }
}

function privateFile(path) {
  if (!hostPath(path)) throw new Error('Recovery database requires an absolute path.');
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertPrivatePath(directory, true);
  try {
    closeSync(openSync(path, 'ax', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  assertPrivatePath(path, false);
}

function databaseReady(path, coreId) {
  if (!hostPath(path)) return false;
  try {
    assertPrivatePath(dirname(path), true);
    assertPrivatePath(path, false);
    accessSync(path, constants.R_OK | constants.W_OK);
    accessSync(dirname(path), constants.W_OK);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 250; PRAGMA trusted_schema = OFF');
      if (![1, 2, 3, schemaVersion].includes(db.prepare('PRAGMA user_version').get().user_version) ||
          db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') return false;
      db.prepare('SELECT revision FROM policy WHERE core_id = ?').get(coreId);
      db.prepare('SELECT id FROM invocations WHERE core_id = ? LIMIT 1').get(coreId);
      return true;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

function sorted(object) {
  return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
}

function recipePayload(record) {
  const { agent, locator, cwd, profileEnv, launchContext } = record;
  return JSON.stringify({ agent, locator: { kind: locator.kind, value: locator.value }, cwd, profileEnv: sorted(profileEnv), launchContext: sorted(launchContext) });
}

// The helper is handed programs, databases and working folders by the platform.
function hostPath(path) {
  return sharedHostPath(path, { device: true });
}

function canonicalPath(path, allowMissing = false) {
  const suffix = [];
  for (;;) {
    try {
      return join(realpathSync.native(path), ...suffix.reverse());
    } catch (error) {
      if (!allowMissing || error.code !== 'ENOENT') return null;
      // Profile locations can be created lazily. Resolve their existing parent,
      // but decline a dangling link or a missing path with unresolved traversal.
      try { lstatSync(path); return null; } catch (statError) { if (statError.code !== 'ENOENT') return null; }
      const parent = dirname(path);
      const name = basename(path);
      if (parent === path || name === '..' || name === '.') return null;
      suffix.push(name);
      path = parent;
    }
  }
}

function pathKey(path) {
  return windows ? path.toLowerCase() : path;
}

function pathIdentity(path, allowMissing = false) {
  const canonical = canonicalPath(path, allowMissing);
  return canonical === null ? null : pathKey(canonical);
}

function canonicalRecipe(record) {
  const cwd = canonicalPath(record.cwd, true);
  const locator = { ...record.locator };
  if (locator.kind === 'file') locator.value = canonicalPath(locator.value);
  if (cwd === null || locator.value === null) return null;
  const profileEnv = {};
  for (const [key, path] of Object.entries(record.profileEnv)) {
    const target = canonicalPath(path, true);
    if (target === null) return null;
    profileEnv[key] = target;
  }
  const launchContext = { ...record.launchContext };
  for (const key of ['agentDir', 'sessionDir']) {
    if (launchContext[key] === undefined) continue;
    const target = canonicalPath(launchContext[key], true);
    if (target === null) return null;
    launchContext[key] = target;
  }
  return { agent: record.agent, locator, cwd, profileEnv, launchContext };
}

function exactKey(record, identifyPath = pathIdentity) {
  const { agent, locator, profileEnv, launchContext } = record;
  const session = locator.kind === 'file' ? identifyPath(locator.value) : locator.value;
  if (session === null) return null;
  // Different cwd and launch options can still point at the same saved session.
  // Reserve conservatively across aliases of an effective profile.
  const { profile, launcher, agentDir, sessionDir } = launchContext;
  const metadata = { ...profileEnv };
  if (agentDir) metadata.PI_CODING_AGENT_DIR = agentDir;
  if (sessionDir) metadata.PI_CODING_AGENT_SESSION_DIR = sessionDir;
  for (const [name, path] of Object.entries(metadata)) {
    const canonical = identifyPath(path, true);
    if (canonical === null) return null;
    metadata[name] = canonical;
  }
  const value = uuid.test(session) ? session.toLowerCase() : session;
  const family = agent === 'opencode2' ? 'opencode' : agent;
  return sha256(JSON.stringify([family, locator.kind, value, sorted(metadata), profile ?? null, launcher ?? null]));
}

function confirmationKey(canonical) {
  const options = { ...canonical.launchContext };
  delete options.agentDir;
  delete options.sessionDir;
  return sha256(JSON.stringify([exactKey(canonical, pathKey), pathKey(canonical.cwd), sorted(options)]));
}

function ownershipKey(canonical, exact) {
  if (canonical.agent === 'pi' && canonical.locator.kind === 'file') {
    return sha256(JSON.stringify(['pi', 'file', pathKey(canonical.locator.value)]));
  }
  return exact;
}

function physicalFileKey(path) {
  try {
    const stat = statSync(path, { bigint: true });
    return stat.isFile() && stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : null;
  } catch {
    return null;
  }
}

function piFileKey(canonical) {
  return canonical.agent === 'pi' && canonical.locator.kind === 'file' ? physicalFileKey(canonical.locator.value) : null;
}

function fileExists(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

function profileMatches(record, env, useRecorded) {
  return recoveryCapability(record.agent).profileEnvKeys.every(name => {
    const recorded = record.profileEnv[name];
    const inherited = envValue(env, name);
    if ((useRecorded && recorded !== undefined) || recorded === inherited) return true;
    if (recorded === undefined || !hostPath(inherited)) return false;
    const identity = pathIdentity(recorded, true);
    return identity !== null && identity === pathIdentity(inherited, true);
  });
}

function eventShape(event) {
  if (!event || Object.getPrototypeOf(event) !== Object.prototype) return false;
  const keys = ['event', 'generation', 'sequence'];
  if (event.event === 'exact') {
    keys.push('locator', 'cwd', 'profileEnv', 'launchContext');
    if (Object.hasOwn(event, 'automatic')) {
      if (typeof event.automatic !== 'boolean') return false;
      keys.push('automatic');
    }
  } else if (event.event !== 'invalidate' && event.event !== 'end') return false;
  return Object.keys(event).length === keys.length && keys.every(key => Object.hasOwn(event, key)) &&
    Number.isSafeInteger(event.generation) && event.generation >= 0 &&
    Number.isSafeInteger(event.sequence) && event.sequence > 0;
}

const schema = `
  CREATE TABLE policy (
    core_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL CHECK (mode IN ('ask', 'auto', 'workspace-only')),
    revision INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE invocations (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL CHECK (version = 1),
    core_id TEXT NOT NULL,
    terminal_id TEXT NOT NULL,
    enrollment_id TEXT NOT NULL,
    agent TEXT NOT NULL,
    pid INTEGER NOT NULL,
    native INTEGER NOT NULL,
    current INTEGER NOT NULL,
    phase TEXT NOT NULL,
    detail TEXT,
    record_id TEXT,
    capture_seen INTEGER NOT NULL DEFAULT 0,
    exact_key TEXT,
    session_key TEXT,
    ${invocationMetadata.map(name => `${name} TEXT`).join(',\n    ')},
    source_record_id TEXT UNIQUE,
    pinned_key TEXT,
    token_hash TEXT UNIQUE,
    revision INTEGER NOT NULL DEFAULT 0,
    generation INTEGER NOT NULL DEFAULT 0,
    sequence INTEGER NOT NULL DEFAULT 0,
    policy_revision INTEGER,
    launched_ms INTEGER,
    spawned_ms INTEGER,
    updated_ms INTEGER NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX current_terminal ON invocations (core_id, terminal_id) WHERE current = 1;
  CREATE INDEX exact_session ON invocations (core_id, session_key);
  CREATE INDEX recent_attempt ON invocations (core_id, launched_ms) WHERE launched_ms IS NOT NULL;
  CREATE TABLE recipes (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL CHECK (version = 1),
    invocation_id TEXT NOT NULL REFERENCES invocations(id),
    generation INTEGER NOT NULL,
    automatic INTEGER NOT NULL CHECK (automatic IN (0, 1)),
    payload TEXT NOT NULL
  ) STRICT;
`;

const clickSchema = `CREATE TABLE IF NOT EXISTS click_resumes (
  ticket_hash TEXT PRIMARY KEY,
  core_id TEXT NOT NULL,
  record_id TEXT NOT NULL REFERENCES recipes(id),
  source_revision INTEGER NOT NULL,
  session_key TEXT NOT NULL,
  expires_ms INTEGER NOT NULL,
  invocation_id TEXT UNIQUE REFERENCES invocations(id),
  detail TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS click_session ON click_resumes (core_id, session_key) WHERE invocation_id IS NULL;`;

export function openStore(path, options) {
  privateFile(path);
  const db = new DatabaseSync(path);
  try {
    return new RecoveryStore(db, path, options);
  } catch (error) {
    db.close();
    throw error;
  }
}

class RecoveryStore {
  constructor(db, path, { now = Date.now, isAlive, buildCommand = buildResumeCommand } = {}) {
    this.db = db;
    this.path = path;
    this.now = now;
    this.isAlive = isAlive ?? processIsAlive;
    this.trackLifetime = isAlive === undefined;
    this.lease = null;
    this.buildCommand = buildCommand;
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF');
    const journal = db.prepare('PRAGMA journal_mode = WAL').get();
    if (journal.journal_mode !== 'wal') throw new Error('Recovery database requires WAL.');
    const missingMetadata = () => {
      const columns = new Set(db.prepare('PRAGMA table_info(invocations)').all().map(column => column.name));
      return invocationMetadata.filter(name => !columns.has(name));
    };
    if (db.prepare('PRAGMA user_version').get().user_version !== schemaVersion || missingMetadata().length ||
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'click_resumes'").get()) {
      this.write(() => {
        const current = db.prepare('PRAGMA user_version').get().user_version;
        if (current === 0) db.exec(schema);
        else if (current === 1 || current === 2 || current === 3) {
          if (current === 1) this.upgradeV1();
          if (current < 3) db.exec('ALTER TABLE invocations ADD COLUMN pinned_key TEXT');
          this.upgradeSessionKey();
        } else if (current !== schemaVersion) throw new Error('Unsupported recovery database version.');
        // Staged v4 helpers still open this database. Keep their path-based
        // column intact and add invocation metadata without changing user_version.
        for (const name of missingMetadata()) db.exec(`ALTER TABLE invocations ADD COLUMN ${name} TEXT`);
        db.exec(clickSchema);
        db.exec(`PRAGMA user_version = ${schemaVersion}`);
      });
    }
  }

  close() {
    let retain = true;
    try {
      if (this.lease) {
        const rows = this.db.prepare('SELECT phase FROM invocations WHERE owner_lifetime = ?').all(this.lease.id);
        retain = rows.some(row => ownerPhases.has(row.phase));
      }
    } finally {
      try { this.db.close(); } finally { this.lease?.close(retain); }
    }
  }

  upgradeV1() {
    this.db.exec('ALTER TABLE invocations ADD COLUMN spawned_ms INTEGER');
    const rows = this.db.prepare('SELECT * FROM invocations WHERE exact_key IS NOT NULL').all();
    const updateKey = this.db.prepare('UPDATE invocations SET exact_key = ? WHERE id = ?');
    const disarm = this.db.prepare('UPDATE recipes SET automatic = 0 WHERE id = ?');
    const legacyPath = path => windows ? normalize(path).toLowerCase() : normalize(path);
    for (const row of rows) {
      const recipe = this.recipe(row.record_id ?? row.source_record_id);
      if (!recipe) continue;
      let record;
      try { record = JSON.parse(recipe.payload); } catch { continue; }
      if (!this.buildCommand(record).ok || record.agent !== row.agent || exactKey(record, legacyPath) !== row.exact_key) continue;
      const canonical = exactKey(record);
      if (canonical === row.exact_key) continue;
      // Index an accessible alias for duplicate detection. A new authenticated
      // report must arm it again because v1 did not record where the alias pointed.
      if (canonical !== null) updateKey.run(canonical, row.id);
      disarm.run(recipe.id);
    }
  }

  upgradeSessionKey() {
    this.db.exec(`ALTER TABLE invocations ADD COLUMN session_key TEXT;
      UPDATE invocations SET session_key = exact_key WHERE agent <> 'pi';
      DROP INDEX exact_session;
      CREATE INDEX exact_session ON invocations (core_id, session_key);`);
    const rows = this.db.prepare("SELECT * FROM invocations WHERE agent = 'pi' AND exact_key IS NOT NULL").all();
    const update = this.db.prepare('UPDATE invocations SET session_key = ? WHERE id = ?');
    for (const row of rows) {
      const recipe = this.recipe(row.record_id ?? row.source_record_id);
      if (!recipe) continue;
      let record;
      try { record = JSON.parse(recipe.payload); } catch { continue; }
      if (!this.validation(record).ok || record.agent !== row.agent) continue;
      const canonical = canonicalRecipe(record);
      if (canonical && exactKey(canonical, pathKey) === row.exact_key) {
        update.run(ownershipKey(canonical, row.exact_key), row.id);
      }
    }
  }

  write(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  invocation(id) {
    return this.db.prepare('SELECT * FROM invocations WHERE id = ?').get(id);
  }

  current(owner) {
    return this.db.prepare('SELECT * FROM invocations WHERE core_id = ? AND terminal_id = ? AND current = 1')
      .get(owner.coreId, owner.terminalId);
  }

  addInvocation(owner, agent, pid, native, phase, { token = null, source = null, launcher = source?.launcher ?? null, location = source?.location ?? null, policyRevision = null, detail = null } = {}) {
    const id = randomId();
    let lifetime = null;
    if (this.trackLifetime && pid === process.pid && ownerPhases.has(phase)) {
      this.lease ??= holdOwnerLifetime(this.path);
      lifetime = this.lease?.id ?? null;
    }
    this.db.prepare(`INSERT INTO invocations (
      id, version, core_id, terminal_id, enrollment_id, agent, pid, owner_lifetime, native, current,
      phase, detail, source_record_id, exact_key, session_key, pi_file_key, launcher, location, token_hash, policy_revision, updated_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, version, owner.coreId, owner.terminalId, owner.enrollmentId, agent, pid, lifetime, Number(native),
        phase, detail, source?.record_id ?? null, source?.exact_key ?? null, source?.session_key ?? null,
        source?.pi_file_key ?? null, launcher, location, token ? sha256(token) : null, policyRevision, this.now());
    return id;
  }

  supersede(id) {
    this.db.prepare(`UPDATE invocations SET current = 0, token_hash = NULL, revision = revision + 1,
      phase = CASE WHEN phase IN ('pending', 'approved', 'starting') THEN 'abandoned'
        WHEN phase IN ('active', 'unknown') OR (phase = 'ending' AND (launched_ms IS NULL OR capture_seen = 1)) THEN 'lost'
        ELSE phase END,
      detail = CASE WHEN phase IN ('pending', 'approved', 'starting') THEN 'owner-gone' ELSE detail END,
      updated_ms = ? WHERE id = ?`).run(this.now(), id);
  }

  start(owner, agent, pid, native, launcher = null, location = null, selection = null) {
    if (!validOwner(owner)) return refusal('invalid-owner');
    if (!recoveryCapability(agent).exactCommand) return refusal('unsupported-agent');
    return this.write(() => {
      const current = this.current(owner);
      if (current && this.ownerLive(current)) return refusal('owner-live');
      if (current) this.supersede(current.id);
      const token = newToken();
      const id = this.addInvocation(owner, agent, pid, native, 'unknown', { token, launcher, location: location && JSON.stringify(location) });
      if (selection) {
        this.db.prepare('UPDATE invocations SET selection = ?, token_hash = NULL WHERE id = ?')
          .run(JSON.stringify(selection), id);
        if (selection.locator) this.saveSelection(this.invocation(id), selection.locator.value);
      }
      return { ok: true, id, token };
    });
  }

  select(core, enrollment, revision, value) {
    return this.write(() => {
      const row = this.db.prepare('SELECT * FROM invocations WHERE core_id = ? AND enrollment_id = ? AND current = 1')
        .get(core, enrollment);
      if (!row?.selection || row.record_id || row.revision !== revision) return refusal('stale-record');
      return this.saveSelection(row, value);
    });
  }

  saveSelection(row, value) {
    const context = JSON.parse(row.selection);
    const format = recoveryCapability(row.agent).exactCommand;
    const kind = format === 'id-or-file' ? (hostPath(value) ? 'file' : 'id') : format;
    const event = { ...context, sequence: 1, locator: { kind, value }, automatic: false };
    const saved = this.recordExact(row, event, context.profileEnv);
    if (saved.ok && row.phase !== 'unknown') {
      this.transition(row.id, row.phase === 'unconfirmed' ? 'lost' : row.phase, row.detail);
    }
    return saved;
  }

  ownerLive(row) {
    if (!ownerPhases.has(row.phase) || !this.isAlive(row.pid)) return false;
    if (!this.trackLifetime || !row.owner_lifetime || row.owner_lifetime === this.lease?.id) return true;
    return !ownerLifetimeEnded(this.path, row.owner_lifetime);
  }

  validation(record) {
    const command = this.buildCommand(record);
    if (!command.ok) return refusal(command.code);
    if (!hostPath(record.cwd) || command.cwd !== record.cwd) return refusal('invalid-cwd');
    if (!Object.values(record.profileEnv).every(hostPath)) return refusal('invalid-profile');
    if (record.locator.kind === 'file' && (!hostPath(record.locator.value) || !fileExists(record.locator.value))) {
      return refusal('session-file-unavailable');
    }
    return command;
  }

  report(owner, token, event, env) {
    if (!validOwner(owner)) return refusal('invalid-owner');
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/u.test(token)) return refusal('invalid-token');
    if (!eventShape(event)) return refusal('invalid-event');
    return this.write(() => {
      const row = this.db.prepare('SELECT * FROM invocations WHERE token_hash = ?').get(sha256(token));
      if (!row) return refusal('invalid-token');
      if (!sameOwner(row, owner)) return refusal('wrong-owner');
      if (!row.current || !['unknown', 'active', 'awaiting-capture'].includes(row.phase)) return refusal('ended-invocation');
      if (!this.ownerLive(row)) return refusal('owner-gone');
      if (event.generation !== row.generation || event.sequence <= row.sequence) {
        return {
          ok: false, code: 'stale-report', generation: row.generation, sequence: row.sequence,
          hasRecord: row.record_id !== null && row.phase === 'active',
        };
      }

      if (event.event === 'exact') return this.recordExact(row, event, env);
      const generation = row.generation + 1;
      const ending = event.event === 'end';
      const awaiting = row.phase === 'awaiting-capture';
      const phase = ending ? 'ending' : awaiting ? 'awaiting-capture' : 'unknown';
      const recordId = ending ? row.record_id : null;
      const key = ending || awaiting ? row.exact_key : null;
      const sessionKey = ending || awaiting ? row.session_key : null;
      const fileKey = ending || awaiting ? row.pi_file_key : null;
      this.db.prepare(`UPDATE invocations SET phase = ?, generation = ?, sequence = ?, record_id = ?, exact_key = ?, session_key = ?, pi_file_key = ?,
        revision = revision + 1, updated_ms = ? WHERE id = ?`)
        .run(phase, generation, event.sequence, recordId, key, sessionKey, fileKey, this.now(), row.id);
      return { ok: true, recordId, generation, sequence: event.sequence };
    });
  }

  recordExact(row, event, env) {
    const { locator, cwd, profileEnv, launchContext } = event;
    const clicked = clickMayHaveSpawned(row);
    if (clicked && event.automatic && row.agent !== 'pi') return refusal('invalid-event');
    // Only a managed, pinned launch with a matching kept terminal may
    // promote a hook's exact UUID to an in-place recovery command.
    const automatic = event.automatic === true || Boolean(row.native && row.launcher && row.location && hookAgents.has(row.agent));
    const record = { agent: row.agent, locator, cwd, profileEnv, launchContext };
    const command = this.validation(record);
    if (!command.ok) return command;
    if (!profileMatches(record, env, false)) return refusal('profile-changed');
    const payload = recipePayload(record);
    const canonical = canonicalRecipe(record);
    if (canonical === null) return refusal('identity-unavailable');
    const key = exactKey(canonical, pathKey);
    const sessionKey = ownershipKey(canonical, key);
    const fileKey = piFileKey(canonical);
    if (row.agent === 'pi' && fileKey === null) return refusal('identity-unavailable');
    let recordId = row.record_id;
    let generation = row.generation;
    const current = this.recipe(recordId);
    if (row.phase === 'active' && (current?.payload !== payload || row.exact_key !== key ||
        (row.session_key !== null && row.session_key !== sessionKey) ||
        (row.pi_file_key !== null && row.pi_file_key !== fileKey))) return refusal('invalidate-required');
    if (row.phase === 'awaiting-capture') {
      const matchesPin = row.pinned_key !== null && confirmationKey(canonical) === row.pinned_key;
      const expected = row.pinned_key === null ? this.recipe(row.source_record_id)?.payload === payload :
        matchesPin;
      // An in-flight legacy Pi launch may have pinned its target before the
      // source alias moved. Only that pin can restore its missing ownership key.
      const restoreKey = row.session_key === null && row.agent === 'pi' && row.source_record_id !== null &&
        row.launched_ms !== null && matchesPin;
      if (key !== row.exact_key || (!restoreKey && sessionKey !== row.session_key) ||
          (row.pi_file_key !== null && row.pi_file_key !== fileKey) || !expected) {
        return refusal('session-mismatch');
      }
    }
    // Changing eligibility also fences a replay already held for this session.
    if (!current || (!row.capture_seen && (clicked || row.source_record_id)) || current.automatic !== Number(automatic)) {
      recordId = randomId();
      generation++;
      this.db.prepare('INSERT INTO recipes VALUES (?, ?, ?, ?, ?, ?)').run(recordId, version, row.id, generation, Number(automatic), payload);
    }
    this.db.prepare(`UPDATE invocations SET phase = 'active', generation = ?, sequence = ?, record_id = ?, exact_key = ?, session_key = ?, pi_file_key = ?, capture_seen = 1,
      revision = revision + 1, updated_ms = ? WHERE id = ?`)
      .run(generation, event.sequence, recordId, key, sessionKey, fileKey, this.now(), row.id);
    return { ok: true, recordId, generation, sequence: event.sequence };
  }

  recipe(id) {
    return id && this.db.prepare('SELECT * FROM recipes WHERE id = ? AND version = ?').get(id, version);
  }

  validatedRecipe(recipe, row, generation = row.generation) {
    if (!recipe || recipe.invocation_id !== row.id || recipe.generation !== generation || row.record_id !== recipe.id) {
      return refusal('stale-record');
    }
    let record;
    try { record = JSON.parse(recipe.payload); } catch { return refusal('invalid-record'); }
    const command = this.validation(record);
    if (!command.ok) return command;
    // A Copilot workspace is allocated before sign-in. An ID without
    // an event log is rejected by --resume and cannot be copied either.
    if (row.agent === 'copilot' && row.selection) {
      const log = JSON.parse(row.selection).eventLog;
      if (log && !fileExists(log)) return refusal('session-not-saved');
    }
    const canonical = canonicalRecipe(record);
    if (canonical === null) return refusal('identity-unavailable');
    const key = exactKey(canonical, pathKey);
    const fileKey = piFileKey(canonical);
    if (record.agent !== row.agent || key !== row.exact_key || ownershipKey(canonical, key) !== row.session_key ||
        (row.agent === 'pi' && (fileKey === null || (row.pi_file_key !== null && row.pi_file_key !== fileKey))) ||
        recipePayload(record) !== recipe.payload) {
      return refusal('invalid-record');
    }
    return { ok: true, command, record, canonical, fileKey };
  }

  duplicate(row) {
    // Older helpers can still write rows. Resolve their file identity from a
    // verified recipe, or conservatively retain their possible reservation.
    const matches = this.db.prepare(`SELECT * FROM invocations WHERE core_id = ? AND id <> ?
      AND (current = 1 OR phase IN ('awaiting-capture', 'unconfirmed', 'ending')) AND (
      session_key = ? OR (? = 'pi' AND agent = 'pi' AND exact_key IS NOT NULL AND (pi_file_key = ? OR pi_file_key IS NULL))
    )`).all(row.core_id, row.id, row.session_key, row.agent, row.pi_file_key);
    return matches.some(match => {
      if (!unresolvedOwner(match) && !(match.current && this.ownerLive(match))) return false;
      if (match.session_key === row.session_key || match.pi_file_key !== null) return true;
      const recipe = this.recipe(match.record_id ?? match.source_record_id);
      const producer = recipe && this.invocation(recipe.invocation_id);
      const verified = producer && this.validatedRecipe(recipe, producer, recipe.generation);
      return !verified?.ok || verified.fileKey === row.pi_file_key;
    });
  }

  startupFull() {
    const rows = this.db.prepare(`SELECT pid, phase, owner_lifetime FROM invocations
      WHERE source_record_id IS NOT NULL AND ((current = 1 AND phase = 'starting') OR
        (launched_ms IS NOT NULL AND capture_seen = 0 AND phase IN ('awaiting-capture', 'unconfirmed', 'ending')
          AND (spawned_ms IS NULL OR spawned_ms > ?)))`).all(this.now() - captureDeadlineMs);
    const occupied = rows.filter(row => row.phase !== 'starting' || this.ownerLive(row));
    return occupied.length >= startupLimit;
  }

  ackSpawn(id) {
    this.write(() => {
      const now = this.now();
      this.db.prepare(`UPDATE invocations SET spawned_ms = ?, revision = revision + 1, updated_ms = ?
        WHERE id = ? AND current = 1 AND launched_ms IS NOT NULL AND spawned_ms IS NULL
          AND phase IN ('awaiting-capture', 'active', 'ending', 'unconfirmed', 'unknown')`).run(now, now, id);
      // Codex may wait until the next user turn to run SessionStart. A
      // pinned UUID from a previous capture is already a valid selection.
      // Retain it across a second loss without fabricating a hook report.
      const row = this.invocation(id);
      if (row?.current && row.agent === 'codex' && row.phase === 'awaiting-capture' && row.native &&
          row.location && row.launcher && row.pinned_key && row.record_id && row.spawned_ms !== null) {
        this.db.prepare('UPDATE recipes SET automatic = 1 WHERE id = ? AND invocation_id = ?').run(row.record_id, id);
        this.transition(id, 'active');
      }
    });
  }

  reserve(owner, recordId, pid) {
    if (!validOwner(owner)) return refusal('invalid-owner');
    if (!opaque.test(recordId)) return refusal('invalid-record');
    return this.write(() => {
      const recipe = this.recipe(recordId);
      if (!recipe) return refusal('stale-record');
      const row = this.invocation(recipe.invocation_id);
      if (!row || !sameOwner(row, owner)) return refusal('wrong-owner');
      if (this.db.prepare('SELECT 1 FROM invocations WHERE source_record_id = ?').get(recordId)) return refusal('already-attempted');
      if (!row.current || !['active', 'lost'].includes(row.phase) || row.record_id !== recordId || !row.native || !recipe.automatic) {
        return refusal('stale-record');
      }
      if (this.ownerLive(row)) return refusal('owner-live');
      const validated = this.validatedRecipe(recipe, row);
      if (validated.ok && validated.fileKey && row.pi_file_key === null) {
        row.pi_file_key = validated.fileKey;
        this.db.prepare('UPDATE invocations SET pi_file_key = ? WHERE id = ?').run(row.pi_file_key, row.id);
      }
      const policy = this.policy(row.core_id);
      let detail = validated.ok ? null : validated.code;
      if (!detail && policy.mode !== 'workspace-only') {
        if (this.duplicate(row)) detail = 'duplicate-session';
        else if (this.recentLaunch(row)) detail = 'crash-cutoff';
      }
      const phase = detail ? 'blocked' : { 'workspace-only': 'workspace-only', ask: 'pending', auto: 'approved' }[policy.mode];
      this.supersede(row.id);
      const id = this.addInvocation(owner, row.agent, pid, true, phase, { source: row, policyRevision: policy.revision, detail });
      // A skipped, blocked or Manual attempt still needs a current recipe
      // for the person's Resume button. Never consume their last usable ID.
      if (validated.ok && row.location) this.copyRecipe(id, recipe, row);
      return detail ? refusal(detail) : { ok: true, id, revision: 0, phase };
    });
  }

  copyRecipe(id, recipe, source) {
    const recordId = randomId();
    this.db.prepare('INSERT INTO recipes VALUES (?, ?, ?, 0, 0, ?)').run(recordId, version, id, recipe.payload);
    this.db.prepare('UPDATE invocations SET record_id = ?, exact_key = ?, session_key = ?, pi_file_key = ? WHERE id = ?')
      .run(recordId, source.exact_key, source.session_key, source.pi_file_key, id);
  }

  recentLaunch(row) {
    return this.db.prepare(`SELECT 1 FROM invocations AS attempt
      JOIN recipes AS recipe ON recipe.id = attempt.source_record_id
      JOIN invocations AS producer ON producer.id = recipe.invocation_id
      WHERE attempt.core_id = ? AND attempt.launched_ms >= ? AND
        (producer.session_key = ? OR producer.pi_file_key = ? OR (attempt.terminal_id = ? AND attempt.enrollment_id = ?)) LIMIT 1`)
      .get(row.core_id, this.now() - recentLaunchMs, row.session_key, row.pi_file_key, row.terminal_id, row.enrollment_id);
  }

  policy(coreId, mode, revision) {
    if (typeof coreId !== 'string' || !ownerPart.test(coreId)) return refusal('invalid-owner');
    const read = () => ({
      ok: true,
      ...(this.db.prepare('SELECT mode, revision FROM policy WHERE core_id = ?').get(coreId) ?? { mode: 'ask', revision: 0 }),
    });
    if (mode === undefined) return read();
    if (!modes.has(mode) || !Number.isSafeInteger(revision) || revision < 0) return refusal('invalid-policy');
    return this.write(() => {
      const policy = read();
      if (revision !== policy.revision) return refusal('stale-policy');
      if (mode !== policy.mode) this.db.prepare(`INSERT INTO policy VALUES (?, ?, ?)
        ON CONFLICT (core_id) DO UPDATE SET mode = excluded.mode, revision = excluded.revision`)
        .run(coreId, mode, revision + 1);
      return read();
    });
  }

  transition(id, phase, detail = null) {
    this.db.prepare(`UPDATE invocations SET phase = ?, detail = ?, revision = revision + 1, updated_ms = ? WHERE id = ?`)
      .run(phase, detail, this.now(), id);
  }

  checkPolicy(row) {
    if (row.policy_revision === this.policy(row.core_id).revision) return true;
    this.finishRow(row.id, 'skipped', 'policy-changed');
    return false;
  }

  decide(id, revision, decision) {
    if (!opaque.test(id) || !Number.isSafeInteger(revision) || revision < 0 || !['resume', 'skip', 'resolve'].includes(decision)) {
      return refusal('invalid-decision');
    }
    return this.write(() => {
      const row = this.invocation(id);
      if (!row || row.revision !== revision) return refusal('stale-decision');
      if (decision === 'resolve') {
        if (!unresolvedOwner(row)) return refusal('stale-decision');
        if (this.ownerLive(row)) return refusal('owner-live');
        this.finishRow(row.id, 'resolved', 'manually-resolved');
        return { ok: true, phase: 'resolved', revision: revision + 1 };
      }
      const queuedSkip = decision === 'skip' && row.phase === 'approved' && row.detail === 'startup-queued';
      if (!row.current || (row.phase !== 'pending' && !queuedSkip)) return refusal('stale-decision');
      if (!this.checkPolicy(row)) return refusal('policy-changed');
      if (!this.ownerLive(row)) {
        this.transition(row.id, 'abandoned', 'owner-gone');
        return refusal('owner-gone');
      }
      const phase = decision === 'resume' ? 'approved' : 'skipped';
      this.transition(row.id, phase, decision === 'skip' ? 'declined' : null);
      return { ok: true, phase, revision: revision + 1 };
    });
  }

  replayRecipe(row) {
    const recipe = this.recipe(row.source_record_id);
    const source = recipe?.automatic && this.invocation(recipe.invocation_id);
    const owner = { coreId: row.core_id, terminalId: row.terminal_id, enrollmentId: row.enrollment_id };
    if (source?.phase !== 'lost' || !sameOwner(source, owner) || source.exact_key !== row.exact_key ||
        source.session_key !== row.session_key || source.pi_file_key !== row.pi_file_key || source.launcher !== row.launcher) {
      return refusal('stale-record');
    }
    const validated = this.validatedRecipe(recipe, source);
    if (!validated.ok) return validated;
    const command = this.validation(validated.canonical);
    return command.ok ? { ...validated, command } : command;
  }

  prepare(id, env) {
    return this.write(() => {
      const row = this.invocation(id);
      if (row?.current && row.phase === 'skipped') return { ok: true, phase: 'skipped' };
      if (!row?.current || !['pending', 'approved'].includes(row.phase)) return refusal('already-attempted');
      if (!this.ownerLive(row)) {
        this.transition(row.id, 'abandoned', 'owner-gone');
        return refusal('owner-gone');
      }
      if (!this.checkPolicy(row)) return refusal('policy-changed');
      if (row.phase === 'pending') return refusal('decision-required');

      const validated = this.replayRecipe(row);
      let detail = null;
      if (!validated.ok) detail = validated.code;
      else if (!profileMatches(validated.record, env, true)) detail = 'profile-changed';
      else if (this.duplicate(row)) detail = 'duplicate-session';
      if (detail) {
        this.transition(id, 'blocked', detail);
        return refusal(detail);
      }
      if (this.startupFull()) {
        if (row.detail !== 'startup-queued') this.transition(id, 'approved', 'startup-queued');
        return refusal('startup-queued');
      }
      const token = newToken();
      this.db.prepare(`UPDATE invocations SET phase = 'starting', detail = NULL, token_hash = ?,
        revision = revision + 1, updated_ms = ? WHERE id = ?`).run(sha256(token), this.now(), id);
      return { ok: true, agent: row.agent, command: validated.command, token, launcher: row.launcher };
    });
  }

  allowSpawn(id, expectedCommand) {
    return this.write(() => {
      const row = this.invocation(id);
      if (!row?.current || row.phase !== 'starting') return refusal('already-attempted');
      if (!this.ownerLive(row)) {
        this.finishRow(id, 'abandoned', 'owner-gone');
        return refusal('owner-gone');
      }
      if (!this.checkPolicy(row)) return refusal('policy-changed');
      const replay = this.replayRecipe(row);
      let detail = null;
      if (!replay.ok) detail = replay.code;
      else if (JSON.stringify(replay.command) !== JSON.stringify(expectedCommand)) detail = 'stale-record';
      else if (this.duplicate(row)) detail = 'duplicate-session';
      else if (row.launcher !== null && !recordedLauncher(row.launcher)) detail = 'capture-unavailable';
      if (detail) {
        this.finishRow(id, 'blocked', detail);
        return refusal(detail);
      }
      this.db.prepare(`UPDATE invocations SET phase = 'awaiting-capture', launched_ms = ?, pinned_key = ?,
        revision = revision + 1, updated_ms = ? WHERE id = ?`).run(this.now(), confirmationKey(replay.canonical), this.now(), id);
      return { ok: true };
    });
  }

  finishRow(id, phase, detail) {
    this.db.prepare('UPDATE invocations SET generation = generation + 1, token_hash = NULL WHERE id = ?').run(id);
    this.transition(id, phase, detail);
  }

  finish(id, phase, detail = null) {
    return this.write(() => {
      const row = this.invocation(id);
      if (!row?.current) return;
      // The core parks a kept PTY by sending SIGHUP, then saves its last
      // signed command. Keep ownership until exit and preserve the recipe.
      if (row.phase === 'active' && row.location &&
          (detail === 'supervisor-signal' || detail === 'child-signal') && (row.selection || this.recipe(row.record_id)?.automatic)) {
        this.transition(id, phase === 'unconfirmed' ? 'active' : 'lost', detail);
        return true;
      }
      if (row.phase === 'unconfirmed') {
        if (phase === 'ended' || phase === 'failed') this.finishRow(id, phase, detail);
        return;
      }
      if (!['unknown', 'active', 'ending', 'pending', 'approved', 'starting', 'awaiting-capture'].includes(row.phase)) return;
      this.finishRow(id, phase, detail);
    });
  }

  nativeRecord(id) {
    const row = this.invocation(id);
    if (!row?.current || !row.native || row.phase !== 'active') return null;
    const recipe = this.recipe(row.record_id);
    if (!recipe?.automatic) return null;
    const valid = this.validatedRecipe(recipe, row);
    return valid.ok ? { recordId: row.record_id, cwd: valid.record.cwd } : null;
  }

  clickMatches(core, record) {
    // UUIDs are case insensitive. A provider's opaque ID need not be.
    // File aliases may have different paths, including Pi hard links.
    const { agent, locator } = record;
    const file = locator.kind === 'file';
    const fold = uuid.test(locator.value);
    const family = agent === 'opencode2' ? 'opencode' : agent;
    const key = clickKey(record);
    const rows = this.db.prepare(`SELECT inv.*, recipe.payload, ticket.session_key AS ticket_key,
      json_extract(CASE WHEN json_valid(recipe.payload) THEN recipe.payload END, '$.locator.value') AS selected_id
      FROM invocations AS inv
      LEFT JOIN click_resumes AS ticket ON ticket.invocation_id = inv.id
      LEFT JOIN recipes AS recipe ON recipe.id = coalesce(inv.record_id, inv.source_record_id)
      WHERE inv.core_id = ? AND (inv.agent = ? OR (? = 'opencode' AND inv.agent = 'opencode2'))
        AND (ticket.session_key = ? OR ? OR CASE WHEN ? THEN lower(selected_id) ELSE selected_id END = ?)`)
      .all(core, family, family, key, Number(file), Number(fold), fold ? locator.value.toLowerCase() : locator.value);
    if (!file) return rows;
    const identity = physicalFileKey(locator.value);
    return rows.filter(row => {
      if (row.ticket_key === key || (agent === 'pi' && identity && row.pi_file_key === identity)) return true;
      try { return row.payload && clickKey(JSON.parse(row.payload)) === key; } catch { return false; }
    });
  }

  clickDuplicate(core, record, ignoreTicket = '', ignoreInvocation = '') {
    const queued = this.db.prepare(`SELECT 1 FROM click_resumes WHERE core_id = ? AND session_key = ?
      AND invocation_id IS NULL AND detail IS NULL AND expires_ms > ? AND ticket_hash <> ? LIMIT 1`)
      .get(core, clickKey(record), this.now(), ignoreTicket);
    return Boolean(queued) || this.clickMatches(core, record).some(row => row.id !== ignoreInvocation &&
      (unresolvedOwner(row) || (row.current && this.ownerLive(row))));
  }

  clickSource(core, recordId, expectedRevision) {
    const recipe = this.recipe(recordId);
    const row = recipe && this.invocation(recipe.invocation_id);
    if (!row?.current || row.core_id !== core || row.revision !== expectedRevision || row.record_id !== recordId) {
      return refusal('stale-record');
    }
    if (this.ownerLive(row)) return refusal('owner-live');
    if (unresolvedOwner(row)) return refusal('duplicate-session');
    if (!mayReopen(row)) return refusal('stale-record');
    const valid = this.validatedRecipe(recipe, row, recipe.generation);
    if (!valid.ok) return valid;
    try { if (!statSync(valid.command.cwd).isDirectory()) return refusal('cwd-unavailable'); }
    catch { return refusal('cwd-unavailable'); }
    return { ...valid, row, recipe };
  }

  claimResume(core, recordId, expectedRevision) {
    if (!ownerPart.test(core ?? '') || !opaque.test(recordId ?? '') || !Number.isSafeInteger(expectedRevision)) {
      return refusal('invalid-arguments');
    }
    return this.write(() => {
      const source = this.clickSource(core, recordId, expectedRevision);
      if (!source.ok) return source;
      if (this.clickDuplicate(core, source.record)) return refusal('duplicate-session');
      // Consume every displayed revision of this exact session. A stale panel
      // cannot immediately relaunch it via another historical row after exit.
      const bump = this.db.prepare('UPDATE invocations SET revision = revision + 1 WHERE id = ?');
      for (const row of this.clickMatches(core, source.record)) if (row.current) bump.run(row.id);
      const ticket = newToken();
      this.db.prepare(`INSERT INTO click_resumes (ticket_hash, core_id, record_id, source_revision, session_key, expires_ms)
        VALUES (?, ?, ?, ?, ?, ?)`).run(sha256(ticket), core, recordId, expectedRevision + 1, clickKey(source.record), this.now() + clickTicketMs);
      return { ok: true, ticket };
    });
  }

  resumeTicket(ticket) {
    return /^[a-f0-9]{64}$/u.test(ticket ?? '') && this.db.prepare('SELECT * FROM click_resumes WHERE ticket_hash = ?').get(sha256(ticket));
  }

  bindResume(ticket, terminalId, pid) {
    return this.write(() => {
      const claim = this.resumeTicket(ticket);
      if (!claim || claim.invocation_id || claim.detail) return refusal('ticket-unavailable');
      if (claim.expires_ms <= this.now()) return refusal('ticket-expired');
      const owner = { coreId: claim.core_id, terminalId, enrollmentId: randomId() };
      const source = this.clickSource(claim.core_id, claim.record_id, claim.source_revision);
      let code = null;
      if (!validOwner(owner) || this.current(owner)) code = 'wrong-terminal';
      else if (!source.ok) code = source.code;
      else if (this.clickDuplicate(claim.core_id, source.record, claim.ticket_hash)) code = 'duplicate-session';
      if (code) {
        this.db.prepare('UPDATE click_resumes SET detail = ? WHERE ticket_hash = ?').run(code, claim.ticket_hash);
        return refusal(code);
      }
      const token = newToken();
      const id = this.addInvocation(owner, source.record.agent, pid, false, 'starting', { token });
      this.copyRecipe(id, source.recipe, source.row);
      this.db.prepare('UPDATE click_resumes SET invocation_id = ? WHERE ticket_hash = ?').run(id, claim.ticket_hash);
      return { ...source, id, owner, token };
    });
  }

  allowResumeSpawn(ticket, prepared, capture, placement = null) {
    return this.write(() => {
      const { id } = prepared;
      const claim = this.resumeTicket(ticket);
      const row = this.invocation(id);
      if (claim?.invocation_id !== id || !row?.current || row.phase !== 'starting' || !this.ownerLive(row)) {
        return refusal('ticket-unavailable');
      }
      const source = this.clickSource(claim.core_id, claim.record_id, claim.source_revision);
      let code = null;
      if (!source.ok) code = source.code;
      else if (source.recipe.payload !== prepared.recipe.payload ||
          confirmationKey(source.canonical) !== confirmationKey(prepared.canonical)) code = 'stale-record';
      else if (this.clickDuplicate(claim.core_id, source.record, claim.ticket_hash, id)) code = 'duplicate-session';
      if (code) {
        this.finishRow(id, 'failed', code);
        return refusal(code);
      }
      if (placement) {
        this.db.prepare('UPDATE invocations SET location = ?, launcher = ?, native = ? WHERE id = ?')
          .run(JSON.stringify(placement.location), placement.launcher, Number(placement.native), id);
      }
      this.db.prepare(`UPDATE invocations SET phase = ?, detail = ?, launched_ms = ?, pinned_key = ?,
        token_hash = CASE WHEN ? THEN token_hash ELSE NULL END, revision = revision + 1, updated_ms = ? WHERE id = ?`)
        .run(capture ? 'awaiting-capture' : 'unconfirmed', capture ? null : 'recapture-unavailable', this.now(),
          confirmationKey(source.canonical), Number(capture), this.now(), id);
      return { ok: true };
    });
  }

  resumeResult(ticket) {
    const claim = this.resumeTicket(ticket);
    if (!claim) return refusal('ticket-unavailable');
    const row = claim.invocation_id && this.invocation(claim.invocation_id);
    if (claim.detail || (!row && claim.expires_ms <= this.now())) {
      return { ok: true, state: 'failed', detail: claim.detail ?? 'ticket-expired' };
    }
    if (!row) return { ok: true, state: 'queued' };
    if (['failed', 'resolved'].includes(row.phase) || (ownerPhases.has(row.phase) && !this.ownerLive(row))) {
      return { ok: true, state: 'failed', detail: row.detail ?? 'owner-gone' };
    }
    return { ok: true, terminalId: row.terminal_id, state: row.spawned_ms !== null || row.phase === 'ended' ? 'opened' : 'starting' };
  }

  status(coreId, terminalId, enrollmentId) {
    if (!ownerPart.test(coreId ?? '') || (terminalId !== undefined && !ownerPart.test(terminalId)) ||
        (enrollmentId !== undefined && !ownerPart.test(enrollmentId))) return refusal('invalid-owner');
    const rows = this.db.prepare(`SELECT * FROM invocations WHERE core_id = ?
      AND (current = 1 OR phase = 'unconfirmed' OR (launched_ms IS NOT NULL AND phase IN ('awaiting-capture', 'ending', 'active', 'unknown')))
      AND (? IS NULL OR terminal_id = ?) AND (? IS NULL OR enrollment_id = ?) ORDER BY terminal_id, updated_ms DESC`)
      .all(coreId, terminalId ?? null, terminalId ?? null, enrollmentId ?? null, enrollmentId ?? null);
    const project = row => {
      const ownerAlive = this.ownerLive(row);
      const awaiting = row.phase === 'awaiting-capture';
      const unresolved = ['pending', 'approved', 'starting', 'awaiting-capture'].includes(row.phase);
      const recordId = row.record_id ?? (row.capture_seen ? null : row.source_record_id);
      const recipe = this.recipe(recordId);
      const producer = recipe && (row.record_id ? row : this.invocation(recipe.invocation_id));
      const owner = { coreId: row.core_id, terminalId: row.terminal_id, enrollmentId: row.enrollment_id };
      const manual = producer && sameOwner(producer, owner) ? this.validatedRecipe(recipe, producer, recipe.generation) : null;
      const manualCommand = manual?.ok ? {
        argv: manual.command.argv,
        cwd: manual.command.cwd,
        env: { ...manual.record.profileEnv },
        unsetEnv: recoveryCapability(manual.record.agent).profileEnvKeys.filter(key => !Object.hasOwn(manual.record.profileEnv, key)),
      } : null;
      const uncertain = unresolvedOwner(row);
      const click = row.current === 1 && row.record_id && producer?.id === row.id && manual?.ok;
      const canResume = Boolean(click && !ownerAlive && !uncertain && mayReopen(row) &&
        !this.clickDuplicate(coreId, manual.record));
      const needsAttention = row.phase === 'unconfirmed' || ((unresolved || row.phase === 'abandoned') && !ownerAlive && !canResume) ||
        (clickMayHaveSpawned(row) && uncertain && !ownerAlive) ||
        (awaiting && this.now() - (row.spawned_ms ?? row.launched_ms) >= captureDeadlineMs);
      const canCopy = row.current === 1 && copyPhases.has(row.phase) && manualCommand !== null &&
        !ownerAlive && !uncertain && !needsAttention && row.detail !== 'duplicate-session' &&
        !this.duplicate({ ...producer, id: row.id, pi_file_key: manual.fileKey });
      return {
        terminalId: row.terminal_id, enrollmentId: row.enrollment_id, agent: row.agent,
        location: row.location && JSON.parse(row.location),
        selectionKind: row.selection && !recordId ? recoveryCapability(row.agent).exactCommand : null,
        phase: clickMayHaveSpawned(row) && uncertain && !ownerAlive ? 'unconfirmed' : row.phase,
        detail: manual?.code === 'session-not-saved' ? manual.code : row.detail, recordId,
        attemptId: row.source_record_id || uncertain ? row.id : null, revision: row.revision, generation: row.generation,
        native: Boolean(row.native), automatic: row.phase === 'active' && Boolean(recipe?.automatic) && Boolean(manual?.ok),
        ownerAlive, canResolve: uncertain && !ownerAlive, canCopy, updatedMs: row.updated_ms,
        manualCommand, canResume, resumeKey: click ? clickKey(manual.record) : null,
        needsAttention,
      };
    };
    return {
      ok: true, resumeVersion: 1, policy: this.policy(coreId),
      invocations: rows.filter(row => row.current).map(project),
      unresolvedAttempts: rows.filter(row => !row.current && unresolvedOwner(row)).map(project),
    };
  }
}

// The installed app resolves the user's shell environment before entering start.
// Unix can reuse that PATH directly. On Windows, Node cannot start script shims.
function windowsProgram(program, cwd, env) {
  const hasPath = /[\\/]/u.test(program);
  const directory = hasPath ? [resolve(cwd, dirname(program))] : (envValue(env, 'PATH') ?? '').split(delimiter).filter(isAbsolute);
  const name = hasPath ? program.split(/[\\/]/u).at(-1) : program;
  const suffixes = /\.(?:exe|com|ps1|cmd|bat)$/iu.test(name) ? [''] : ['.exe', '.com', '.ps1', '.cmd', '.bat'];
  for (const path of directory) {
    for (const suffix of suffixes) {
      const candidate = join(path, name + suffix);
      if (fileExists(candidate)) return candidate;
    }
  }
  return null;
}

const powerShellShim = Buffer.from(`
$ErrorActionPreference = 'Stop'
try {
  $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:KAVEX_RECOVERY_SHIM))
  Remove-Item Env:KAVEX_RECOVERY_SHIM
  $call = ConvertFrom-Json -InputObject $json
  $words = @($call.argv)
  $global:LASTEXITCODE = 0
  & $call.path @words
  exit $LASTEXITCODE
} catch {
  [Console]::Error.WriteLine('Kavex could not run the PowerShell agent shim.')
  exit 1
}
`, 'utf16le').toString('base64');

function cmdArguments(argv, env) {
  // cmd expands percent and delayed-expansion syntax even inside quotes.
  if (!argv.every(word => !/["%!]/u.test(word) && !control.test(word) && !word.endsWith('\\'))) return null;
  const shell = join(envValue(env, 'SYSTEMROOT') || 'C:\\Windows', 'System32', 'cmd.exe');
  const words = argv.map(word => `"${word}"`).join(' ');
  const args = ['/d', '/v:off', '/s', '/c', `"${words}"`];
  // Node sends these arguments verbatim as one UTF-16 command line.
  return [shell, ...args].join(' ').length <= 8191 ? { shell, args } : null;
}

function windowsScriptArgumentsRepresentable(argv, env) {
  const suffix = extname(argv[0]).toLowerCase();
  if (suffix === '.ps1') {
    // The encoded call preserves script arguments, but a shim can forward them
    // to a native executable using Windows PowerShell's legacy quoting.
    return argv.slice(1).every(word => word !== '' && !word.includes('"') && !control.test(word) && !word.endsWith('\\'));
  }
  if (suffix === '.cmd' || suffix === '.bat') {
    return cmdArguments(argv, env) !== null;
  }
  return true;
}

// `ordinary` stands in for the shell's own launch of a declined agent. A
// PowerShell script then gets the shell's words as they are, forwarding them as
// it would from the shell, so only managed launches need exact arguments.
function spawnAgent(argv, cwd, env, overrides = {}, { ordinary = false } = {}) {
  const [program, ...args] = argv;
  const options = { cwd, env, stdio: 'inherit', ...overrides };
  if (!windows) return spawn(program, args, options);
  const target = windowsProgram(program, cwd, env);
  if (!target) throw new Error('Agent program unavailable.');
  const suffix = extname(target).toLowerCase();
  if (suffix === '.cmd' || suffix === '.bat') {
    const command = cmdArguments([target, ...args], env);
    if (!command) throw new Error('Agent arguments cannot be represented safely by CMD.');
    return spawn(command.shell, command.args, { ...options, windowsVerbatimArguments: true });
  }
  if (suffix === '.ps1') {
    if (!ordinary && !windowsScriptArgumentsRepresentable([target, ...args], env)) {
      throw new Error('Agent arguments cannot be represented safely by a PowerShell script shim.');
    }
    const shell = windowsProgram('pwsh.exe', cwd, env) ??
      join(envValue(env, 'SYSTEMROOT') || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const payload = Buffer.from(JSON.stringify({ path: target, argv: args })).toString('base64');
    return spawn(shell, ['-NoLogo', '-NoProfile', '-EncodedCommand', powerShellShim], {
      ...options, env: { ...env, KAVEX_RECOVERY_SHIM: payload },
    });
  }
  return spawn(target, args, options);
}

async function loadCaptureDispatch() {
  const [primary, more] = await Promise.all([
    import('./capture.js').catch(() => null),
    import('./capture-more.js').catch(() => null),
  ]);
  return {
    selectionFor(agent, argv, cwd, env) {
      // A bare launcher can still record placement when its hook isn't
      // available. Do not change a declined launch with custom options.
      if ((hookAgents.has(agent) || agent === 'pi') && argv.length !== 1) return null;
      if ((agent === 'opencode' || agent === 'opencode2') &&
          ['OPENCODE_DB', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_WORKSPACE_ID', 'OPENCODE_TEST_HOME', 'OPENCODE_TUI_CONFIG']
            .some(key => envValue(env, key))) return null;
      return primary?.explicitSelection?.(agent, argv, cwd, env);
    },
    agentFor(program) {
      const name = basename(program);
      const key = windows ? name.replace(/\.(?:exe|ps1|cmd|bat)$/iu, '').toLowerCase() : name;
      return resumeAgentForProgram(key) ?? more?.captureAgentForCommand?.(program) ?? null;
    },
    plannerFor(agent) {
      if (agent === 'pi' || agent === 'claude') return primary?.prepareCaptureLaunch;
      if (hookAgents.has(agent) || agent === 'dsh') return more?.prepareCaptureMore;
    },
  };
}

function unixProgram(program, cwd, env) {
  const paths = program.includes('/') ? [resolve(cwd, program)] :
    (env.PATH ?? '/usr/bin:/bin').split(delimiter).map(directory => resolve(cwd, directory, program));
  for (const path of paths) {
    if (!fileExists(path)) continue;
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Continue the PATH search past a non-executable file.
    }
  }
  return null;
}

function launcherIdentity(path) {
  if (!hostPath(path)) return null;
  const target = canonicalPath(path);
  const fileKey = target && physicalFileKey(target);
  return fileKey ? JSON.stringify({ path, target, fileKey }) : null;
}

function recordedLauncher(identity) {
  try {
    const { path } = JSON.parse(identity);
    return launcherIdentity(path) === identity ? path : null;
  } catch {
    return null;
  }
}

function scriptLauncher(program, cwd, env) {
  if (windows) return /\.(?:ps1|cmd|bat)$/iu.test(windowsProgram(program, cwd, env) ?? '');
  const executable = unixProgram(program, cwd, env);
  if (!executable) return true;
  try {
    const fd = openSync(executable, 'r');
    const signature = Buffer.alloc(2);
    try { readSync(fd, signature, 0, signature.length, 0); } finally { closeSync(fd); }
    return signature.toString('ascii') === '#!';
  } catch {
    return true;
  }
}

function agentOutput(executable, option, cwd, env, limit = 4096) {
  return new Promise(resolveOutput => {
    let child;
    try {
      child = spawnAgent([executable, option], cwd, env, {
        stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      });
    } catch {
      resolveOutput(null);
      return;
    }
    let output = '';
    const complete = value => {
      clearTimeout(deadline);
      child.stdout.destroy();
      resolveOutput(value);
    };
    const stop = () => {
      child.kill('SIGKILL');
      complete(null);
    };
    // A shim can exit before its descendants close stdout. Bound the whole probe.
    const deadline = setTimeout(stop, 4000);
    child.stdout.on('data', chunk => {
      output += chunk;
      if (Buffer.byteLength(output) > limit) stop();
    });
    child.once('error', () => complete(null));
    child.once('close', code => complete(code === 0 ? output.trim() : null));
  });
}

async function agentVersion(agent, executable, cwd, env) {
  let text = await agentOutput(executable, '--version', cwd, env);
  if (!text) return null;
  if (agent === 'codex') text = text.replace(/^codex-cli /u, '');
  if (agent === 'antigravity') text = text.replace(/^agy /u, '');
  if (agent === 'claude') text = text.replace(/ \(Claude Code\)$/u, '');
  return /^v?(\d+\.\d+\.\d+)$/u.exec(text)?.[1] ?? null;
}

// Allocate only for a bare interactive start, after enrollment, never at
// probe time. Older CLIs without the selection feature keep their original
// invocation and the person can still supply an ID in Recovery.
async function selectFreshSession(capture, env) {
  const { command, selection } = capture;
  if (!selection || selection.locator || command.argv.length !== 1 ||
      !['copilot', 'cursor'].includes(selection.agent)) return;
  const [program] = command.argv;
  const childEnv = overlayEnv(env, {}, ['OSC7577_TOKEN', 'KAVEX_RECOVERY_REPORT_TOKEN', 'KAVEX_RECOVERY_CAPTURE_CONTEXT']);
  const help = await agentOutput(program, '--help', command.cwd, childEnv, 128 * 1024);
  if (!help) return;
  let value;
  if (selection.agent === 'copilot' && /--session-id <id>[^-]*UUID\s+for a new session/u.test(help)) {
    const home = selection.profileEnv.COPILOT_HOME ?? join(envValue(env, windows ? 'USERPROFILE' : 'HOME') || homedir(), '.copilot');
    if (!hostPath(home)) return;
    value = randomUUID();
    selection.eventLog = join(home, 'session-state', value, 'events.jsonl');
    command.argv = [program, '--session-id=' + value];
  } else if (selection.agent === 'cursor' && help.includes('create-chat') && help.includes('--resume [chatId]')) {
    value = await agentOutput(program, 'create-chat', command.cwd, childEnv);
    if (!uuid.test(value ?? '')) return;
    command.argv = [program, '--resume', value];
  } else return;
  selection.locator = { kind: 'id', value };
}

async function capturedCommand(dispatch, agent, command, env, phase, database, savedLauncher = null) {
  const unavailable = refusal('capture-unavailable');
  const planner = dispatch.plannerFor(agent);
  if (!agent || typeof planner !== 'function') return unavailable;
  const asset = agent === 'pi' ? 'capture-pi.ts' : agent === 'claude' ? 'capture-claude.mjs' : null;
  if (asset && !fileExists(join(dirname(runtimePath), asset))) return unavailable;
  const { cwd } = command;
  const effectiveEnv = overlayEnv(env, command.env);
  const resolveProgram = windows ? windowsProgram : unixProgram;
  const replaying = phase === 'recover';
  const executable = replaying ? recordedLauncher(savedLauncher) : resolveProgram(command.argv[0], cwd, effectiveEnv);
  if (!executable || dispatch.agentFor(executable) !== agent) return unavailable;
  if (windows && agent === 'claude' && /\.(?:ps1|cmd|bat)$/iu.test(executable)) return unavailable;
  const argv = [executable, ...command.argv.slice(1)];
  const options = { cwd, env: effectiveEnv, nodePath: process.execPath, runtimePath, phase };
  // DeepSeek launchers are currently identified for their refusal reason.
  // Keep them out of the version probe until the planner supports capture.
  if (agent === 'dsh') {
    const plan = planner(agent, argv, options);
    return plan.supported ? unavailable : { ...unavailable, reason: plan.reason };
  }
  if (windows && !windowsScriptArgumentsRepresentable(argv, effectiveEnv)) return unavailable;
  const launcher = launcherIdentity(executable);
  if ((agent === 'pi' && launcher === null) || (replaying && launcher !== savedLauncher)) return unavailable;
  const probeEnv = overlayEnv(effectiveEnv, {}, ['OSC7577_TOKEN', 'KAVEX_RECOVERY_REPORT_TOKEN', 'KAVEX_RECOVERY_CAPTURE_CONTEXT']);
  const version = await agentVersion(agent, executable, cwd, probeEnv);
  if (!version) return unavailable;
  // The same checked interactive resume flags used by the Resume button.
  if (replaying && hookAgents.has(agent)) options.phase = 'start';
  const result = planner(agent, argv, { ...options, version });
  if (!result.supported) return { ...unavailable, reason: result.reason };
  if (windows && !windowsScriptArgumentsRepresentable(result.argv, effectiveEnv)) return unavailable;
  if (launcher !== null && !recordedLauncher(launcher)) return unavailable;
  return { ok: true, launcher, command: { argv: result.argv, cwd, env: { ...command.env, ...result.env, KAVEX_RECOVERY_DB: database } } };
}

function overlayEnv(env, variables, remove = []) {
  const keyName = key => windows ? key.toUpperCase() : key;
  const reserved = new Set([...Object.keys(variables), ...remove].map(keyName));
  const inherited = Object.fromEntries(Object.entries(env).filter(([key]) => !reserved.has(keyName(key))));
  return { ...inherited, ...variables };
}

function manualPath(path) {
  return sharedHostPath(path);
}

function manualPacket(encoded, launcher) {
  if (encoded.length + launcher.length > maxManualPacketLength || !/^[a-z0-9_.~!'()*%\-]+$/iu.test(encoded)) return null;
  let packet;
  try { packet = JSON.parse(decodeURIComponent(encoded)); } catch { return null; }
  const keys = ['agent', 'argv', 'cwd', 'env', 'unsetEnv'];
  if (!packet || Object.getPrototypeOf(packet) !== Object.prototype || Object.keys(packet).length !== keys.length ||
      !keys.every(key => Object.hasOwn(packet, key))) return null;
  const { agent, argv, cwd, env, unsetEnv } = packet;
  if (typeof agent !== 'string' || !Array.isArray(argv) || argv.length < 2 || argv.length > 64 ||
      !argv.every(word => typeof word === 'string' && word.isWellFormed() && !control.test(word)) ||
      !manualPath(cwd) || !env || Object.getPrototypeOf(env) !== Object.prototype ||
      !Object.values(env).every(manualPath) || !Array.isArray(unsetEnv)) return null;
  try { if (!statSync(cwd).isDirectory()) return null; } catch { return null; }
  const { exactCommand, profileEnvKeys } = recoveryCapability(agent);
  if (!exactCommand) return null;
  const profileKeys = new Set([...Object.keys(env), ...unsetEnv]);
  if (Object.keys(env).length + unsetEnv.length !== profileEnvKeys.length ||
      !profileEnvKeys.every(key => profileKeys.has(key))) return null;
  const value = argv.at(-1).replace(/^--resume=/u, '');
  const kind = exactCommand === 'id-or-file' ? (manualPath(value) ? 'file' : 'id') : exactCommand;
  const locator = { kind, value };
  if (locator.kind === 'file' && (!manualPath(locator.value) || !fileExists(locator.value))) return null;

  // Decode only the explicit replay options. The registry still validates the
  // values and must reproduce the complete argv before the helper can launch it.
  const option = flag => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;
  let launchContext = {};
  switch (agent) {
    case 'pi': {
      const agentDir = option('--agent-dir');
      const sessionDir = option('--session-dir');
      if ([agentDir, sessionDir].some(path => path !== undefined && !manualPath(path))) return null;
      launchContext = { agentDir, sessionDir };
      break;
    }
    case 'claude': launchContext = { effort: option('--effort') }; break;
    case 'codex': launchContext = { mode: 'no-daemon', profile: option('--profile') }; break;
    case 'opencode':
    case 'opencode2': launchContext = { mode: argv.includes('--standalone') ? 'standalone' : 'legacy' }; break;
    case 'hermes': launchContext = { profile: option('--profile'), mode: argv.includes('--tui') ? 'tui' : argv.includes('--cli') ? 'cli' : undefined }; break;
    case 'omp': launchContext = { profile: option('--profile') }; break;
    case 'mastracode': launchContext = argv.includes('--thread') ? { mode: 'legacy-thread' } : {}; break;
    case 'dsh': launchContext = { launcher: argv[0], profile: option('--profile') }; break;
  }
  const context = Object.fromEntries(Object.entries(launchContext).filter(([, value]) => value !== undefined));
  const command = buildResumeCommand({ agent, locator, cwd, profileEnv: env, launchContext: context });
  if (!command.ok || command.argv.length !== argv.length || !command.argv.every((word, index) => word === argv[index])) return null;
  return packet;
}

async function manualLaunch(encoded, launcher, env) {
  if (!windows) return refusal('unsupported-platform');
  const packet = manualPacket(encoded, launcher);
  if (!packet) return refusal('invalid-manual-payload');
  const dispatch = await loadCaptureDispatch();
  const suffix = extname(launcher);
  if (!manualPath(launcher) || !/^\.(?:exe|com|ps1|cmd|bat)$/iu.test(suffix) ||
      basename(launcher, suffix).toLowerCase() !== packet.argv[0] || dispatch.agentFor(launcher) !== packet.agent ||
      !fileExists(launcher)) return refusal('invalid-manual-launcher');
  const argv = [launcher, ...packet.argv.slice(1)];
  const childEnv = overlayEnv(env, packet.env, packet.unsetEnv);
  if (!windowsScriptArgumentsRepresentable(argv, childEnv)) return refusal('manual-arguments-unrepresentable');
  return supervise(null, null, null, { argv, cwd: packet.cwd }, { env: childEnv });
}

function inheritedChildEnv(env, commandEnv, token) {
  return overlayEnv(env, {
    ...commandEnv,
    KAVEX_RECOVERY_REPORT_TOKEN: token,
    KAVEX_RECOVERY_NODE: process.execPath,
    KAVEX_RECOVERY_RUNTIME: runtimePath,
  }, ['OSC7577_TOKEN', 'KAVEX_RECOVERY_SHIM']);
}

function nativeToken(stdout, env) {
  return stdout.isTTY ? envValue(env, 'OSC7577_TOKEN') : undefined;
}

export function oscFrame(token, { recordId, cwd, database, pid = process.pid, now = Date.now() } = {}) {
  if (!token || !Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(now) || now < 1000) return null;
  const encode = value => Buffer.from(value, 'utf8').toString('base64');
  let action = 'clear=1';
  if (recordId !== undefined) {
    const argv = [process.execPath, runtimePath, 'recover', recordId];
    if (database !== undefined) {
      if (!hostPath(database)) return null;
      argv.push(database);
    }
    if (!opaque.test(recordId) || ![process.execPath, runtimePath, cwd].every(hostPath)) return null;
    action = `argv=${argv.map(encode).join(',')}:cwd=${encode(cwd)}`;
  }
  const body = `pid=${pid}:time=${Math.floor(now / 1000)}:${action}`;
  const frame = `\x1b]7577;${body}:mac=${sha256(`${body}:${token}`)}\x07`;
  return Buffer.byteLength(frame) <= 8192 ? frame : null;
}

function notice(message) {
  process.stderr.write(`Kavex session recovery: ${message}\n`);
}

export async function supervise(store, id, token, command, { env = process.env, stdout = process.stdout, ordinary = false } = {}) {
  const native = store && token && nativeToken(stdout, env);
  let reported = null;
  let stopping = false;
  let parked = false;
  let child;
  let timer;
  const emit = frame => {
    if (!frame) return false;
    try { return writeSync(stdout.fd, frame) === Buffer.byteLength(frame); } catch { return false; }
  };
  const clear = () => {
    if (!parked && reported && emit(oscFrame(native))) reported = null;
  };
  const poll = () => {
    try {
      const record = store.nativeRecord(id);
      if (record?.recordId === reported) return;
      if (record && emit(oscFrame(native, { ...record, database: store.path }))) reported = record.recordId;
      else clear();
    } catch {
      // If durable state cannot be read, do not leave an advertised recipe armed.
      clear();
    }
  };
  const stop = signal => {
    if (stopping) return;
    stopping = true;
    try { parked = store?.finish(id, 'unconfirmed', 'supervisor-signal'); } catch { notice('the shutdown could not be recorded.'); }
    clear();
    if (child) child.kill(signal);
  };
  // Terminal Ctrl+C reaches the foreground process group. Keep supervising the
  // agent so an interrupted turn cannot be mistaken for the owner's disappearance.
  const interrupt = () => {};
  const terminate = () => stop('SIGTERM');
  const hangup = () => stop('SIGHUP');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  process.on('SIGHUP', hangup);
  let exitCode = 1;
  let phase = 'failed';
  let detail = 'spawn-failed';
  try {
    const childEnv = store && token ? inheritedChildEnv(env, command.env, token) : env;
    const shim = store && scriptLauncher(command.argv[0], command.cwd, childEnv);
    child = spawnAgent(command.argv, command.cwd, childEnv, {}, { ordinary });
    if (native) timer = setInterval(poll, pollMs);
    const result = await new Promise(resolveExit => {
      if (store) child.once('spawn', () => {
        // Failure to record this event leaves the slot reserved conservatively.
        try { store.ackSpawn(id); } catch { notice('the startup acknowledgement could not be recorded.'); }
      });
      // An error after launch can mean a failed signal. Only wait status proves exit.
      child.on('error', () => { if (child.pid === undefined) resolveExit(null); });
      child.once('exit', (code, signal) => resolveExit({ code, signal }));
    });
    if (result && (result.signal || stopping)) {
      exitCode = result.code || 1;
      phase = shim ? 'unconfirmed' : 'failed';
      detail = 'child-signal';
    } else if (result) {
      exitCode = result.code;
      phase = exitCode === 0 ? 'ended' : 'failed';
      detail = exitCode === 0 ? null : 'child-exit';
    }
  } catch {
    // Spawn errors include local paths and argv on some platforms.
  } finally {
    clearInterval(timer);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          parked = store?.finish(id, phase, detail);
          break;
        } catch (error) {
          if (error.errcode !== 5 || attempt === 2) throw error;
          await delay(pollMs);
        }
      }
    } finally {
      clear();
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      process.off('SIGHUP', hangup);
    }
  }
  if (phase === 'failed') notice(detail === 'spawn-failed' ? 'the agent could not be started.' : `the agent exited with code ${exitCode}.`);
  return exitCode;
}

async function recover(store, owner, recordId, env, database) {
  if (!nativeToken(process.stdout, env)) return refusal('native-unavailable');
  const attempt = store.reserve(owner, recordId, process.pid);
  if (!attempt.ok || attempt.phase === 'workspace-only') return attempt;
  const dispatch = await loadCaptureDispatch();
  let cancelled = false;
  const cancel = () => { cancelled = true; };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, cancel);
  let prepared;
  let capture;
  let queued = false;
  try {
    if (attempt.phase === 'pending') notice('waiting for a Resume or Skip decision in Kavex.');
    // The overlay is the sole approval source. Never attach a terminal stdin reader.
    for (;;) {
      if (cancelled) {
        store.finish(attempt.id, 'skipped', 'interrupted');
        return { ok: true, phase: 'skipped' };
      }
      prepared = store.prepare(attempt.id, env);
      if (prepared.code === 'startup-queued' && !queued) {
        notice('waiting for a recovery startup slot.');
        queued = true;
      }
      if (prepared.code !== 'decision-required' && prepared.code !== 'startup-queued') break;
      await delay(pollMs);
    }
    if (!prepared.ok || prepared.phase === 'skipped') return prepared;
    capture = await capturedCommand(dispatch, prepared.agent, prepared.command, env, 'recover', database, prepared.launcher);
    if (cancelled) {
      store.finish(attempt.id, 'skipped', 'interrupted');
      return { ok: true, phase: 'skipped' };
    }
    if (!capture.ok) {
      store.finish(attempt.id, 'blocked', 'capture-unavailable');
      return refusal('capture-unavailable');
    }
    const allowed = store.allowSpawn(attempt.id, prepared.command);
    if (!allowed.ok) return allowed;
  } finally {
    for (const signal of signals) process.off(signal, cancel);
  }
  return supervise(store, attempt.id, prepared.token, capture.command, { env });
}

// Keep the agent's own native restart channel intact on launches that
// only record placement and a manually selected session.
async function planLaunch(dispatch, agent, original, env, database) {
  const capture = await capturedCommand(dispatch, agent, original, env, 'start', database);
  if (capture.ok || !agent || dispatch.agentFor(original.argv[0]) !== agent) return capture;
  const { cwd, argv } = original;
  const selection = dispatch.selectionFor(agent, argv, cwd, env);
  if (!selection) return capture;
  const program = (windows ? windowsProgram : unixProgram)(argv[0], cwd, env);
  if (!program || (windows && !windowsScriptArgumentsRepresentable([program, ...argv.slice(1)], env))) return capture;
  return { ok: true, selection, launcher: launcherIdentity(program), reason: capture.reason, command: { ...original, argv: [program, ...argv.slice(1)] } };
}

async function start(owner, agent, argv, env, database) {
  const original = { argv, cwd: process.cwd(), env: {} };
  const ordinary = () => supervise(null, null, null, original, { env, ordinary: true });
  if (!validOwner(owner) || !hostPath(database)) return ordinary();
  const dispatch = await loadCaptureDispatch();
  const capture = await planLaunch(dispatch, agent, original, env, database);
  if (!capture.ok) return ordinary();
  let store;
  try { store = openStore(database); } catch { return ordinary(); }
  let entry = null;
  try {
    const location = terminalLocation(env, owner);
    await selectFreshSession(capture, env);
    entry = store.start(owner, agent, process.pid, !capture.selection && Boolean(nativeToken(process.stdout, env)),
      capture.launcher, location, capture.selection);
  } catch {
    // A busy or unreadable database must not cost the person their agent.
  }
  if (!entry?.ok) {
    // The shell has already handed this launch over: a refusal keeps the
    // original launch, without recovery.
    try { store.close(); } catch {}
    return ordinary();
  }
  try {
    return await supervise(store, entry.id, capture.selection ? null : entry.token, capture.command, { env });
  } finally {
    store.close();
  }
}

async function clickResume(store, database, ticket, env) {
  const prepared = store.bindResume(ticket, envValue(env, 'HC_TERMINAL_ID'), process.pid);
  if (!prepared.ok) return prepared;
  const { record, owner, command } = prepared;
  const effectiveEnv = overlayEnv(env, {
    ...record.profileEnv, KAVEX_RECOVERY_CORE_ID: owner.coreId, HC_TERMINAL_ID: owner.terminalId,
    KAVEX_RECOVERY_ENROLLMENT_ID: owner.enrollmentId, KAVEX_RECOVERY_DB: database,
  }, [...recoveryCapability(record.agent).profileEnvKeys,
    'OSC7577_TOKEN', 'KAVEX_RECOVERY_REPORT_TOKEN', 'KAVEX_RECOVERY_CAPTURE_CONTEXT',
    'KAVEX_RECOVERY_NODE', 'KAVEX_RECOVERY_RUNTIME', 'KAVEX_RECOVERY_SHIM']);
  const reject = code => {
    store.finish(prepared.id, 'failed', code);
    return refusal(code);
  };
  const dispatch = await loadCaptureDispatch();
  const executable = recordedLauncher(prepared.row.launcher) ??
    (windows ? windowsProgram : unixProgram)(command.argv[0], command.cwd, effectiveEnv);
  if (!executable || dispatch.agentFor(executable) !== record.agent) return reject('program-unavailable');
  const argv = [executable, ...command.argv.slice(1)];
  if (windows && !windowsScriptArgumentsRepresentable(argv, effectiveEnv)) return reject('manual-arguments-unrepresentable');
  const exact = { ...command, argv };
  // Capture is optional here. The explicit request already names the exact
  // saved session, so a slow or unsupported hook never sends extra input.
  const capture = await capturedCommand(dispatch, record.agent, exact, effectiveEnv, 'start', database);
  const location = terminalLocation(env, owner, true);
  const native = Boolean(location && capture.ok && capture.launcher && nativeToken(process.stdout, env));
  if (native || (!capture.ok && !hookAgents.has(record.agent) && record.agent !== 'pi' && nativeToken(process.stdout, env))) {
    effectiveEnv.OSC7577_TOKEN = nativeToken(process.stdout, env);
  }
  const allowed = store.allowResumeSpawn(ticket, prepared, capture.ok, location && {
    location, native, launcher: capture.launcher ?? null,
  });
  if (!allowed.ok) return allowed;
  return supervise(store, prepared.id, capture.ok ? prepared.token : null, capture.ok ? capture.command : exact, { env: effectiveEnv });
}

async function readEvent() {
  if (process.stdin.isTTY) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxReportBytes) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { return null; }
}

function revision(word) {
  return /^(?:0|[1-9]\d*)$/u.test(word ?? '') ? Number(word) : NaN;
}

async function main([action, ...args], env) {
  if (action === 'manual') {
    return args.length === 2 ? manualLaunch(args[0], args[1], env) : refusal('invalid-manual-payload');
  }
  if (action === 'resume-start') {
    const [database, ticket] = args;
    if (args.length !== 2 || !hostPath(database)) return refusal('invalid-arguments');
    const store = openStore(database);
    try { return await clickResume(store, database, ticket, env); } finally { store.close(); }
  }
  if (action === 'recover' && args.length === 2) {
    const [recordId, database] = args;
    if (!opaque.test(recordId) || !hostPath(database) || !nativeToken(process.stdout, env)) return refusal('invalid-arguments');
    const terminal = keptTerminal(env);
    const owner = { terminalId: terminal?.address, enrollmentId: terminal?.labels?.['kavex.recovery-enrollment'],
      coreId: hc(env, 'server', 'status')?.core?.id };
    if (!validOwner(owner) || !databaseReady(database, owner.coreId)) return refusal('wrong-owner');
    const restored = { ...env, KAVEX_RECOVERY_DB: database, KAVEX_RECOVERY_CORE_ID: owner.coreId,
      KAVEX_RECOVERY_ENROLLMENT_ID: owner.enrollmentId };
    const store = openStore(database);
    try { return await recover(store, owner, recordId, restored, database); } finally { store.close(); }
  }
  const owner = ownerFromEnv(env);
  const [first, second, third, ...rest] = args;
  const database = defaultDbPath(env);
  if (action === 'probe') {
    const generic = first === '--';
    const argv = generic ? args.slice(1) : second === '--' ? args.slice(2) : [];
    if (!argv[0]) return refusal('invalid-arguments');
    if (!ownerPart.test(owner.coreId ?? '')) return refusal('invalid-owner');
    if (!databaseReady(database, owner.coreId)) return refusal('database-unavailable');
    const dispatch = await loadCaptureDispatch();
    const agent = generic ? dispatch.agentFor(argv[0]) : first;
    const capture = await planLaunch(dispatch, agent, { argv, cwd: process.cwd(), env: {} }, env, database);
    if (!capture.ok || (generic && capture.selection && capture.reason)) {
      const failure = capture.ok ? { ok: true, agent, manual: true } : refusal(capture.code);
      const { reason } = capture;
      if (generic && typeof reason === 'string' && reason.length <= maxProbeReasonLength &&
          reason.isWellFormed() && reason.trim() && !control.test(reason) && !/[\u2028\u2029]/u.test(reason)) {
        return { ...failure, reason };
      }
      return failure;
    }
    return generic ? { ok: true, agent } : { ok: true };
  }
  if (action === 'start') {
    return second === '--' && third ? start(owner, first, [third, ...rest], env, database) : refusal('invalid-arguments');
  }
  const store = openStore(database);
  try {
    switch (action) {
      case 'report':
        if (args.length) return refusal('invalid-arguments');
        return store.report(owner, env.KAVEX_RECOVERY_REPORT_TOKEN, await readEvent(), env);
      case 'recover':
        if (args.length !== 1) return refusal('invalid-arguments');
        return await recover(store, owner, first, env, database);
      case 'status':
        return args.length >= 1 && args.length <= 3 ? store.status(first, second, third) : refusal('invalid-arguments');
      case 'select':
        return args.length === 4 ? store.select(first, second, revision(third), rest[0]) : refusal('invalid-arguments');
      case 'resume-claim':
        return args.length === 3 ? store.claimResume(first, second, revision(third)) : refusal('invalid-arguments');
      case 'resume-result':
        return args.length === 1 ? store.resumeResult(first) : refusal('invalid-arguments');
      case 'policy':
        return args.length === 1 || args.length === 3 ? store.policy(first, second, revision(third)) : refusal('invalid-arguments');
      case 'decide':
        return args.length === 3 ? store.decide(first, revision(second), third) : refusal('invalid-arguments');
      default:
        return refusal('invalid-command');
    }
  } finally {
    store.close();
  }
}

if (isEntryPoint(import.meta.url)) {
  const [action] = process.argv.slice(2);
  let result;
  try { result = await main(process.argv.slice(2), process.env); } catch { result = refusal('runtime-error'); }
  if (typeof result === 'number') {
    process.exitCode = result;
  } else if ((action === 'recover' || action === 'resume-start') && process.stdout.isTTY) {
    const reasons = {
      'already-attempted': 'a recovery attempt already exists for this loss.',
      'duplicate-session': 'the exact session is already open or has an unresolved recovery attempt.',
      'crash-cutoff': 'a recent recovery was interrupted. Use manual resume from Kavex.',
      'profile-changed': 'the agent profile changed. Use manual resume from Kavex.',
      'policy-changed': 'the recovery policy changed while waiting.',
      'capture-unavailable': 'the agent capture integration is unavailable. Use manual resume from Kavex.',
      'program-unavailable': 'Kavex could not find the saved agent on this computer.',
      'cwd-unavailable': 'the saved working folder is unavailable.',
      'ticket-expired': 'the saved resume request expired. Open Recovery to try again.',
      'manual-arguments-unrepresentable': 'the agent launcher cannot carry the saved arguments safely.',
    };
    if (!result.ok) notice(reasons[result.code] ?? `the resume request was declined (${result.code}).`);
  } else {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  }
}
