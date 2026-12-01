import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function markerPath(database, id) {
  return join(`${database}.owners`, `${id}.sqlite`);
}

export function holdOwnerLifetime(database) {
  const id = randomBytes(16).toString('hex');
  const path = markerPath(database, id);
  let lease;
  let created = false;
  try {
    mkdirSync(`${database}.owners`, { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'wx', 0o600));
    created = true;
    lease = new DatabaseSync(path);
    lease.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; CREATE TABLE owner (id TEXT PRIMARY KEY)');
    lease.prepare('INSERT INTO owner VALUES (?)').run(id);
    // Use rollback-journal locking: readers cannot see the marker until this
    // supervisor closes the connection or the OS releases its process locks.
    lease.exec('BEGIN EXCLUSIVE');
    return { id, close(retain) {
      lease.close();
      if (!retain) try { unlinkSync(path); } catch { /* A closed marker is harmless. */ }
    } };
  } catch {
    lease?.close();
    if (created) try { unlinkSync(path); } catch { /* No invocation references this marker. */ }
    return null;
  }
}

export function ownerLifetimeEnded(database, id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/u.test(id)) return false;
  let lease;
  try {
    lease = new DatabaseSync(markerPath(database, id), { readOnly: true });
    // Reports and status never wait for a held lock. A missing, unreadable or
    // replaced marker cannot establish that a PID belongs to a new process.
    lease.exec('PRAGMA busy_timeout = 0; PRAGMA trusted_schema = OFF');
    return lease.prepare('SELECT id FROM owner').get()?.id === id;
  } catch {
    return false;
  } finally {
    lease?.close();
  }
}
