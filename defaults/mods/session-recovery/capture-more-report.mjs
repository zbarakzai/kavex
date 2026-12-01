import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { buildResumeCommand, recoveryCapability } from './adapters.js';
import { captureContextKey, comparablePath, openCodeId, physicalPath } from './capture-more.js';
import { envValue, hostPath, uuid } from './shared.js';
import { isEntryPoint } from './entry.mjs';

const tokenKey = 'KAVEX_RECOVERY_REPORT_TOKEN';
const ownerKeys = ['KAVEX_RECOVERY_CORE_ID', 'HC_TERMINAL_ID', 'KAVEX_RECOVERY_ENROLLMENT_ID'];
const pathKeys = ['KAVEX_RECOVERY_NODE', 'KAVEX_RECOVERY_RUNTIME', 'KAVEX_RECOVERY_DB'];
const object = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const codexRollout = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([^_]+)(?:_([^_]+))?\.jsonl$/iu;

export function contextFrom(agent, env) {
  const text = envValue(env, captureContextKey);
  if (!text || text.length > 16_384) return null;
  try {
    const context = JSON.parse(text);
    if (context?.agent !== agent || !hostPath(context.cwd) ||
        !object(context.profileEnv) || !object(context.launchContext)) return null;
    return context;
  } catch {
    return null;
  }
}

function codexId(payload, context) {
  if (payload.hook_event_name !== 'SessionStart' || payload.source !== context.source ||
      !['startup', 'resume'].includes(payload.source) || Object.hasOwn(payload, 'agent_id') ||
      Object.hasOwn(payload, 'agent_type') || !hostPath(payload.transcript_path) ||
      !hostPath(context.codexHome) || typeof payload.session_id !== 'string' || !uuid.test(payload.session_id)) return null;
  const id = payload.session_id.toLowerCase();
  let transcript;
  try {
    const profile = realpathSync.native(context.codexHome);
    const file = realpathSync.native(payload.transcript_path);
    if (!statSync(file).isFile()) return null;
    transcript = relative(comparablePath(profile), comparablePath(file)).split(sep);
  } catch {
    return null;
  }
  const active = transcript.length === 5 && transcript[0] === 'sessions' &&
    /^\d{4}$/u.test(transcript[1]) && /^\d{2}$/u.test(transcript[2]) && /^\d{2}$/u.test(transcript[3]);
  const archived = transcript.length === 2 && transcript[0] === 'archived_sessions' && payload.source === 'resume';
  const [, thread, rollout] = codexRollout.exec(transcript.at(-1)) ?? [];
  return (active || archived) && thread?.toLowerCase() === id && (rollout === undefined || uuid.test(rollout)) ? id : null;
}

function antigravityId(payload) {
  if (payload.product !== 'antigravity' || typeof payload.conversation_id !== 'string' ||
      !uuid.test(payload.conversation_id)) return null;
  const id = payload.conversation_id.toLowerCase();
  if (payload.session_id !== undefined &&
      (typeof payload.session_id !== 'string' || payload.session_id.toLowerCase() !== id)) return null;
  return id;
}

export function sameOpenCodeCwd(context, reportedCwd) {
  return hostPath(context.physicalCwd) && physicalPath(reportedCwd) === context.physicalCwd &&
    physicalPath(context.cwd) === context.physicalCwd;
}

// A start or title notification has no invocation-wide ordering. The first exact
// accepted event wins generation zero; all later callbacks are stale by design.
export async function captureNativeReport(agent, payload, env = process.env) {
  if (!['codex', 'antigravity', 'opencode', 'opencode2'].includes(agent) || !object(payload) ||
      !/^[a-f0-9]{64}$/u.test(envValue(env, tokenKey) ?? '') ||
      !ownerKeys.every(key => /^[a-zA-Z0-9_.:-]{1,200}$/u.test(envValue(env, key) ?? '')) ||
      !pathKeys.every(key => hostPath(envValue(env, key)))) return false;
  const context = contextFrom(agent, env);
  if (!context || !hostPath(payload.cwd)) return false;
  let id;
  if (agent === 'opencode' || agent === 'opencode2') {
    if (context.launchContext.mode === 'legacy' && typeof payload.sessionID === 'string' &&
        openCodeId.test(payload.sessionID) && sameOpenCodeCwd(context, payload.cwd)) id = payload.sessionID;
  } else if (comparablePath(payload.cwd) === comparablePath(context.cwd)) {
    id = agent === 'codex' ? codexId(payload, context) : antigravityId(payload);
  }
  if (!id || (context.expectedId !== undefined && id !== context.expectedId)) return false;
  const { cwd, profileEnv, launchContext } = context;
  const profileKeys = recoveryCapability(agent).profileEnvKeys;
  if (!profileKeys.every(key => profileEnv[key] === envValue(env, key))) return false;
  const locator = { kind: 'id', value: id };
  if (!buildResumeCommand({ agent, locator, cwd, profileEnv, launchContext }).ok) return false;
  const event = { event: 'exact', generation: 0, sequence: 1, locator, cwd, profileEnv, launchContext, automatic: false };
  const reportEnv = {};
  for (const key of [...ownerKeys, ...profileKeys, tokenKey, 'KAVEX_RECOVERY_DB', 'SYSTEMROOT']) {
    const value = envValue(env, key);
    if (value !== undefined) reportEnv[key] = value;
  }
  return new Promise(resolveReport => {
    const child = execFile(envValue(env, 'KAVEX_RECOVERY_NODE'), [envValue(env, 'KAVEX_RECOVERY_RUNTIME'), 'report'], {
      env: reportEnv, encoding: 'utf8', timeout: 3_000, killSignal: 'SIGKILL', maxBuffer: 16_384, windowsHide: true,
    }, (error, stdout) => {
      if (error) return resolveReport(false);
      try {
        const reply = JSON.parse(stdout);
        resolveReport(reply?.ok === true && reply.generation === 1 && reply.sequence === 1 && /^[a-f0-9]{32}$/u.test(reply.recordId));
      } catch {
        resolveReport(false);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(event));
  }).catch(() => false);
}

async function readInput() {
  let count = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    count += chunk.length;
    if (count > 16_384) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

if (isEntryPoint(import.meta.url)) {
  try {
    const [agent, argument, ...extra] = process.argv.slice(2);
    if (extra.length === 0 && ((agent === 'codex' && argument === undefined) ||
        (agent === 'antigravity' && typeof argument === 'string' && argument.length <= 16_384))) {
      await captureNativeReport(agent, JSON.parse(argument ?? await readInput()));
    }
  } catch {
    // Hook output belongs to the provider. Capture failure has no hook response.
  }
}
