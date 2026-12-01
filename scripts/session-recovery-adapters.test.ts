import { expect, test } from "bun:test";
import { buildResumeCommand, recoveryCapability } from "../defaults/mods/session-recovery/adapters.js";

const uuid = "11111111-2222-4333-8444-555555555555";
const openCodeSession = "ses_3975b29b7ffeDyjus9LjxKUoeX";
const cwd = "/repo with spaces/'work'";
const id = (value: string) => ({ kind: "id", value });
const file = (value: string) => ({ kind: "file", value });
const record = (agent: string, locator: ReturnType<typeof id>, extra = {}) => ({
  agent, locator, cwd, profileEnv: {}, launchContext: {}, ...extra,
});

const examples = [
  ["claude", id(uuid), {}, ["claude", "--resume", uuid]],
  ["codex", id(uuid), { launchContext: { mode: "no-daemon" } }, ["codex", "resume", "--no-daemon", uuid]],
  ["pi", file("/sessions/pi.jsonl"), {}, ["pi", "--session", "/sessions/pi.jsonl"]],
  ["opencode", id(openCodeSession), { launchContext: { mode: "shared" } }, ["opencode", "--session", openCodeSession]],
  ["opencode2", id(openCodeSession), { launchContext: { mode: "shared" } }, ["opencode2", "--session", openCodeSession]],
  ["cursor", id(uuid), {}, ["cursor-agent", "--resume", uuid]],
  ["copilot", id(uuid), {}, ["copilot", `--resume=${uuid}`]],
  ["amp", id(`T-${uuid}`), {}, ["amp", "threads", "continue", `T-${uuid}`]],
  ["grok", id("grok-abc123"), {}, ["grok", "--resume", "grok-abc123"]],
  ["antigravity", id(uuid), {}, ["agy", "--conversation", uuid]],
  ["kimi", id(uuid), {}, ["kimi", "--session", uuid]],
  ["kiro", id("kiro-abc123"), {}, ["kiro-cli", "--resume-id", "kiro-abc123"]],
  ["hermes", id("20261201_100000_abcd1234"), {}, ["hermes", "--resume", "20261201_100000_abcd1234"]],
  ["qoder", id(uuid), {}, ["qodercli", "--resume", uuid]],
  ["mastracode", id(uuid), {}, ["mastracode", "resume", uuid]],
  ["muse", id("muse-abc123"), {}, ["muse", "resume", "muse-abc123"]],
  ["crush", id(uuid), {}, ["crush", "--session", uuid]],
  ["command-code", file("/sessions/cmdc.jsonl"), {}, ["command-code", "--session", "/sessions/cmdc.jsonl"]],
  ["prime-agent", file("/sessions/prime.jsonl"), {}, ["prime-agent", "--resume", "/sessions/prime.jsonl"]],
  ["gemini", id(uuid), {}, ["gemini", "--resume", uuid]],
  ["dsh", id(uuid), { launchContext: { launcher: "dsh-tui" } }, ["dsh-tui", "--backend=dsh", "--resume", uuid]],
] as const;

test.each(examples)("builds %s argv for the exact locator", (agent, locator, extra, argv) => {
  expect(buildResumeCommand(record(agent, locator, extra))).toEqual({ ok: true, argv, cwd, env: {} });
});

const orcaExamples = [
  ["codebuddy", "codebuddy", "--resume"],
  ["qoder-cn", "qoderclicn", "--resume"],
  ["qwen-code", "qwen", "--resume"],
  ["mimo-code", "mimo", "--session"],
  ["droid", "droid", "--resume"],
  ["devin", "devin", "--resume"],
  ["zcode", "zcode", "--resume"],
  ["jcode", "jcode", "--resume"],
] as const;

test.each(orcaExamples)("uses the pinned Orca command for %s", (agent, executable, option) => {
  const session = "session-abc123";
  expect(buildResumeCommand(record(agent, id(session)))).toEqual({ ok: true, argv: [executable, option, session], cwd, env: {} });
  expect(buildResumeCommand(record(agent, file("/sessions/sample.jsonl")))).toMatchObject({ ok: false, code: "invalid-locator" });
  expect(buildResumeCommand(record(agent, id("--last")))).toMatchObject({ ok: false, code: "invalid-locator" });
  expect(recoveryCapability(agent)).toMatchObject({ capture: "unverified", automatic: false });
});

test("covers all 25 families in Orca's pinned RESUMABLE_TUI_AGENTS", () => {
  const orcaAgents = [
    "claude", "codebuddy", "codex", "qoder", "qoder-cn", "qwen-code", "antigravity", "opencode", "opencode2", "pi",
    "mimo-code", "droid", "grok", "devin", "omp", "prime-agent", "copilot", "cursor", "kimi", "muse", "zcode",
    "dsh", "jcode", "kiro", "hermes",
  ];
  for (const agent of orcaAgents) {
    const capability = recoveryCapability(agent);
    expect(capability).toMatchObject({ known: true, automatic: false });
    expect(capability.exactCommand).not.toBeNull();
  }
});

const catalog = await Bun.file(new URL("../defaults/programs.json", import.meta.url)).json();

test("covers the agent entries in the program catalog, including detection-only entries", () => {
  const catalogAgents = [...examples.map(([agent]) => agent).filter(agent => agent !== "opencode2" && agent !== "dsh"), "ollama"];
  for (const agent of catalogAgents) {
    expect(catalog.programs).toHaveProperty(agent);
    expect(recoveryCapability(agent).known).toBe(true);
  }
  for (const agent of ["dsh", "opencode2", "omp"]) expect(recoveryCapability(agent).known).toBe(true);
});

test("declares exact commands, capture evidence and automatic eligibility separately", () => {
  expect(recoveryCapability("pi")).toMatchObject({
    exactCommand: "file", capture: "native-reported", nativeCaptureSince: "1.7.0", automatic: false,
  });
  expect(recoveryCapability("crush")).toMatchObject({ capture: "native-reported", nativeCaptureSince: "0.103.0", automatic: false });
  expect(recoveryCapability("hermes")).toMatchObject({ capture: "native-reported", nativeCaptureSince: "0.23.5", automatic: false });
  expect(recoveryCapability("codex")).toMatchObject({ capture: "usage-reference", automatic: false });
  expect(recoveryCapability("dsh")).toMatchObject({
    exactCommand: "id", capture: "unverified", automatic: false,
  });
  for (const [agent, locator] of examples) {
    expect(recoveryCapability(agent)).toMatchObject({ known: true, exactCommand: locator.kind, automatic: false });
    expect(recoveryCapability(agent).reason).toBeTruthy();
  }
  expect(recoveryCapability("omp")).toMatchObject({ exactCommand: "id-or-file", automatic: false });
  expect(recoveryCapability("ollama")).toMatchObject({ known: true, exactCommand: null, capture: "unavailable", automatic: false });
  expect(buildResumeCommand(record("ollama", id(uuid)))).toMatchObject({ ok: false, code: "no-exact-command" });
});

test("rejects display names, generic programs, prototype keys and DeepSeek models as agent families", () => {
  for (const agent of ["deepseek", "deepseek-r1", "dsh-tui", "Claude Code", "shell", "constructor", "__proto__", []]) {
    expect(recoveryCapability(agent)).toMatchObject({ known: false, exactCommand: null, automatic: false });
    expect(buildResumeCommand({ ...record("claude", id(uuid)), agent })).toMatchObject({ ok: false, code: "unknown-agent" });
  }
});

test("never treats a file as an ID or an ID as a file", () => {
  for (const [agent, locator] of [
    ["pi", id(uuid)], ["pi", file(uuid)], ["pi", file("~/sessions/pi.jsonl")],
    ["pi", file("C:pi.jsonl")], ["pi", file("C:\\")], ["pi", file("/sessions/..")],
    ["pi", file("\\\\host\\share")], ["prime-agent", id(uuid)],
    ["claude", file("/sessions/claude.jsonl")], ["claude", id("/sessions/claude.jsonl")],
    ["codex", id("session-name")], ["gemini", id("1")], ["opencode", id(uuid)],
    ["opencode", id(openCodeSession.slice(0, -1))], ["opencode2", id(openCodeSession.slice(0, -1))],
    ["amp", id(uuid)], ["amp", id("T-019c")], ["command-code", file("/sessions/not-a-transcript.txt")],
  ] as const) {
    expect(buildResumeCommand(record(agent, locator))).toMatchObject({ ok: false, code: "invalid-locator" });
  }
});

test("rejects OMP's fuzzy ID prefixes and relative file selectors in exact recipes", () => {
  for (const locator of [id("abcdef12"), id("other.jsonl"), file("other.jsonl")]) {
    expect(buildResumeCommand(record("omp", locator))).toMatchObject({ ok: false, code: "invalid-locator" });
  }
});

test("rejects option lookalikes, heuristic selectors and injected IDs", () => {
  for (const value of ["", "--last", "latest", "ALL", "1", "a b", "a;echo bad", "a$(echo bad)", "a\0b", "a\nb", "a/../b"]) {
    expect(buildResumeCommand(record("dsh", id(value)))).toMatchObject({ ok: false, code: "invalid-locator" });
  }
  expect(buildResumeCommand(record("codex", id(`${uuid}\n`)))).toMatchObject({ ok: false, code: "invalid-locator" });
});

test("keeps two exact sessions in the same profile and working directory distinct", () => {
  const other = "22222222-3333-4444-8555-666666666666";
  const launch = { profileEnv: { CODEX_HOME: "/profiles/codex" }, launchContext: { mode: "no-daemon" } };
  for (const value of [uuid, other]) {
    expect(buildResumeCommand(record("codex", id(value), launch))).toEqual({
      ok: true, argv: ["codex", "resume", "--no-daemon", value], cwd, env: launch.profileEnv,
    });
  }
});

test("preserves quoted paths and metacharacters verbatim as separate values", () => {
  const value = "/session files/O'Brien;$(echo nope) \"saved\".jsonl";
  const profile = "/home/Ω & | profile";
  expect(buildResumeCommand(record("pi", file(value), { profileEnv: { PI_CODING_AGENT_DIR: profile } }))).toEqual({
    ok: true, argv: ["pi", "--session", value], cwd, env: { PI_CODING_AGENT_DIR: profile },
  });
  const local = "C:\\Users\\A ' B\\Work & play";
  const unc = "\\\\server\\share\\Pi %var%!\\session file.jsonl";
  expect(buildResumeCommand(record("pi", file(unc), { cwd: local }))).toEqual({
    ok: true, argv: ["pi", "--session", unc], cwd: local, env: {},
  });
});

test("rejects Windows device namespaces and reserved names in all path fields", () => {
  const windowsCwd = "C:\\repo";
  for (const value of ["/\\?\\C:\\sessions\\pi.jsonl", "/\\./C:/sessions/pi.jsonl", "C:\\sessions\\COM¹.jsonl"]) {
    expect(buildResumeCommand(record("pi", file(value), { cwd: windowsCwd }))).toMatchObject({ ok: false, code: "invalid-locator" });
  }
  const session = file("C:\\sessions\\pi.jsonl");
  expect(buildResumeCommand(record("pi", session, { cwd: "C:\\repo\\LPT²" }))).toMatchObject({ ok: false, code: "invalid-cwd" });
  expect(buildResumeCommand(record("pi", session, {
    cwd: windowsCwd, profileEnv: { PI_CODING_AGENT_DIR: "C:\\profiles\\COM³" },
  }))).toMatchObject({ ok: false, code: "invalid-profile" });
});

test("requires an absolute observed cwd and an explicit, agent-specific profile environment", () => {
  for (const bad of [undefined, null, "", ".", "~/repo", "C:repo", "\\repo", "/repo\nnext", "//server"]) {
    expect(buildResumeCommand(record("claude", id(uuid), { cwd: bad }))).toMatchObject({ ok: false, code: "invalid-cwd" });
  }
  for (const bad of [undefined, null, [], { CLAUDE_CONFIG_DIR: "./profile" }, { CLAUDE_CONFIG_DIR: "" },
    { CODEX_HOME: "/other" }, { PATH: "/altered" }, { ANTHROPIC_API_KEY: "secret" },
    JSON.parse('{"__proto__":"/profile"}'), { claude_config_dir: "/wrong-case" }]) {
    expect(buildResumeCommand(record("claude", id(uuid), { profileEnv: bad }))).toMatchObject({ ok: false, code: "invalid-profile" });
  }
  const profileEnv = { CLAUDE_CONFIG_DIR: "D:/Profiles/custom" };
  const result = buildResumeCommand(record("claude", id(uuid), { profileEnv }));
  expect(result).toMatchObject({ ok: true, env: profileEnv });
  expect(result.ok && result.env).not.toBe(profileEnv);
});

test("replays only typed launch context and keeps Codex local and OpenCode2 mode explicit", () => {
  expect(buildResumeCommand(record("claude", id(uuid), { launchContext: { effort: "high" } }))).toMatchObject({
    ok: true, argv: ["claude", "--effort", "high", "--resume", uuid],
  });
  expect(buildResumeCommand(record("codex", id(uuid), {
    profileEnv: { CODEX_HOME: "/config/codex" }, launchContext: { mode: "no-daemon", profile: "work-profile" },
  }))).toMatchObject({
    ok: true, argv: ["codex", "resume", "--no-daemon", "--profile", "work-profile", uuid], env: { CODEX_HOME: "/config/codex" },
  });
  expect(buildResumeCommand(record("opencode2", id(openCodeSession), { launchContext: { mode: "standalone" } }))).toMatchObject({
    ok: true, argv: ["opencode2", "--standalone", "--session", openCodeSession],
  });
  expect(buildResumeCommand(record("opencode", id(openCodeSession), { launchContext: { mode: "standalone" } }))).toMatchObject({
    ok: true, argv: ["opencode", "--standalone", "--session", openCodeSession],
  });
  for (const [agent, locator, launchContext] of [
    ["claude", id(uuid), undefined], ["claude", id(uuid), { effort: "--resume" }],
    ["claude", id(uuid), { args: ["--continue"] }], ["codex", id(uuid), {}],
    ["codex", id(uuid), { mode: "external-daemon" }], ["codex", id(uuid), { mode: "no-daemon", profile: "../escape" }],
    ["opencode2", id(openCodeSession), {}], ["opencode2", id(openCodeSession), { mode: "remote", server: "http://example.test" }],
    ["pi", file("/sessions/pi.jsonl"), { prompt: "continue" }], ["dsh", id(uuid), {}],
    ["dsh", id(uuid), { launcher: "dsh" }], ["dsh", id(uuid), { launcher: "dsh-tui", profile: "other" }],
    ["dsh", id(uuid), { launcher: "deepseek", profile: "tui" }],
    ["codex", id(uuid), { mode: "no-daemon", args: ["--dangerously-bypass-approvals-and-sandbox"] }],
  ] as const) {
    expect(buildResumeCommand(record(agent, locator, { launchContext }))).toMatchObject({ ok: false, code: "invalid-launch-context" });
  }
});

test("preserves named profiles, verified launch variants and a recorded Pi agent directory", () => {
  expect(buildResumeCommand(record("dsh", id(uuid), {
    profileEnv: { DSH_HOME: "/profiles/dsh" }, launchContext: { launcher: "dsh", profile: "tui" },
  }))).toMatchObject({ ok: true, argv: ["dsh", "--profile", "tui", "--resume", uuid], env: { DSH_HOME: "/profiles/dsh" } });
  const piFile = "/sessions/pi.jsonl";
  expect(buildResumeCommand(record("pi", file(piFile), { launchContext: { agentDir: "/profiles/pi with spaces" } }))).toMatchObject({
    ok: true, argv: ["pi", "--agent-dir", "/profiles/pi with spaces", "--session", piFile],
  });
  const hermesId = "20261201_100000_abcd1234";
  expect(buildResumeCommand(record("hermes", id(hermesId), { launchContext: { mode: "tui", profile: "work" } }))).toMatchObject({
    ok: true, argv: ["hermes", "--profile", "work", "--tui", "--resume", hermesId],
  });
  expect(buildResumeCommand(record("omp", file(piFile), { launchContext: { profile: "work.project" } }))).toMatchObject({
    ok: true, argv: ["omp", "--profile", "work.project", `--resume=${piFile}`],
  });
  expect(buildResumeCommand(record("omp", id(uuid)))).toMatchObject({ ok: true, argv: ["omp", `--resume=${uuid}`] });
  expect(buildResumeCommand(record("mastracode", id(uuid), { launchContext: { mode: "legacy-thread" } }))).toMatchObject({
    ok: true, argv: ["mastracode", "--thread", uuid],
  });
});

test("forces the classic Hermes CLI when the recorded mode is explicit", () => {
  const session = "20261201_100000_abcd12";
  expect(buildResumeCommand(record("hermes", id(session), { launchContext: { mode: "cli", profile: "work" } }))).toMatchObject({
    ok: true, argv: ["hermes", "--profile", "work", "--cli", "--resume", session],
  });
});

test("rejects malformed recipes and arbitrary commands without producing argv", () => {
  for (const malformed of [null, [], 42, "claude", { ...record("claude", id(uuid)), argv: ["sh"] },
    { ...record("claude", id(uuid)), automatic: true }, Object.create(record("claude", id(uuid))),
    { ...record("claude", id(uuid)), get agent() { throw new Error("not a data field"); } }]) {
    expect(buildResumeCommand(malformed)).toMatchObject({ ok: false, code: "invalid-record" });
    expect(buildResumeCommand(malformed)).not.toHaveProperty("argv");
  }
  expect(buildResumeCommand(record("claude", { ...id(uuid), transcript: "/other" }))).toMatchObject({ ok: false, code: "invalid-locator" });
});
