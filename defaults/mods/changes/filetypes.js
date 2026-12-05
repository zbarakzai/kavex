// Files and Changes keep identical helpers so each mod can load within its own folder.
import theme from "./symbols-theme.js";
export { fileIcon, fileTint, folderIcon } from "./file-icons.js";

function lowercaseKeys(associations) {
  return Object.fromEntries(Object.entries(associations).map(([name, icon]) => [name.toLowerCase(), icon]));
}

const { iconDefinitions } = theme;
const fileNames = lowercaseKeys(theme.fileNames);
const fileExtensions = lowercaseKeys(theme.fileExtensions);
const folderNames = lowercaseKeys(theme.folderNames);

function leaf(path) {
  return path.slice(path.lastIndexOf("/") + 1).toLowerCase();
}

function iconPath(id) {
  return "mods/files/symbols/" + iconDefinitions[id].iconPath.slice(2);
}

// The Symbols theme's full-color icon for a file or folder name. The panels draw the design's
// outline icon instead (`fileIcon`); scripts/look.test.ts still checks this mapping and its assets.
export function fileIconPath(path) {
  const name = leaf(path);
  if (Object.hasOwn(fileNames, name)) return iconPath(fileNames[name]);

  // A compound suffix like d.ts takes priority over ts.
  for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
    const suffix = name.slice(dot + 1);
    if (Object.hasOwn(fileExtensions, suffix)) return iconPath(fileExtensions[suffix]);
  }
  return iconPath(theme.file);
}

export function folderIconPath(path) {
  const name = leaf(path);
  return iconPath(Object.hasOwn(folderNames, name) ? folderNames[name] : theme.folder);
}
