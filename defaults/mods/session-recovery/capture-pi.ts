import { statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { captureProfile, managedCaptureContext, managedReporter } from './capture.js';
import { hostPath } from './shared.js';

type PiContext = {
  cwd: string;
  mode: 'tui' | 'rpc' | 'json' | 'print';
  sessionManager: {
    getSessionFile(): string | undefined;
    getSessionDir(): string;
    getHeader(): { cwd?: string } | null;
  };
  ui: {
    notify(text: string, level: 'warning'): void;
    select(title: string, options: string[], settings: { timeout: number; signal: AbortSignal }): Promise<string | undefined>;
  };
  shutdown(): void;
};
type PiEvents = {
  session_start: { type: 'session_start'; reason: 'startup' | 'new' | 'resume' | 'fork' | 'reload'; previousSessionFile?: string };
  turn_end: { type: 'turn_end' };
  session_before_switch: { type: 'session_before_switch'; reason: 'new' | 'resume'; targetSessionFile?: string };
  session_before_fork: { type: 'session_before_fork'; entryId: string; position: 'before' | 'at' };
  session_shutdown: { type: 'session_shutdown'; reason: 'quit' | 'new' | 'resume' | 'fork' | 'reload'; targetSessionFile?: string };
};
type PiEventName = keyof PiEvents;
type PiApi = {
  on<K extends PiEventName>(name: K, handler: (event: PiEvents[K], ctx: PiContext) => void | Promise<void | { cancel: true }>): void;
};
type CaptureData = {
  locator: { kind: 'file'; value: string };
  cwd: string;
  profileEnv: Record<string, string>;
  launchContext: Record<string, string>;
  automatic: boolean;
};
type Event = ({ event: 'exact' } & CaptureData) | { event: 'invalidate' };
type ReportReply = { ok: true; generation: number } |
  { ok: false; code: string; generation?: number; sequence?: number; hasRecord?: boolean };
type Report = (event: Event & { generation: number; sequence: number }) => Promise<ReportReply>;

const processCapture = Symbol.for('kavex.session-recovery.pi.capture');

function warn(ctx: PiContext, message: string) {
  try {
    ctx.ui.notify(message, 'warning');
  } catch {
    // Pi ignores thrown handler errors. The fence must survive a closed UI.
  }
}

function savedSessionFile(file: string | undefined): file is string {
  if (!file || !hostPath(file)) return false;
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/** One report stream survives Pi tearing down and reloading individual extension instances. */
export function createPiCapture({ report, profileEnv, launchContext }: {
  report: Report;
  profileEnv: CaptureData['profileEnv'];
  launchContext: CaptureData['launchContext'];
}) {
  let generation = 0;
  let sequence = 0;
  let previous = Promise.resolve();
  let current: object | undefined;
  let exiting = false;
  let overlappingRebind = false;
  let recordState: 'none' | 'possible' | 'confirmed' = 'none';
  const waitForExit = new Promise<void>(() => {});

  function enqueue<T>(task: () => Promise<T>) {
    const pending = previous.then(task);
    previous = pending.then(() => {}, () => {});
    return pending;
  }

  async function publish(event: Event): Promise<ReportReply> {
    try {
      const result = await report({ ...event, generation, sequence: ++sequence });
      if (result.ok) generation = result.generation;
      return result;
    } catch {
      return { ok: false, code: 'report-unavailable' } as const;
    }
  }

  function observeStaleReply(result: ReportReply) {
    if (result.ok || result.code !== 'stale-report') return undefined;
    const { generation: observedGeneration, sequence: observedSequence, hasRecord } = result;
    if (typeof observedGeneration !== 'number' || !Number.isSafeInteger(observedGeneration) || observedGeneration < generation ||
        typeof observedSequence !== 'number' || !Number.isSafeInteger(observedSequence) || observedSequence < 0 ||
        typeof hasRecord !== 'boolean') return undefined;
    generation = observedGeneration;
    sequence = Math.max(sequence, observedSequence);
    return hasRecord;
  }

  async function publishExact(data: CaptureData) {
    const event = { event: 'exact', ...data } as const;
    let result = await publish(event);
    const hasRecord = observeStaleReply(result);
    if (hasRecord !== undefined) {
      recordState = hasRecord ? 'possible' : 'none';
      // The store verifies that an existing record matches the same exact recipe.
      result = await publish(event);
    }
    if (result.ok) recordState = 'confirmed';
    else if (result.code === 'report-unavailable' || result.code === 'stale-report') recordState = 'possible';
  }

  async function invalidate() {
    if (recordState === 'none') return true;
    const result = await publish({ event: 'invalidate' });
    if (!result.ok) {
      // Only the token-checked reporter can confirm whether an earlier write
      // committed. A stale response without that state cannot release a fence.
      const hasRecord = observeStaleReply(result);
      if (hasRecord === undefined || (hasRecord && !(await publish({ event: 'invalidate' })).ok)) return false;
    }
    recordState = 'none';
    return true;
  }

  return (pi: PiApi) => {
    const binding = {};
    let started = false;
    let paused = false;
    let fencing = false;
    let rebinding: Promise<void> | undefined;
    let retryDialog: AbortController | undefined;

    const capture = (ctx: PiContext) => enqueue(async () => {
      if (exiting || overlappingRebind || current !== binding || paused || recordState === 'confirmed') return;
      const { cwd, sessionManager } = ctx;
      const file = sessionManager.getSessionFile();
      const sessionDir = sessionManager.getSessionDir();
      if (!hostPath(cwd) || !hostPath(sessionDir) || !savedSessionFile(file)) return;
      // `--session` uses the saved header even after Pi temporarily opens the
      // session in a fallback project. Keep those files available for manual resume.
      const automatic = sessionManager.getHeader()?.cwd === cwd;
      await publishExact({ locator: { kind: 'file', value: file }, cwd, profileEnv,
        launchContext: { ...launchContext, sessionDir }, automatic });
    });

    pi.on('session_start', (_event, ctx) => {
      if (started || current || exiting || overlappingRebind || ctx.mode !== 'tui') return;
      started = true;
      current = binding;
      return capture(ctx);
    });
    pi.on('turn_end', (_event, ctx) => capture(ctx));

    const beforeReplacement = async (_event: unknown, ctx: PiContext) => {
      if (current !== binding) return;
      if (fencing || rebinding || exiting) return { cancel: true } as const;
      // An outgoing aborted turn can still emit turn_end before teardown. Once
      // fenced, only a fresh session_start can publish again, even if another
      // extension subsequently cancels the switch.
      paused = true;
      fencing = true;
      try {
        const cleared = await enqueue(invalidate);
        if (exiting || rebinding) return { cancel: true } as const;
        if (cleared) return;
        warn(ctx, 'Kavex could not clear recovery for this session. Retry the switch.');
        return { cancel: true } as const;
      } finally {
        fencing = false;
      }
    };
    pi.on('session_before_switch', beforeReplacement);
    pi.on('session_before_fork', beforeReplacement);

    async function clearBeforeRebinding(ctx: PiContext) {
      // Pi awaits this handler before replacing the old extension runner. Its
      // shutdown event ignores return values, so keep awaiting during outages.
      while (!exiting) {
        const cleared = await enqueue(() => exiting ? Promise.resolve(false) : invalidate());
        if (exiting) break;
        if (cleared) {
          current = undefined;
          return;
        }
        retryDialog = new AbortController();
        try {
          const choice = await ctx.ui.select('Kavex is waiting to clear session recovery before continuing.',
            ['Retry now', 'Quit Pi'], { timeout: 5_000, signal: retryDialog.signal });
          if (!exiting && choice === 'Quit Pi') {
            ctx.shutdown();
            return waitForExit;
          }
        } catch {
          warn(ctx, 'Kavex is waiting to clear session recovery before continuing.');
          await delay(1_000, undefined, { ref: false });
        } finally {
          retryDialog = undefined;
        }
      }
      return waitForExit;
    }

    pi.on('session_shutdown', (event, ctx) => {
      // Pi can dispose while a separate reload handler awaits the fence. Let
      // its quit dispatch finish immediately and never release that reload.
      if (event.reason === 'quit') {
        exiting = true;
        retryDialog?.abort();
        return;
      }
      if (exiting) return waitForExit;
      if (rebinding) {
        // Concurrent host rebinds can install their runners in either order.
        overlappingRebind = true;
        return rebinding.then(() => clearBeforeRebinding(ctx));
      }
      if (current !== binding) return;
      paused = true;
      rebinding = clearBeforeRebinding(ctx);
      return rebinding;
    });
  };
}

export function registerPiCapture(pi: PiApi, env = process.env) {
  const context = managedCaptureContext('pi', env);
  const profileEnv = captureProfile('pi', env);
  const report = managedReporter('pi', env);
  if (!context || !profileEnv || !report) return;
  let capture: ReturnType<typeof createPiCapture> | undefined = Reflect.get(process, processCapture);
  if (!capture) {
    capture = createPiCapture({ report, profileEnv, launchContext: context.launchContext });
    Reflect.set(process, processCapture, capture);
  }
  capture(pi);
}

export default function sessionRecovery(pi: PiApi) {
  registerPiCapture(pi);
}
