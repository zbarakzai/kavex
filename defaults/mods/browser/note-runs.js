import { cleanNote, cleanText } from "./state.js";

// Native Textarea tokens occupy one UTF-16 unit and move with ordinary edits.
// The marker never leaves the editor. Saved notes use refs into their evidence.
const MARKER = "\uFFFC";
const textOnly = text => text.replaceAll(MARKER, "");

export function chipLabel(pin) {
  return cleanText(pin.tag, 24).replace(/[\u2028\u2029]/g, " ") || "Element";
}

function tokenFor(pin) {
  return { id: pin.id, text: MARKER, label: chipLabel(pin) };
}

function inputFor(runs, evidence) {
  const content = { text: "", tokens: [] };
  for (const run of runs) {
    if (run?.type === "text" && typeof run.text === "string") content.text += textOnly(run.text);
    else if (run?.type === "element" && evidence.has(run.elementId)) {
      const start = content.text.length;
      content.text += MARKER;
      content.tokens.push({ range: { start, end: start + MARKER.length }, token: tokenFor(evidence.get(run.elementId)) });
    }
  }
  return content;
}

export function seedComment(input, note, evidence) {
  const legacy = [...evidence.keys()].map(elementId => ({ type: "element", elementId }));
  const rich = Array.isArray(note.commentRich) ? note.commentRich : null;
  const content = inputFor(rich ?? [...legacy, { type: "text", text: note.note ?? "" }], evidence);
  // Keep old comments readable if a saved rich payload does not resolve.
  const restored = rich && !content.text ? inputFor([...legacy, { type: "text", text: note.note ?? "" }], evidence) : content;
  input.set_value(restored);
  input.set_selected_range({ start: restored.text.length, end: restored.text.length });
}

export function readComment(content, evidence) {
  const runs = [], elements = [], seen = new Set();
  let cursor = 0, room = 900;
  const append = raw => {
    const text = textOnly(raw).slice(0, room);
    if (text) runs.push({ type: "text", text });
    room -= text.length;
  };
  for (const { range, token } of content.tokens) {
    append(content.text.slice(cursor, range.start));
    cursor = range.end;
    const pin = evidence.get(token.id);
    if (!pin) continue;
    runs.push({ type: "element", elementId: pin.id });
    if (!seen.has(pin.id)) elements.push(pin);
    seen.add(pin.id);
  }
  append(content.text.slice(cursor));
  const note = cleanNote(runs.filter(run => run.type === "text").map(run => run.text).join(""));
  return { runs, elements, note };
}

export function insertChip(input, pin) {
  const before = input.content();
  const token = tokenFor(pin);
  input.replace_with_token(token);
  const after = input.content();
  if (after.text.length === before.text.length + MARKER.length) return;
  // The native replace operation may overwrite a highlighted text selection.
  // A page pick adds evidence, so reinsert the old bytes at that same caret.
  const inserted = after.tokens.find(span => span.token.id === token.id);
  if (!inserted) return;
  const { start, end } = inserted.range;
  const tokens = before.tokens.map(span => span.range.start < start ? span : {
    ...span, range: { start: span.range.start + MARKER.length, end: span.range.end + MARKER.length },
  });
  tokens.push(inserted);
  tokens.sort((a, b) => a.range.start - b.range.start);
  input.set_value({ text: before.text.slice(0, start) + MARKER + before.text.slice(start), tokens });
  input.set_selected_range({ start: end, end });
}

export function removeChip(input, id) {
  for (const { range } of input.tokens().filter(span => span.token.id === id).reverse()) {
    input.set_selected_range(range);
    input.replace("");
  }
}
