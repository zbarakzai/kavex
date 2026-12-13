import { realpathSync, statSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { buildResumeCommand, recoveryCapability } from './adapters.js';
import { captureContextKey, comparablePath, openCodeId, physicalPath } from './capture-more.js';
import { envValue, hostPath, uuid } from './shared.js';
import { managedReporter, reportSessionStart } from './capture.js';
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
  if (payload.hook_event_name !== 'SessionStart' || (!context.followSessions && payload.source !== context.source) ||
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

// Only a validated report for this invocation can change its selected session.
export async function captureNativeReport(agent, payload, env = process.env, started = Date.now()) {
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
  const follow = agent !== 'codex' || context.followSessions;
  const switched = context.expectedId !== undefined && id !== context.expectedId;
  if (!id || (!follow && switched)) return false;
  const { cwd, profileEnv, launchContext } = context;
  const profileKeys = recoveryCapability(agent).profileEnvKeys;
  if (!profileKeys.every(key => profileEnv[key] === envValue(env, key))) return false;
  const locator = { kind: 'id', value: id };
  if (!buildResumeCommand({ agent, locator, cwd, profileEnv, launchContext }).ok) return false;
  const exact = { locator, cwd, profileEnv, launchContext, automatic: false };
  const report = managedReporter(agent, env);
  if (!report) return false;
  if (!follow) return (await report({ event: 'exact', generation: 0, sequence: 1, ...exact })).ok;
  return (await reportSessionStart(report, exact, started, switched))?.ok === true;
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
