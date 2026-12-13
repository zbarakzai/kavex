// Display only. A terminal title is a useful fallback for agents without a
// session reader. Never turn a message, command line or working directory into a name.
function cleanTitle(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();
}

function terminalTitle(value, agent, term) {
  const title = cleanTitle(value).replace(/^[\u2800-\u28ff·✢✳✶✻✽◐-◓\s]+\s+/u, "");
  if (!title || /^(?:agy|claude(?: code)?|codex|pi|idle|working|thinking|loading|waiting|done|new (?:session|chat|conversation)|(?:ba|z|fi)?sh|pwsh|cmd)(?:[.… ]*)$/i.test(title)) return "";
  if (/^(?:~[\\/]|\/|[a-z]:[\\/]|\w+@[^ ]+:)/i.test(title)) return "";
  const generic = [agent.address, agent.address.split("/").at(-1), agent.program?.key, agent.program?.name,
    agent.app, agent.space_name, term?.cwd, term?.foreground?.cwd];
  return generic.some(name => typeof name === "string" && name.toLowerCase() === title.toLowerCase()) ? "" : title;
}

export function conversationTitle(agent, term, named, session) {
  return cleanTitle(named) || cleanTitle(session) || terminalTitle(term?.report?.conversation_title, agent, term)
    || terminalTitle(term?.report?.title, agent, term)
    || terminalTitle(agent.title, agent, term) || terminalTitle(term?.title, agent, term);
}

export const UNTITLED = "Untitled conversation";

// A terminal address can be reused. A new thread in the same terminal can also change
// the session label (or, for Claude, the foreground process) before the next session read.
export function titleKey(term) {
  const program = term.program?.key;
  const session = program === "claude" ? term.foreground?.pid : term.labels?.["kavex.session"];
  return JSON.stringify([term.address, term.created_ms ?? term.pid, program, session]);
}

// A split tab follows the focused agent, then the first agent in pane order.
// Only panes with an agent status appear in the Agents list. Parked workers have no pane.
export function tabAgents(space, panes, terms, titles) {
  const result = new Map();
  if (!space) return result;
  const tabs = new Set(space.tabs.map(t => t.id));
  const byAddress = new Map(terms.map(t => [t.address, t]));
  for (const p of panes) {
    if (!p.status || !p.terminal || !tabs.has(p.tab) || (!p.focused && result.has(p.tab))) continue;
    const term = byAddress.get(p.terminal);
    const session = term && titles?.[titleKey(term)];
    const agent = { ...p, address: p.terminal, space_name: space.name };
    const title = conversationTitle(agent, term, null, session) || UNTITLED;
    result.set(p.tab, { program: p.program, title });
  }
  return result;
}
