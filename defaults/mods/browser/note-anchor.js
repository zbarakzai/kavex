// Position the existing note editor in the fitted page, not in its letterbox.
// Use percentages for native layout so app zoom and display scale agree.
export function noteAnchor(geometry, surface, extraHeight = 0) {
  const rect = geometry?.element?.rect, viewport = geometry?.viewport;
  if (!rect || !viewport || !surface) return null;
  const { width, height } = surface;
  const { width: vw, height: vh } = viewport;
  if (![rect.x, rect.y, rect.width, rect.height, vw, vh, width, height].every(Number.isFinite)
    || Math.min(rect.width, rect.height, vw, vh, width, height) <= 0) return null;
  const scale = Math.min(width / vw, height / vh);
  const insetX = (width - vw * scale) / 2, insetY = (height - vh * scale) / 2;
  const x = Math.max(0, rect.x), y = Math.max(0, rect.y);
  const right = Math.min(vw, rect.x + rect.width), bottom = Math.min(vh, rect.y + rect.height);
  if (right <= x || bottom <= y) return null;
  const gap = 7, card = Math.min(370, vw * scale - 2 * gap);
  if (card < 210) return null;
  // Budget for the recipient, label, textarea, hint and two rows of actions.
  // An absolute GPUI child with just max_h and a flexing scroll region can
  // measure zero; always provide a definite height or use the docked editor.
  const minimumHeight = 204;
  const pageHeight = vh * scale - 2 * gap;
  if (pageHeight < minimumHeight) return null;
  const wantedHeight = Math.min(minimumHeight + extraHeight, pageHeight);
  const left = `${(insetX + Math.min(vw * scale - card - gap, Math.max(gap, x * scale))) / width * 100}%`;
  const cardWidth = `${card / width * 100}%`;
  // Leave room for the native label on whichever side of the element it uses.
  const labelAbove = y * scale >= 22;
  const aboveGap = labelAbove ? 26 : gap, belowGap = labelAbove ? gap : 26;
  const marginTop = y * scale - aboveGap - gap, marginBottom = (vh - bottom) * scale - belowGap - gap;
  const below = marginBottom >= wantedHeight || marginTop < wantedHeight && marginBottom >= marginTop;
  const room = below ? marginBottom : marginTop;
  if (room < minimumHeight) {
    // With no room beside the box, keep the card inside the page against the
    // farther edge. It may overlap the selection, but still fits all controls.
    return {
      left, width: cardWidth,
      offset: `${(insetY + gap) / height * 100}%`,
      height: `${wantedHeight / height * 100}%`,
      below: (y + bottom) / 2 > vh / 2,
    };
  }
  return {
    left, width: cardWidth,
    offset: `${(insetY + (below ? bottom * scale + belowGap : (vh - y) * scale + aboveGap)) / height * 100}%`,
    height: `${Math.min(room, wantedHeight) / height * 100}%`,
    below,
  };
}
