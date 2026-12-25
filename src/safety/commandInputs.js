import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { commandRoles } from './commandOutputs.js';

// An approval covers a command as the user saw it. A run without the user can
// write files in the same folder, so the same words could later start something
// else. This lists what the command names in that folder, with the content it had:
// the files, and the build file that decides what a named script or target does.
// It does not follow what those files load themselves.
//
// A file that the command only writes is left out, or its own output would stop
// it the next time. When that is not certain, the file stays in the list.
const BUILD_FILES = ['package.json', 'Makefile', 'makefile', 'GNUmakefile'];
// A program can load these by a name without the ending, or because they lie in the folder.
const CODE = new Set(['.sh', '.bash', '.zsh', '.command', '.py', '.pth', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.rb', '.pl', '.pm', '.php', '.lua', '.r', '.jl', '.swift', '.go', '.rs', '.c', '.h', '.cpp', '.java', '.kt', '.applescript', '.scpt', '.awk', '.sed', '.mk', '.cmake', '.gradle', '.sql', '.so', '.dylib', '.node', '.jar', '.wasm']);

const inside = (root, path) => { const way = relative(root, path); return way !== '..' && !way.startsWith('../') && !isAbsolute(way); };
const pieces = text => text.split(/[\s'"`;|&<>()=]+/u).filter(Boolean);

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function mentions(path, name) {
  const wanted = name.toLowerCase();
  let tail = '';
  for await (const chunk of createReadStream(path, 'utf8')) {
    const text = tail + chunk.toLowerCase();
    if (text.includes(wanted)) return true;
    tail = text.slice(-wanted.length);
  }
  return false;
}

/** `[[path, sha256], …]`, sorted, for the files in `root` that `command` names and does not only write. */
export async function commandInputs(command, root) {
  const roles = commandRoles(String(command));
  const split = words => words.flatMap(word => [word, ...pieces(word)]);
  const reads = roles ? split(roles.reads) : pieces(String(command));
  const enters = roles ? split(roles.enters) : [], writes = roles ? roles.writes : [];
  const words = [...reads, ...enters];
  const kind = async path => { const info = await stat(path).catch(() => null); return info?.isFile() ? 'file' : info?.isDirectory() ? 'folder' : null; };
  // A later word can be relative to a folder that an earlier one names.
  const folders = new Set([resolve(root)]), readFolders = new Set();
  for (const word of words) for (const folder of [...folders]) {
    const path = resolve(folder, word);
    if (!inside(root, path) || await kind(path) !== 'folder') continue;
    folders.add(path);
    if (reads.includes(word)) readFolders.add(path);
  }
  const files = new Set();
  for (const folder of folders) {
    for (const path of [...words.map(word => resolve(folder, word)), ...BUILD_FILES.map(name => join(folder, name))]) {
      if (inside(root, path) && await kind(path) === 'file') files.add(path);
    }
  }
  const named = [...files];
  async function onlyWritten(path) {
    const own = await lstat(path);
    // Another name for a file, or something that could be started or loaded.
    if (!own.isFile() || own.nlink > 1 || own.mode & 0o111 || CODE.has(extname(path).toLowerCase())) return false;
    if ([...readFolders].some(folder => inside(folder, path))) return false;
    for (const file of named) if (await mentions(file, basename(path))) return false;
    return true;
  }
  for (const folder of folders) for (const word of writes) {
    const path = resolve(folder, word);
    if (inside(root, path) && !files.has(path) && await kind(path) === 'file' && !await onlyWritten(path)) files.add(path);
  }
  return Promise.all([...files].sort().map(async path => [relative(root, path), await digest(path)]));
}
