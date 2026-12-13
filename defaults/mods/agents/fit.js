// Fixed spacing keeps the percentage, time and status together under the title.
export const DETAIL_GAP = 10, STATUS_SIZE = 15, STATUS_GAP = 4;

export function fitRow(width, { indent = 0, machine, context, time, word, icon = true }) {
  const remote = machine ? DETAIL_GAP + 15 + Math.min(32, machine.length * 5.6) : 0;
  const available = width - indent - 13 - 24 - 6 - remote; // padding, logo, gap
  const statusWidth = (icon ? STATUS_SIZE : 0) + (icon && word ? STATUS_GAP : 0) + (word ? word.length * 6 : 0);
  const remaining = available - statusWidth;
  const percentWidth = DETAIL_GAP + 10 + (typeof context === "number" ? String(context).length * 6.5 : 0);
  const age = time ? (statusWidth ? DETAIL_GAP : 0) + time.length * 7 : 0;
  // When the status word is hidden, give the timer priority.
  const reserved = !word && age <= remaining ? age : 0;
  const percent = context != null && percentWidth <= remaining - reserved;
  return { percent, time: age > 0 && age <= remaining - (percent ? percentWidth : 0) };
}
