// Fixed spacing keeps the percentage, time and status together under the title.
export const DETAIL_GAP = 10, STATUS_SIZE = 15, STATUS_GAP = 4;

export function fitRow(width, { indent = 0, machine, context, time, word }) {
  const remote = machine ? DETAIL_GAP + 15 + Math.min(32, machine.length * 5.6) : 0;
  const available = width - indent - 13 - 24 - 6 - remote; // padding, logo, gap
  const remaining = available - STATUS_SIZE - (word ? STATUS_GAP + word.length * 6 : 0);
  const percentWidth = DETAIL_GAP + 10 + (typeof context === "number" ? String(context).length * 6.5 : 0);
  const age = time ? DETAIL_GAP + time.length * 7 : 0;
  // Reserve room for the age when the status is just an icon.
  const reserved = !word && age <= remaining ? age : 0;
  const percent = context != null && percentWidth <= remaining - reserved;
  return { percent, time: age > 0 && age <= remaining - (percent ? percentWidth : 0) };
}
