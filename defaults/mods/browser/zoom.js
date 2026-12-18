// Page zoom steps as in Chromium, 25% to 500%. Zoom and color scheme are remembered per host and port.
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

function readHosts(raw, valid) {
  let saved;
  try { saved = JSON.parse(raw || "{}"); } catch { return {}; }
  if (!saved || typeof saved !== "object") return {};
  return Object.fromEntries(Object.entries(saved).filter(([host, value]) => host && valid(value)));
}

// The most recently changed host moves last; the oldest drop out past the limit.
function rememberHost(saved, host, value, fallback) {
  const { [host]: _old, ...rest } = saved;
  if (value !== fallback) rest[host] = value;
  const hosts = Object.keys(rest);
  return hosts.length > MAX_HOSTS ? Object.fromEntries(hosts.slice(-MAX_HOSTS).map(each => [each, rest[each]])) : rest;
}

export const readZooms = raw => readHosts(raw, factor =>
  Number.isFinite(factor) && factor !== 1 && factor >= ZOOM_LEVELS[0] && factor <= ZOOM_LEVELS.at(-1));
export const setZoom = (zooms, host, factor) => rememberHost(zooms, host, factor, 1);

// The page's prefers-color-scheme: "system" follows the computer.
export const SCHEMES = ["system", "light", "dark"];
export const readSchemes = raw => readHosts(raw, scheme => scheme === "light" || scheme === "dark");
export const setScheme = (schemes, host, scheme) => rememberHost(schemes, host, scheme, "system");

export const zoomPercent = factor => `${Math.round(factor * 100)}%`;
