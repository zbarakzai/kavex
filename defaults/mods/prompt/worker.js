// Parked workers have no tab. A new terminal can reuse an address after a core restart.
// Shared by the Agents list, tab menu and rename prompt.
import { shared, setShared, terminals } from "herdr";

export const workerKey = t => `${t.address}:${t.created_ms ?? t.pid ?? ""}`;
export const workerStyles = () => shared("agents.workers") ?? {};

export function editWorker(key, field, value) {
  // A worker can exit while its menu or rename dialog is open.
  if (!terminals().some(t => t.state === "live" && workerKey(t) === key)) return;
  const next = { ...workerStyles() }, style = { ...next[key] };
  if (value) style[field] = value;
  else delete style[field];
  if (style.name || style.color) next[key] = style;
  else delete next[key];
  setShared("agents.workers", next);
}
