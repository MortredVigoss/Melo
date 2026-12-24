import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

// An approval covers a command as the user saw it. A run without the user can
// write files in the same folder, so the same words could later start something
// else. This lists what the command names in that folder, with the content it had:
// the files, and the build file that decides what a named script or target does.
// It does not follow what those files load themselves.
const BUILD_FILES = ['package.json', 'Makefile', 'makefile', 'GNUmakefile'];

const inside = (root, path) => { const way = relative(root, path); return way !== '..' && !way.startsWith('../') && !isAbsolute(way); };

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** `[[path, sha256], …]`, sorted, for the files in `root` that `command` names. */
export async function commandInputs(command, root) {
  const words = String(command).split(/[\s'"`;|&<>()=]+/u).filter(Boolean);
  const kind = async path => { const info = await stat(path).catch(() => null); return info?.isFile() ? 'file' : info?.isDirectory() ? 'folder' : null; };
  // A later word can be relative to a folder that an earlier one names.
  const folders = new Set([resolve(root)]);
  for (const word of words) for (const folder of [...folders]) {
    const path = resolve(folder, word);
    if (inside(root, path) && await kind(path) === 'folder') folders.add(path);
  }
  const files = new Set();
  for (const folder of folders) {
    for (const path of [...words.map(word => resolve(folder, word)), ...BUILD_FILES.map(name => join(folder, name))]) {
      if (inside(root, path) && await kind(path) === 'file') files.add(path);
    }
  }
  return Promise.all([...files].sort().map(async path => [relative(root, path), await digest(path)]));
}
