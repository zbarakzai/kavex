import { captureProfile, managedCaptureContext, managedReporter } from './capture.js';
import { hostPath, uuid } from './shared.js';
import { isEntryPoint } from './entry.mjs';

export async function captureClaudeStart(payload, env = process.env, report = managedReporter('claude', env), now = Date.now) {
  const context = managedCaptureContext('claude', env);
  const profileEnv = captureProfile('claude', env);
  if (!context || !profileEnv || !report || payload?.hook_event_name !== 'SessionStart' || Object.hasOwn(payload, 'agent_id') ||
      !['startup', 'resume'].includes(context.source) || !['startup', 'resume', 'clear'].includes(payload.source) ||
      typeof payload.session_id !== 'string' || !uuid.test(payload.session_id) || !hostPath(payload.cwd)) return;
  const id = payload.session_id.toLowerCase();
  if (context.source === 'resume' && !context.expectedId) return;
  // Only the launch itself starts with `startup`: it must be the session the launch asked for.
  if (payload.source === 'startup' && (context.source !== 'startup' || (context.expectedId && context.expectedId !== id))) return;

  // Each hook is its own process. Its start time orders it after earlier
  // reports, with room for the invalidate that replaces their conversation.
  const exact = { locator: { kind: 'id', value: id }, cwd: payload.cwd, profileEnv, launchContext: context.launchContext, automatic: false };
  let sequence = now() * 2;
  let generation = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const reply = await report({ event: 'exact', generation, sequence, ...exact });
    if (reply.ok || !['stale-report', 'invalidate-required'].includes(reply.code)) return reply;
    if (reply.code === 'stale-report') {
      if (!Number.isSafeInteger(reply.generation) || !(reply.sequence < sequence)) return reply;
      generation = reply.generation;
      continue;
    }
    const cleared = await report({ event: 'invalidate', generation, sequence });
    if (!cleared.ok) return cleared;
    generation = cleared.generation;
    sequence++;
  }
}

async function readHook(input) {
  if (input.isTTY) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > 65_536) return null;
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

if (isEntryPoint(import.meta.url) && managedCaptureContext('claude', process.env)) {
  try {
    await captureClaudeStart(await readHook(process.stdin));
  } catch {
    // No stdout or stderr from a capture hook reaches the conversation.
  }
}
