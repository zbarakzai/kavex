// Shared lightweight usage constants and pure summary helpers so UI views don't
// eagerly load the provider probe modules on startup.
import { shared } from "herdr";

export const EVERY = 15 * 60_000;
export const NEAR = 90;
export const POPOVER_WIDTH = 420;
export const POPOVER_HEIGHT = 540;
export const SKILLS_EVERY = 6 * 3600_000;

const BUSY = 60_000;
const STALE = 30 * 60_000;
const THROTTLED_STALE = 24 * 60 * 60_000;
const HERE = "This computer";
const entryId = (agent, machine) => `${agent}|${machine ?? ""}`;

export const usageOff = () => shared("usage.enabled") === false;
export const checking = (usage, now) => Boolean(usage.startedAt) && now - usage.startedAt < BUSY;

export function timeText(ms) {
  const minutes = Math.floor(ms / 60_000), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (days) return `${days}d ${hours % 24}h`;
  if (hours) return `${hours}h ${minutes % 60}m`;
  return minutes ? `${minutes}m` : "<1m";
}

export function subscriptions(entries, now, merge = true) {
  const rows = new Map();
  for (const entry of Object.values(entries ?? {})) {
    const key = (merge && entry.who) || entryId(entry.agent, entry.machine), place = entry.machine ?? HERE, had = rows.get(key);
    if (!had) rows.set(key, { ...entry, machines: [place] });
    else {
      const age = (entry.checkedAt ?? 0) - (had.checkedAt ?? 0);
      const latest = age > 0 || (age === 0 && had.failed && !entry.failed) ? entry : had;
      rows.set(key, { ...latest, machines: [...had.machines, place] });
    }
  }
  const all = [...rows.values()];
  return all.map((row) => {
    const named = row.machines.length > 1 || row.machines[0] !== HERE || all.some((other) => other !== row && other.agent === row.agent);
    const retention = row.kind === "rate-limited" || (row.agent === "claude" && row.kind === "stale-token") ? THROTTLED_STALE : STALE;
    const recent = !row.failed || now - row.checkedAt < retention;
    const limits = recent ? row.limits.filter((limit) => !limit.resetsAt || limit.resetsAt > now) : [];
    return { ...row, limits, expired: limits.length < row.limits.length, place: named ? row.machines.join(", ") : null };
  });
}

export const nearLimit = (entries, now) => subscriptions(entries, now).some((row) => row.limits.some((limit) => limit.used >= NEAR));
