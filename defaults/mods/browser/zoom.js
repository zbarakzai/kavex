// Page zoom steps as in Chromium, 25% to 500%. Zoom is remembered per host and port.
export const ZOOM_LEVELS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
const MAX_HOSTS = 200;

export function zoomHost(url) {
  try {
    const { protocol, host } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? host : "";
  } catch { return ""; }
}

export function stepZoom(current, step) {
  if (!step) return 1;
  const levels = step > 0 ? ZOOM_LEVELS : [...ZOOM_LEVELS].reverse();
  return levels.find(level => step > 0 ? level > current + 0.001 : level < current - 0.001) ?? current;
}

export function readZooms(raw) {
  let saved;
  try { saved = JSON.parse(raw || "{}"); } catch { return {}; }
  if (!saved || typeof saved !== "object") return {};
  return Object.fromEntries(Object.entries(saved).filter(([host, factor]) =>
    host && Number.isFinite(factor) && factor !== 1 && factor >= ZOOM_LEVELS[0] && factor <= ZOOM_LEVELS.at(-1)));
}

// The most recently changed host moves last; the oldest drop out past the limit.
export function setZoom(zooms, host, factor) {
  const { [host]: _old, ...rest } = zooms;
  if (factor !== 1) rest[host] = factor;
  const hosts = Object.keys(rest);
  return hosts.length > MAX_HOSTS ? Object.fromEntries(hosts.slice(-MAX_HOSTS).map(each => [each, rest[each]])) : rest;
}

export const zoomPercent = factor => `${Math.round(factor * 100)}%`;
