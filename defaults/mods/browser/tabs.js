import { cleanText } from "./state.js";

// Each owner's tabs and its last closed tabs, kept across restarts. Addresses only: no history.
export const MAX_TABS = 20, MAX_CLOSED = 10, MAX_OWNERS = 40;
const MAX_URL = 4096;
const list = value => Array.isArray(value) ? value.filter(item => item && typeof item === "object") : [];

export function tabRecord(tab) {
  const url = typeof tab?.url === "string" && tab.url.length <= MAX_URL && /^https?:\/\//i.test(tab.url) ? tab.url : "";
  const title = cleanText(tab?.title, 120);
  const device = tab?.device && typeof tab.device === "object" && !Array.isArray(tab.device) ? tab.device : null;
  return { url, ...(title ? { title } : {}), ...(tab?.devicePreview === true ? { devicePreview: true } : {}), ...(device ? { device } : {}) };
}

export const liveRecord = tab => tabRecord({ url: tab.lastAddress, title: tab.page?.title, device: tab.device, devicePreview: tab.devicePreview });

export function readRestore(raw) {
  let saved;
  try { saved = JSON.parse(raw || "{}"); } catch { return {}; }
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  return Object.fromEntries(Object.entries(saved).flatMap(([owner, entry]) => {
    const tabs = list(entry?.tabs).slice(0, MAX_TABS).map(tabRecord);
    const closed = list(entry?.closed).slice(-MAX_CLOSED).map(tab => ({ ...tabRecord(tab),
      index: Number.isSafeInteger(tab.index) && tab.index >= 0 ? tab.index : 0 })).filter(tab => tab.url);
    if (!tabs.length && !closed.length) return [];
    const active = Number.isSafeInteger(entry.active) && entry.active >= 0 && entry.active < tabs.length ? entry.active : 0;
    return [[owner, { tabs, active, closed }]];
  }));
}

// Past the limit, keep the window of tabs around the selected one.
export function restoreEntry(records, active, closed) {
  const start = Math.max(0, active - MAX_TABS + 1);
  return { tabs: records.slice(start, start + MAX_TABS), active: Math.max(0, active - start), closed: closed.slice(-MAX_CLOSED) };
}

// The most recently saved owner moves last; the oldest drop out past the limit.
export function putOwner(all, owner, entry) {
  const { [owner]: _old, ...rest } = all;
  rest[owner] = entry;
  const owners = Object.keys(rest);
  return owners.length > MAX_OWNERS ? Object.fromEntries(owners.slice(-MAX_OWNERS).map(key => [key, rest[key]])) : rest;
}

export function keepSpaces(all, spaces) {
  return Object.fromEntries(Object.entries(all).filter(([owner]) => {
    try { return spaces.has(JSON.parse(owner)[0]); } catch { return false; }
  }));
}

export const pushClosed = (closed, tab, index) => [...closed, { ...liveRecord(tab), index }].slice(-MAX_CLOSED);
