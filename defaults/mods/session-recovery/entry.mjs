import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isEntryPoint(url) {
  if (!process.argv[1]) return false;
  try {
    // Node may load the physical module while argv retains a directory alias.
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(url));
  } catch {
    return false;
  }
}
