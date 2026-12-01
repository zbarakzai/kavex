import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capturePath, captureProfile, managedCaptureContext, managedReporter, uuid } from './capture.js';

export async function captureClaudeStart(payload, env = process.env, report = managedReporter('claude', env)) {
  const context = managedCaptureContext('claude', env);
  const profileEnv = captureProfile('claude', env);
  if (!context || !profileEnv || !report || payload?.hook_event_name !== 'SessionStart' || Object.hasOwn(payload, 'agent_id') ||
      !['startup', 'resume'].includes(context.source) || payload.source !== context.source ||
      typeof payload.session_id !== 'string' || !uuid.test(payload.session_id) || !capturePath(payload.cwd)) return;
  const id = payload.session_id.toLowerCase();
  if ((context.source === 'resume' && !context.expectedId) || (context.expectedId && context.expectedId !== id)) return;

  // The hook is a separate process and SessionStart can overlap later activity.
  // The initial fence admits one launch reference and never grants native replay.
  await report({ event: 'exact', generation: 0, sequence: 1, locator: { kind: 'id', value: id },
    cwd: payload.cwd, profileEnv, launchContext: context.launchContext, automatic: false });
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && managedCaptureContext('claude', process.env)) {
  try {
    await captureClaudeStart(await readHook(process.stdin));
  } catch {
    // No stdout or stderr from a capture hook reaches the conversation.
  }
}
