// Used by both the Recovery panel (the app's mod runtime) and the machine-side
// helper (Node). It has no imports, so either runtime can load it.

// Older helpers only offered Resume for these agents. Current helpers report canResume.
export const clickAgents = new Set(["claude", "codex", "antigravity"]);
// Phases whose exact session can be copied or resumed once its owner is gone.
export const copyPhases = new Set(["active", "lost", "failed", "skipped", "workspace-only", "blocked", "resolved"]);
// The longest encoded manual resume packet, including its launcher path.
export const maxManualPacketLength = 16_384;
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

const nodeWindows = globalThis.process?.platform === "win32";
const controls = /[\x00-\x1f\x7f-\x9f]/u;
const loneSurrogate = /[\uD800-\uDFFF]/u;
const windowsRoot = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/iu;
const deviceNamespace = /^[\\/]{2}[?.][\\/]/u;

// Windows environment names are case-insensitive.
export function envValue(env, name, windows = nodeWindows) {
  const key = windows ? Object.keys(env).find(key => key.toUpperCase() === name) : name;
  return env[key] || undefined;
}

// An absolute path on this computer: a drive or a `\\server\share` path on
// Windows, `/...` elsewhere. Agent reports and saved recipes never use the
// `\\?\` and `\\.\` namespaces. `device: true` accepts them for paths the
// platform hands over itself: programs, the database and working folders.
export function hostPath(path, { windows = nodeWindows, device = false } = {}) {
  if (typeof path !== "string" || controls.test(path) || loneSurrogate.test(path)) return false;
  if (!device && deviceNamespace.test(path)) return false;
  return windows ? windowsRoot.test(path) : path.startsWith("/");
}
