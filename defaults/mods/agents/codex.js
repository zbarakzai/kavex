import { BLOCK, HC_PLACES, NO_FILE, isObject, quoted, settingsIn } from "./machine.js";
import { PRICES, priced } from "./prices.js";

const SESSION_FILE = /^(.+[\\/]sessions)[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}[\\/]rollout-[^\\/]*?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/;

// Codex appends names and renames to the index beside its sessions folder.
// Filter on the agent's machine, once per index per pass, even with several
// terminals in the same project. A different set of threads needs a fresh read.
export async function codexTitles(machine, labels, previous) {
  const groups = new Map(), titles = new Map();
  for (const label of labels) {
    const match = typeof label === "string" && label.match(SESSION_FILE);
    if (!match) continue;
    const [, folder, id] = match;
    const file = folder.replace(/sessions$/, "session_index.jsonl");
    if (!groups.has(file)) groups.set(file, new Map());
    groups.get(file).set(id, label);
  }
  for (const [file, threads] of groups) {
    const filter = [...threads.keys()].sort().join("\n");
    const saved = previous?.get(file);
    const known = saved?.filter === filter ? saved.size : "";
    const names = new Map();
    try {
      for (let block = 0; ; block += machine.window) {
        const { code, stdout } = await machine.lines(file, block, machine.window, filter, known);
        if (code === NO_FILE) break;
        const [length, ...lines] = stdout.split("\n");
        const size = Number(length);
        if (!length || !Number.isSafeInteger(size)) throw new Error("Missing index size");
        if (size === known) { titles.set(file, saved); break; }
        for (const line of lines) {
          if (!line) continue;
          try {
            const { id, thread_name } = JSON.parse(line);
            if (threads.has(id) && typeof thread_name === "string") names.set(threads.get(id), thread_name);
          } catch {} // a partial last line will be retried when the index grows
        }
        if (size <= (block + machine.window) * BLOCK) {
          titles.set(file, { filter, size, names });
          break;
        }
      }
    } catch {
      if (saved?.filter === filter) titles.set(file, saved);
    }
  }
  return titles;
}

// Codex keeps this much out of both sides of the sum in its "% context left". The percent here is
// 100 minus that figure, so it reads a few points under used over total.
const BASE = 12000;

function context(used, total) {
  if (!total || total <= BASE || used > total) return { used };
  const room = total - BASE;
  return { used, total, percent: 100 - Math.round((100 * (room - Math.max(0, used - BASE))) / room) };
}

function modelName(id) {
  const [, version, name] = id.match(/^gpt-(\d+(?:\.\d+)?)(?:-([a-z]+))?$/) ?? [];
  if (!version) return id;
  return `GPT-${version}${name ? ` ${name[0].toUpperCase()}${name.slice(1)}` : ""}`;
}

const TIERS = { default: (listed) => listed, fast: (listed) => listed?.fast, priority: (listed) => listed?.fast };

function dollars(model, tier, prompt, tokens) {
  const rates = TIERS[tier ?? "default"]?.(PRICES[model]);
  return priced(prompt > rates?.over?.tokens ? rates.over : rates, tokens);
}

// Codex's trust covers the hook's definition, not what it runs, so these can change without asking
// the person again. They must print nothing: Codex passes it to the model.
const SCRIPT = `#!/bin/sh
# Kavex's Codex hook: labels this terminal with its session file, so Kavex shows the right numbers.
# Kavex writes this file. It does nothing outside a Kavex terminal.
# KAVEX_RECOVERY_CODEX_V1
[ -n "$HC_TERMINAL_ID" ] || exit 0
if [ -n "$KAVEX_RECOVERY_REPORT_TOKEN" ] && [ -x "$KAVEX_RECOVERY_NODE" ] && [ -n "$KAVEX_RECOVERY_RUNTIME" ]; then
  hook=$(cat)
  printf '%s' "$hook" | "$KAVEX_RECOVERY_NODE" "\${KAVEX_RECOVERY_RUNTIME%/*}/capture-more-report.mjs" codex >/dev/null 2>&1
else
  IFS= read -r hook
fi
case "$hook" in *'"transcript_path":"'*) ;; *) exit 0 ;; esac
file=\${hook#*\\"transcript_path\\":\\"}
file=\${file%%\\"*}
for hc in hc ${HC_PLACES.map((place) => `"${place.replace("~", "$HOME")}"`).join(" ")}; do
  if command -v "$hc" >/dev/null 2>&1; then
    "$hc" label "$HC_TERMINAL_ID" "kavex.session=$file" >/dev/null 2>&1
    exit 0
  fi
done
exit 0
`;

const WINDOWS_SCRIPT = `# Kavex's Codex hook: labels this terminal with its session file, so Kavex shows the right numbers.
# Kavex writes this file. It does nothing outside a Kavex terminal.
# KAVEX_RECOVERY_CODEX_V1
if (-not $env:HC_TERMINAL_ID) { exit 0 }
try {
  $hook = New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
  $raw = $hook.ReadToEnd()
  if ($env:KAVEX_RECOVERY_REPORT_TOKEN -and $env:KAVEX_RECOVERY_NODE -and $env:KAVEX_RECOVERY_RUNTIME) {
    try {
      $OutputEncoding = New-Object Text.UTF8Encoding $false
      $reporter = Join-Path (Split-Path -LiteralPath $env:KAVEX_RECOVERY_RUNTIME) 'capture-more-report.mjs'
      $raw | & $env:KAVEX_RECOVERY_NODE $reporter codex *> $null
    } catch {}
  }
  $file = ($raw | ConvertFrom-Json).transcript_path
  if (-not $file) { exit 0 }
  $hc = (Get-Command hc -ErrorAction SilentlyContinue).Source
  foreach ($usual in @("$env:LOCALAPPDATA\\Programs\\herdr-core\\hc.exe", "$env:USERPROFILE\\.cargo\\bin\\hc.exe")) {
    if (-not $hc -and (Test-Path $usual)) { $hc = $usual }
  }
  if ($hc) { & $hc label $env:HC_TERMINAL_ID "kavex.session=$file" *> $null }
} catch {}
exit 0
`;

// Fixed for good: any change to it asks every person to approve it again. No matcher, so it runs
// for every way a session starts, and `timeout` leaves room for a slow login shell.
const hook = (home) => ({
  type: "command",
  command: `sh ${quoted(`${home}/.kavex/codex-session.sh`)}`,
  commandWindows: `powershell -NoProfile -ExecutionPolicy Bypass -File "${home}/.kavex/codex-session.ps1"`,
  timeout: 10,
});

// Codex keys each hook's approval on its position, so a new group goes last.
function withHook(text, ours) {
  const file = settingsIn(text);
  const groups = file?.hooks?.SessionStart;
  if (!file || (file.hooks !== undefined && !isObject(file.hooks)) || (groups !== undefined && !Array.isArray(groups))) return null;
  if (groups?.some((group) => group?.hooks?.some?.((one) => one?.command === ours.command))) return text;
  const hooks = { ...file.hooks, SessionStart: [...(groups ?? []), { hooks: [ours] }] };
  return `${JSON.stringify({ ...file, hooks }, null, 2)}\n`;
}

// Older Codex names a helper only in the reply to its spawn. Only a reply that is that JSON counts:
// a tool's output can quote the same words anywhere.
const SPAWN_REPLY = /"\{\\"agent_id\\":\\"([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\\"/g;

// A helper that wasn't read would leave its tokens out of the cost. A /review's helper is named in
// no line of its parent, and only searching every session file could find it.
const helpersMissing = ({ kids, reviewed }, { id, files }) => reviewed || [...kids].some(([kid, file]) => kid !== id && !files.has(file));

export const codex = {
  // Goes up when what `install` puts on a machine changes.
  setup: 2,

  // Script first, so the hook never points at nothing.
  async install(files, _machine, { previousSetup } = {}) {
    const { home, read, write, keep } = files;
    const path = `${home}/.codex/hooks.json`;
    const ours = hook(home);
    if (previousSetup !== undefined) {
      const file = settingsIn(await read(path));
      if (!file) return false;
      const groups = file.hooks?.SessionStart;
      if (groups !== undefined && !Array.isArray(groups)) return false;
      const hooks = (groups ?? []).flatMap(group => Array.isArray(group?.hooks) ? group.hooks : []);
      if (hooks.some(one => one?.type === "command" && one.command === ours.command)) {
        await keep(`${home}/.kavex/codex-session.sh`, SCRIPT);
      }
      if (hooks.some(one => one?.type === "command" && one.commandWindows === ours.commandWindows)) {
        await keep(`${home}/.kavex/codex-session.ps1`, WINDOWS_SCRIPT);
      }
      return true;
    }
    await keep(`${home}/.kavex/codex-session.sh`, SCRIPT);
    await keep(`${home}/.kavex/codex-session.ps1`, WINDOWS_SCRIPT);
    const text = await read(path);
    const edited = withHook(text, ours);
    if (edited === null) return false;
    if (edited !== text) await write(path, edited, text);
    return true;
  },

  filter: ['"type":"token_count"', '"type":"turn_context"', '"type":"thread_settings_applied"', '"type":"SubAgentActivity"', '"type":"EnteredReviewMode"', '"{\\"agent_id\\":\\"'].join("\n"),

  reports: true,
  // Codex holds its file open, and macOS reports no write to an open file until it's closed, so
  // only the file's size says it has grown.
  keepsOpen: true,
  waiting: { state: "waiting", say: "Run `/hooks` in Codex, trust Kavex's hook, then restart this Codex." },

  locate({ label }) {
    const [, folder, id] = label?.match(SESSION_FILE) ?? [];
    return id ? { id, folder, file: label } : null;
  },

  async helpers({ id, folder, facts }, machine) {
    const { kids } = facts;
    const lost = [...kids.keys()].filter((kid) => kid !== id && !kids.get(kid));
    if (lost.length) {
      for (const file of await machine.find(folder, lost.map((kid) => `${kid}.jsonl`))) {
        const kid = lost.find((one) => file.endsWith(`${one}.jsonl`));
        if (kid) kids.set(kid, file);
      }
    }
    const files = [...kids.values()].filter(Boolean);
    return files.length ? machine.sizes(files) : [];
  },

  facts: () => ({ newest: null, model: null, files: new Map(), kids: new Map(), reviewed: false, tokens: { input: 0, output: 0, cached: 0 }, cost: 0, unpriced: false }),

  // A file's totals can fall back to zero mid-session and don't say which model used what, so
  // the cost is each response's own usage. Codex repeats a record when only rate limits changed,
  // and a window reads lines twice: a record's figures say which it was.
  add(facts, line, helper, file) {
    const { payload } = line;
    let kept = facts.files.get(file);
    if (!kept) facts.files.set(file, (kept = { model: null, tier: null, counted: new Set() }));
    if (line.type === "turn_context") {
      kept.model = payload?.model;
      if (!helper) facts.model = payload?.model;
      return;
    }
    const named = (kid) => facts.kids.has(kid) || facts.kids.set(kid, null);
    if (line.type === "response_item") {
      for (const [, kid] of JSON.stringify(payload?.output ?? "").matchAll(SPAWN_REPLY)) named(kid);
      return;
    }
    if (line.type !== "event_msg") return;
    if (payload?.type === "thread_settings_applied") kept.tier = payload.thread_settings?.service_tier;
    if (payload?.item?.type === "SubAgentActivity" && payload.item.agent_thread_id) named(payload.item.agent_thread_id);
    if (payload?.item?.type === "EnteredReviewMode") facts.reviewed = true;
    if (payload?.type !== "token_count") return;
    const last = payload.info?.last_token_usage, total = payload.info?.total_token_usage;
    if (!last) return;
    const record = `${total?.total_tokens} ${last.total_tokens} ${last.output_tokens}`;
    if (kept.counted.has(record)) return;
    kept.counted.add(record);
    if (!helper) facts.newest = { used: last.total_tokens, total: payload.info.model_context_window };
    const cached = last.cached_input_tokens ?? 0;
    const input = Math.max(0, (last.input_tokens ?? 0) - cached), output = last.output_tokens ?? 0;
    const cost = dollars(kept.model, kept.tier, last.input_tokens, { input, read: cached, write: last.cache_write_input_tokens ?? 0, output });
    facts.tokens.input += input;
    facts.tokens.output += output;
    facts.tokens.cached += cached;
    facts.cost += cost ?? 0;
    if (cost === null) facts.unpriced = true;
  },

  numbers: (facts, session) => facts.newest && { model: modelName(facts.model ?? "Codex"), context: context(facts.newest.used, facts.newest.total), tokens: { ...facts.tokens }, cost: facts.unpriced || helpersMissing(facts, session) ? undefined : facts.cost },
};
