// What an agent row shows at its width. The ring, the name and the status always stay: the
// context % goes first, then the time, and only then does the name shorten. Widths are px
// measured off the drawn row, with a little slack.
const CHAR = 7, SMALL = 6.2, MONO = 6.6, TIME = 6.5, WORD = 6.4, PIN_LETTER = 5.8;
const PAD = 11, GAP = 8, RING = 26, NUMBER_GAP = 4, COUNT = 22, COUNT_DIGIT = 6.5;
// The quiet dot's hit area; an open one and a loud pill around their words; the pin pill's icon.
const DOT = 14, OPEN = 26, LOUD = 27, PIN = 36;

// Least worth keeping first.
const ORDER = ["percent", "time"];

// row: { name, number (or null), machine (or null), kids (how many), percent (text or null),
// time (text or null), loud (the "Needs you"/"Failed" word, or null), open (the word an opened
// quiet dot shows, or null), hovered (the pin takes the time's and the status' place), pin (its word) }.
export function fitRow(width, row) {
  const show = { percent: row.percent != null, time: row.time != null && !row.hovered };
  const status = row.hovered ? PIN + (row.pin ?? "Pin").length * PIN_LETTER
    : row.loud ? LOUD + row.loud.length * WORD
    : row.open ? OPEN + row.open.length * WORD : DOT;
  const need = () => {
    const parts = [RING, row.name.length * CHAR + (row.number != null ? NUMBER_GAP + String(row.number).length * CHAR : 0)];
    if (row.machine) parts.push(row.machine.length * SMALL);
    // The count pill leans 2 px into the gap before it.
    if (row.kids) parts.push(COUNT + String(row.kids).length * COUNT_DIGIT - 2);
    if (show.percent) parts.push(String(row.percent).length * MONO);
    if (show.time) parts.push(String(row.time).length * TIME);
    parts.push(status);
    return PAD + parts.reduce((a, b) => a + b, 0) + (parts.length - 1) * GAP;
  };
  for (const step of ORDER) {
    if (need() <= width) break;
    show[step] = false;
  }
  return { percent: show.percent, time: show.time };
}
