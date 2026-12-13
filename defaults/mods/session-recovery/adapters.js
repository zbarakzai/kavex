// A resume recipe describes an explicit selection. The caller verifies its machine,
// installed agent, effective profile and session ownership before offering any action.

import { uuid } from "./shared.js";

const recordKeys = ["agent", "locator", "cwd", "profileEnv", "launchContext"];
const locatorKeys = ["kind", "value"];
const manualReason = "Recovery capture and lifecycle ownership have not been verified for this agent.";
const nativeReportReason = "The agent reports recovery to supporting terminals. Kavex automatic recovery is unavailable.";
const usageReason = "Kavex usage metadata does not establish current session ownership or lifecycle.";
const noExactCommand = "No exact native resume command is known for this program.";
const unknownAgent = "Unknown recovery agent family.";

const ampThread = /^T-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const openCodeId = /^ses_[a-f0-9]{12}[A-Za-z0-9]{14}$/;
const hermesId = /^\d{8}_\d{6}_[a-z0-9]+$/i;
const opaqueId = /^[a-z0-9][a-z0-9._:-]{0,511}$/i;
const heuristicIds = /^(?:\d+|last|latest|recent|all|default)$/i;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const windowsDevice = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i;
const windowsDeviceNamespace = /^[\\/]{2}[?.][\\/]/;

function isDataObject(value) {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === "string" && field.enumerable && Object.hasOwn(field, "value");
  });
}

function onlyKeys(value, allowed) {
  return isDataObject(value) && Object.keys(value).every(key => allowed.includes(key));
}

// Parse path shapes from either agent host. Keep the original spelling in argv/env.
function pathParts(value) {
  if (typeof value !== "string" || controls.test(value)) return null;
  // A leading slash can also be part of a Windows namespace with mixed separators.
  if (windowsDeviceNamespace.test(value)) return null;
  if (value.startsWith("/") && !value.startsWith("//")) return value.slice(1).split("/");

  const drive = /^[a-z]:[\\/]/i.test(value);
  const unc = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/]|$)/.exec(value);
  if (!drive && !unc) return null;
  const parts = value.slice(drive ? 3 : unc[0].length).split(/[\\/]/);
  const windowsParts = drive ? parts : [unc[1], unc[2], ...parts];
  if (windowsParts.some(part => /[<>:"|?*]|[. ]$/.test(part) || windowsDevice.test(part))) return null;
  return parts;
}

function absolutePath(value) {
  return pathParts(value) !== null;
}

function profileName(value) {
  return typeof value === "string" && !controls.test(value) && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value)
    && !value.endsWith(".") && !windowsDevice.test(value);
}

function namedOption(flag, value) {
  return value === undefined ? [] : [flag, value];
}

function command(argv, options = {}) {
  return {
    exactCommand: "id", idPattern: opaqueId, profileEnvKeys: [], context: {}, capture: "unverified",
    reason: manualReason, argv, ...options,
  };
}

function withLocator(...argv) {
  return value => [...argv, value];
}

function openCode(executable) {
  return command((value, { mode }) => {
    if (mode === undefined) return null;
    const modeArgs = mode === "standalone" ? ["--standalone"] : [];
    return [executable, ...modeArgs, "--session", value];
  }, {
    idPattern: openCodeId,
    context: { mode: value => ["shared", "standalone", "legacy"].includes(value) },
    profileEnvKeys: ["OPENCODE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"],
  });
}

// Exact command evidence is independent of usage adapters and lifecycle coverage.
const adapters = new Map(Object.entries({
  claude: command((value, { effort }) => ["claude", ...namedOption("--effort", effort), "--resume", value], {
    idPattern: uuid,
    profileEnvKeys: ["CLAUDE_CONFIG_DIR"],
    context: { effort: value => ["low", "medium", "high", "xhigh", "max", "ultracode"].includes(value) },
    capture: "usage-reference",
    reason: usageReason,
  }),
  codex: command((value, { mode, profile }) => {
    if (mode !== "no-daemon") return null;
    return ["codex", "resume", "--no-daemon", ...namedOption("--profile", profile), value];
  }, {
    idPattern: uuid,
    profileEnvKeys: ["CODEX_HOME"],
    context: { mode: value => value === "no-daemon", profile: profileName },
    capture: "usage-reference",
    reason: usageReason,
  }),
  pi: command((value, { agentDir, sessionDir }) => [
    "pi", ...namedOption("--agent-dir", agentDir), ...namedOption("--session-dir", sessionDir), "--session", value,
  ], {
    exactCommand: "file",
    profileEnvKeys: ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"],
    context: { agentDir: absolutePath, sessionDir: absolutePath },
    capture: "native-reported",
    nativeCaptureSince: "1.7.0",
    reason: nativeReportReason,
  }),
  opencode: openCode("opencode"),
  opencode2: openCode("opencode2"),
  cursor: command(withLocator("cursor-agent", "--resume")),
  copilot: command(value => ["copilot", `--resume=${value}`], { idPattern: uuid, profileEnvKeys: ["COPILOT_HOME"] }),
  amp: command(withLocator("amp", "threads", "continue"), { idPattern: ampThread }),
  grok: command(withLocator("grok", "--resume")),
  antigravity: command(withLocator("agy", "--conversation"), {
    idPattern: uuid,
    capture: "usage-reference",
    reason: usageReason,
  }),
  kimi: command(withLocator("kimi", "--session")),
  kiro: command(withLocator("kiro-cli", "--resume-id")),
  hermes: command((value, { mode, profile }) => [
    "hermes", ...namedOption("--profile", profile), ...(mode === undefined ? [] : [`--${mode}`]), "--resume", value,
  ], {
    idPattern: hermesId,
    profileEnvKeys: ["HERMES_HOME"],
    context: { mode: value => value === "cli" || value === "tui", profile: profileName },
    capture: "native-reported",
    nativeCaptureSince: "0.23.5",
    reason: nativeReportReason,
  }),
  qoder: command(withLocator("qodercli", "--resume")),
  mastracode: command((value, { mode }) => ["mastracode", mode === "legacy-thread" ? "--thread" : "resume", value], {
    context: { mode: value => value === "legacy-thread" || value === "resume" },
  }),
  muse: command(withLocator("muse", "resume")),
  crush: command(withLocator("crush", "--session"), {
    idPattern: uuid,
    profileEnvKeys: ["CRUSH_DATA_DIR", "CRUSH_GLOBAL_CONFIG", "CRUSH_GLOBAL_DATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME"],
    capture: "native-reported",
    nativeCaptureSince: "0.103.0",
    reason: nativeReportReason,
  }),
  "command-code": command(withLocator("command-code", "--session"), { exactCommand: "file", fileSuffix: ".jsonl" }),
  "prime-agent": command(withLocator("prime-agent", "--resume"), { exactCommand: "file" }),
  gemini: command(withLocator("gemini", "--resume"), { idPattern: uuid, profileEnvKeys: ["GEMINI_CLI_HOME"] }),
  ollama: { exactCommand: null, capture: "unavailable", reason: noExactCommand },
  dsh: command((value, { launcher, profile }) => {
    if (launcher === "dsh-tui" && profile === undefined) return ["dsh-tui", "--backend=dsh", "--resume", value];
    if (launcher === "dsh" && profile !== undefined) return ["dsh", "--profile", profile, "--resume", value];
    return null;
  }, {
    profileEnvKeys: ["DSH_HOME"],
    context: { launcher: value => value === "dsh" || value === "dsh-tui", profile: profileName },
  }),
  omp: command((value, { profile }) => ["omp", ...namedOption("--profile", profile), `--resume=${value}`], {
    exactCommand: "id-or-file",
    idPattern: uuid,
    profileEnvKeys: ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"],
    context: { profile: value => profileName(value) && value === value.toLowerCase() },
  }),
  // Exact ID forms from Orca 95a979a34d0d65be4a8237f9f090f337cf2bf886.
  codebuddy: command(withLocator("codebuddy", "--resume")),
  "qoder-cn": command(withLocator("qoderclicn", "--resume")),
  "qwen-code": command(withLocator("qwen", "--resume")),
  "mimo-code": command(withLocator("mimo", "--session")),
  droid: command(withLocator("droid", "--resume")),
  devin: command(withLocator("devin", "--resume")),
  zcode: command(withLocator("zcode", "--resume")),
  jcode: command(withLocator("jcode", "--resume")),
}));

// Recovery resolves executables by basename, including launchers whose
// published command differs from the agent family name.
const launchers = new Map();
for (const [agent, adapter] of adapters) {
  if (!adapter.exactCommand) continue;
  const context = agent === "codex" ? { mode: "no-daemon" }
    : agent.startsWith("opencode") ? { mode: "shared" }
      : agent === "dsh" ? { launcher: "dsh-tui" } : {};
  launchers.set(adapter.argv("", context)[0], agent);
}
launchers.set("dsh", "dsh");

export function resumeAgentForProgram(name) {
  return launchers.get(name) ?? null;
}

export function recoveryCapability(agent) {
  const adapter = adapters.get(agent);
  return {
    known: adapter !== undefined,
    exactCommand: adapter?.exactCommand ?? null,
    capture: adapter?.capture ?? "unavailable",
    nativeCaptureSince: adapter?.nativeCaptureSince ?? null,
    automatic: false,
    reason: adapter?.reason ?? unknownAgent,
    profileEnvKeys: [...(adapter?.profileEnvKeys ?? [])],
  };
}

function validLocator(locator, adapter) {
  if (!onlyKeys(locator, locatorKeys)) return false;
  const { kind, value } = locator;
  if (adapter.exactCommand !== kind && adapter.exactCommand !== "id-or-file") return false;
  if (kind === "id") {
    return typeof value === "string" && !controls.test(value) && adapter.idPattern.test(value) && !heuristicIds.test(value);
  }
  if (kind !== "file") return false;
  const name = pathParts(value)?.at(-1);
  return Boolean(name && name !== "." && name !== ".." && (!adapter.fileSuffix || name.endsWith(adapter.fileSuffix)));
}

function failure(code, reason) {
  return { ok: false, code, reason };
}

// The recipe has its own closed shape, separate from any persisted recovery envelope.
// An empty profileEnv records no override. A caller must compare that with the actual
// launch environment instead of silently inheriting a different profile.
export function buildResumeCommand(record) {
  if (!onlyKeys(record, recordKeys)) return failure("invalid-record", "Invalid recovery recipe.");
  const { agent, locator, cwd, profileEnv, launchContext } = record;
  const adapter = adapters.get(agent);
  if (!adapter) return failure("unknown-agent", unknownAgent);
  if (!adapter.exactCommand) return failure("no-exact-command", adapter.reason);
  if (!validLocator(locator, adapter)) return failure("invalid-locator", "A valid exact session locator is required.");
  if (!absolutePath(cwd)) return failure("invalid-cwd", "The original absolute working directory is required.");
  if (!onlyKeys(profileEnv, adapter.profileEnvKeys) || !Object.values(profileEnv).every(absolutePath)) {
    return failure("invalid-profile", "The profile environment must contain only supported absolute paths.");
  }
  const invalidContext = "The recorded launch context is missing or unsupported for this agent.";
  if (!onlyKeys(launchContext, Object.keys(adapter.context)) ||
      !Object.entries(launchContext).every(([key, value]) => adapter.context[key](value))) {
    return failure("invalid-launch-context", invalidContext);
  }
  const argv = adapter.argv(locator.value, launchContext);
  if (!argv) return failure("invalid-launch-context", invalidContext);
  return { ok: true, argv, cwd, env: { ...profileEnv } };
}
