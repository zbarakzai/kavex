// Dimensions and ruler labels are CSS pixels. Zoom only changes the display.
const mobile = (width, height, uaProfile, dpr = 3) => ({ width, height, dpr, uaProfile, touch: true, mobile: true });
const desktop = (width, height) => ({ width, height, dpr: 0, uaProfile: "none", touch: false, mobile: false });

export const RESPONSIVE = mobile(412, 915, "android-mobile", 2);
export const DEVICES = [
  { id: "responsive", name: "Responsive", ...RESPONSIVE },
  { id: "iphone-16e", name: "iPhone 16e", ...mobile(390, 844, "iphone-16e") },
  { id: "iphone-17", name: "iPhone 17", ...mobile(402, 874, "iphone-17") },
  { id: "iphone-17-pro-max", name: "iPhone 17 Pro Max", ...mobile(440, 956, "iphone-17-pro-max") },
  { id: "iphone-duo-closed", name: "iPhone Duo (Closed)", ...mobile(466, 678, "iphone-duo") },
  { id: "iphone-duo-open", name: "iPhone Duo (Open)", ...mobile(951, 669, "iphone-duo") },
  { id: "pixel-10", name: "Pixel 10", ...mobile(412, 923, "pixel-10", 2.625) },
  { id: "galaxy-s25-ultra", name: "Galaxy S25 Ultra", ...mobile(384, 832, "galaxy-s25-ultra", 2.8125) },
  { id: "ipad-mini", name: "iPad mini", ...mobile(744, 1133, "ipad-mini", 2) },
  { id: "ipad-air-11", name: 'iPad Air 11"', ...mobile(820, 1180, "ipad-air-11", 2) },
  { id: "ipad-pro-13", name: 'iPad Pro 13"', ...mobile(1032, 1376, "ipad-pro-13", 2) },
  { id: "laptop", name: "Laptop", ...desktop(1366, 768) },
  { id: "desktop", name: "Desktop", ...desktop(1920, 1080) },
];

// Agents can say mobile or tablet as well as a preset's id.
export function devicePreset(name) {
  const id = String(name).toLowerCase();
  return DEVICES.find(device => device.id === ({ mobile: "iphone-17", tablet: "ipad-air-11" }[id] ?? id));
}

export const DEVICE_SCALES = ["fit", 0.5, 0.75, 1, 1.25, 1.5];
export const DEVICE_DPRS = [0, 0.5, 1, 1.5, 2, 2.5, 2.625, 2.8125, 3, 4];
export const dprLabel = dpr => dpr === 0 ? "DPR Auto" : `DPR ${dpr}`;
export const percent = scale => `${Math.round(scale * 100)}%`;
export const initialDevice = () => ({ ...RESPONSIVE, preset: "responsive", rotated: false, scale: "fit", xray: false, rulers: false });

// Match the helper's documented CSS surface bound, not the available pane size.
export const MIN_SIDE = 50, MAX_SIDE = 4096;
export const clampDimension = value => Math.max(MIN_SIDE, Math.min(MAX_SIDE, Math.round(value)));
export function cssDimension(value) {
  const text = value.trim();
  const size = Number(text);
  return text && Number.isFinite(size) ? clampDimension(size) : null;
}

export function fitDevice(stage, device) {
  if (!stage?.width || !stage.height) return 1;
  const fit = Math.min((stage.width - 24) / device.width, (stage.height - 24) / device.height, 10);
  return Math.max(0.1, Math.floor(fit * 100 + 1e-9) / 100);
}

export function dockWidth(width, desired = 500) {
  const usable = Math.max(0, width - 6);
  const minimum = Math.min(200, Math.floor(usable / 2));
  return Math.max(minimum, Math.min(usable - minimum, Math.round(desired)));
}

export function deviceGrips(stage, device, zoom, layout) {
  if (!stage || stage.width <= 20 || stage.height <= 20) return [];
  const frame = layout?.width === device.width && layout.height === device.height && layout.scale === zoom && layout.frame;
  const width = frame ? frame.width : Math.min(stage.width - 20, device.width * zoom);
  const height = frame ? frame.height : Math.min(stage.height - 20, device.height * zoom);
  if (width <= 0 || height <= 0) return [];
  const left = frame ? frame.x : (stage.width - width) / 2;
  const top = frame ? frame.y : (stage.height - height) / 2;
  const right = left + width, bottom = top + height, edge = 7;
  return [
    { id: "n", dx: 0, dy: -1, x: left, y: top - edge, w: width, h: edge },
    { id: "ne", dx: 1, dy: -1, x: right, y: top - edge, w: edge, h: edge },
    { id: "e", dx: 1, dy: 0, x: right, y: top, w: edge, h: height },
    { id: "se", dx: 1, dy: 1, x: right, y: bottom, w: edge, h: edge },
    { id: "s", dx: 0, dy: 1, x: left, y: bottom, w: width, h: edge },
    { id: "sw", dx: -1, dy: 1, x: left - edge, y: bottom, w: edge, h: edge },
    { id: "w", dx: -1, dy: 0, x: left - edge, y: top, w: edge, h: height },
    { id: "nw", dx: -1, dy: -1, x: left - edge, y: top - edge, w: edge, h: edge },
  ];
}
