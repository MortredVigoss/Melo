// This module also runs from an immutable Git blob inside the development container.
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const ignored = new Set(['node_modules', '.git', '.tmp', 'dist', 'build']);
const hash = value => createHash('sha256').update(value).digest('hex');
function integer(value, fallback, min, max) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid page or range');
  return value;
}
export async function containedFile(root, path, { writing = false } = {}) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || /[\\\0]/.test(path)) throw new Error('Use a relative candidate path');
  let current = await realpath(root);
  if (!writing) path = path.replace(/\/+$/, '');
  if (path === '.' && !writing) return current;
  const parts = path.split('/');
  if (parts.some(p => !p || p === '..' || p === '.' || p.toLowerCase() === '.git')) throw new Error('Invalid candidate path');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const info = await lstat(current).catch(error => { if (writing && error.code === 'ENOENT') return null; throw error; });
    if (info?.isSymbolicLink()) throw new Error('Symbolic links are not supported');
    if (!info && index < parts.length - 1) await mkdir(current, { mode: 0o700 });
  }
  return current;
}
async function textFile(file) {
  if (!(await lstat(file)).isFile()) throw new Error('Expected a regular candidate file');
  const stream = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await stream.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Use the container command for a binary or larger source file');
    const bytes = await stream.readFile();
    if (bytes.includes(0)) throw new Error('Expected a UTF-8 source file');
    return { hash: hash(bytes), content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), mode: stat.mode & 0o777 };
  } finally { await stream.close(); }
}
export async function candidateFileOperation(workspace, operation, args) {
  const { path } = args;
  if (!['read', 'write', 'edit'].includes(operation)) throw new Error('Unknown file operation');
  const file = await containedFile(workspace, path, { writing: operation !== 'read' });
  if (operation === 'read') {
    if ((await lstat(file)).isDirectory()) {
      const offset = integer(args.offset, 0, 0, Number.MAX_SAFE_INTEGER), limit = integer(args.limit, 60, 1, 200);
      if (args.query !== undefined) {
        if (typeof args.query !== 'string' || !args.query || args.query.length > 256) throw new Error('Provide a literal filename to find');
        const entries = [];
        let seen = 0, matched = 0;
        async function visit(dir, prefix) {
          const siblings = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
          for (const entry of siblings) {
            if (ignored.has(entry.name) || entry.isSymbolicLink()) continue;
            if (++seen > 100000) throw new Error('Narrow the search to a subdirectory');
            const child = prefix + entry.name;
            if (entry.isDirectory()) await visit(join(dir, entry.name), child + '/');
            else if (entry.isFile() && entry.name.includes(args.query) && matched++ >= offset) entries.push(child);
            if (entries.length > limit) return;
          }
        }
        await visit(file, path === '.' ? '' : path.replace(/\/+$/, '') + '/');
        return { path, nextOffset: entries.length > limit ? offset + limit : null, entries: entries.slice(0, limit) };
      }
      const entries = (await readdir(file, { withFileTypes: true })).filter(e => !ignored.has(e.name) && (e.isFile() || e.isDirectory()))
        .map(e => e.name + (e.isDirectory() ? '/' : '')).sort();
      return { path, total: entries.length, nextOffset: offset + limit < entries.length ? offset + limit : null, entries: entries.slice(offset, offset + limit) };
    }
    const { hash, content } = await textFile(file);
    if (args.startLine !== undefined || args.lineCount !== undefined) {
      const lines = content.match(/[^\n]*\n|[^\n]+$/g) || [];
      const start = integer(args.startLine, 1, 1, Math.max(1, lines.length)) - 1;
      const end = start + integer(args.lineCount, 80, 1, 1000);
      const page = lines.slice(start, end).join('');
      if (page.length > 100000) throw new Error('Use an offset/limit page for long lines');
      return { path, hash, nextLine: end < lines.length ? end + 1 : null, content: page };
    }
    const offset = integer(args.offset, 0, 0, content.length), limit = integer(args.limit, 4000, 1, 100000);
    return { path, hash, nextOffset: offset + limit < content.length ? offset + limit : null, content: content.slice(offset, offset + limit) };
  }
  const old = await textFile(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if ((old?.hash ?? 'missing') !== args.expectedHash) throw new Error('File changed; read it again before editing');
  if (operation === 'write' && args.remove === true) { await unlink(file); return { path, hash: null }; }
  let next = args.content;
  if (operation === 'edit') {
    if (!old || typeof args.before !== 'string' || !args.before || typeof args.after !== 'string') throw new Error('An exact block and its replacement are required');
    const start = old.content.indexOf(args.before);
    if (start < 0 || old.content.indexOf(args.before, start + 1) >= 0) throw new Error('Select a unique matching block');
    next = old.content.slice(0, start) + args.after + old.content.slice(start + args.before.length);
  }
  if (typeof next !== 'string' || Buffer.byteLength(next) > 4 * 1024 * 1024) throw new Error('Invalid file content');
  const temporary = file + '.' + randomUUID() + '.tmp';
  const output = await open(temporary, 'wx', old ? 0o600 : 0o644);
  try {
    try {
      await output.writeFile(next);
      // Creation applies the process umask. Restore an existing file's exact
      // permission bits on our own descriptor, never on a path after rename.
      if (old) await output.chmod(old.mode);
    } finally { await output.close(); }
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  return { path, hash: hash(next) };
}
