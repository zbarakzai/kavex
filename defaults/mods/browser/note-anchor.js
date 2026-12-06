// Rectangles are Chromium CSS pixels. Position the compact card in the
// visible raster, never in its letterbox, with a docked fallback when offscreen.
export function noteAnchor(geometry, surface, cardHeight = 39, emulationZoom, cardWidth = 380) {
  const rect = geometry?.element?.rect, viewport = geometry?.viewport;
  if (!rect || !viewport || !surface) return null;
  const { width, height } = surface, { width: vw, height: vh } = viewport;
  if (![rect.x, rect.y, rect.width, rect.height, vw, vh, width, height, cardHeight, cardWidth].every(Number.isFinite)
    || Math.min(rect.width, rect.height, vw, vh, width, height, cardHeight, cardWidth) <= 0) return null;
  const emulated = Number.isFinite(emulationZoom) && emulationZoom > 0;
  const scale = emulated ? emulationZoom : Math.min(width / vw, height / vh);
  // The native BrowserSurface reserves a 10 px gutter on each side. Oversized
  // fixed zoom keeps the requested scale and clips the right and bottom edges.
  const pageWidth = Math.min(vw * scale, width - (emulated ? 20 : 0));
  const pageHeight = Math.min(vh * scale, height - (emulated ? 20 : 0));
  const insetX = (width - pageWidth) / 2, insetY = (height - pageHeight) / 2;
  const x = Math.max(0, rect.x) * scale, y = Math.max(0, rect.y) * scale;
  const right = Math.min(pageWidth, (rect.x + rect.width) * scale);
  const bottom = Math.min(pageHeight, (rect.y + rect.height) * scale);
  const gap = 7, card = Math.min(cardWidth, pageWidth - 2 * gap);
  if (right <= x || bottom <= y || card < 160 || pageHeight < cardHeight + 2 * gap) return null;
  // The element's 19 px label sits 4 px above it when it fits, else below.
  const labelAbove = y >= 23, aboveGap = labelAbove ? 26 : gap, belowGap = labelAbove ? 16 : 26;
  const below = pageHeight - bottom >= cardHeight + belowGap + gap;
  const above = y >= cardHeight + aboveGap + gap;
  let top = below ? bottom + belowGap : above ? y - aboveGap - cardHeight : pageHeight - cardHeight - gap;
  let left = geometry.element.kind === "region" ? (x + right - card) / 2 : right - card;
  if (!below && !above && pageWidth - right >= card + 2 * gap) {
    left = right + gap;
    top = Math.min(pageHeight - cardHeight - gap, Math.max(gap, y));
  } else if (!below && !above && x >= card + 2 * gap) {
    left = x - card - gap;
    top = Math.min(pageHeight - cardHeight - gap, Math.max(gap, y));
  } else if (!below && !above && (y + bottom) / 2 > pageHeight / 2) top = gap;
  left = Math.min(pageWidth - card - gap, Math.max(gap, left));
  return {
    left: (insetX + left) / width * 100 + "%",
    width: card / width * 100 + "%",
    offset: (insetY + (above && !below ? pageHeight - top - cardHeight : top)) / height * 100 + "%",
    height: cardHeight / height * 100 + "%",
    below: below || !above,
  };
}
