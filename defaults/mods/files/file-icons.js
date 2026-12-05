// Lightweight file and folder outline icons for Files and Changes without loading symbols-theme.js.
import { svg } from "gpui-kit";
import { kx } from "./look.js";

function leaf(path) {
  return path.slice(path.lastIndexOf("/") + 1).toLowerCase();
}

// One outline shape for every file, tinted by its type; any other type is grey.
const TINTS = {
  __proto__: null,
  md: (k) => k.groups.blue.text, markdown: (k) => k.groups.blue.text, mdx: (k) => k.groups.blue.text,
  rs: (k) => k.ansi3,
  json: (k) => k.groups.teal.text, jsonc: (k) => k.groups.teal.text,
  lock: (k) => k.text_faint,
};

export function fileTint(path, k) {
  const name = leaf(path), dot = name.lastIndexOf(".");
  return (dot > 0 && TINTS[name.slice(dot + 1)]?.(k)) || k.muted;
}

export function fileIcon(path, k) {
  return svg(kx("file")).size(16).flex_none().text_color(fileTint(path, k));
}

export function folderIcon(k) {
  return svg(kx("folder")).size(16).flex_none().text_color(k.text_secondary);
}
