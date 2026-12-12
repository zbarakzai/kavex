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
