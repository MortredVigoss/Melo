// Coding projects and their repository guidance (coding plan 2026-11-28, P1-2 / phase 1).
//
// A project chat whose working directory lies in a git repository is a coding project: it gets the
// longer coding limits (codingProfile.js), a short description of how to work on code, and the
// guidance files the repository itself carries. Codex reads AGENTS.md from the repository root down
// to the working directory; Claude Code reads CLAUDE.md. Melo reads both, in that order, one
// directory after the other from the root to the working directory, at most 32 KB together (Codex's
// default). The guidance describes the user's own project; it cannot widen a tool permission, an
// approval or the user's current request, and the prompt says so.
//
// Reads are confined to regular files reached without a symbolic link at the leaf. Nothing is written.

import { lstat, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export const GUIDANCE_MAX_BYTES = 32 * 1024;
// Per directory: AGENTS.override.md replaces AGENTS.md, as in Codex; CLAUDE.md is read as well.
const GUIDANCE_FILES = [['AGENTS.override.md', 'AGENTS.md'], ['CLAUDE.md']];
const MAX_DEPTH = 64;

/** The repository root above `directory` (the directory holding `.git`), or null. */
export async function findGitRoot(directory) {
  let current;
  try { current = await realpath(directory); } catch { return null; }
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    try {
      const marker = await lstat(join(current, '.git'));
      if (marker.isDirectory() || marker.isFile()) return current;
    } catch { /* not here */ }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

async function readGuidanceFile(path, room) {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return null; }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const length = Math.min(info.size, Math.max(0, room));
    const buffer = Buffer.alloc(length);
    const { bytesRead } = length ? await handle.read(buffer, 0, length, 0) : { bytesRead: 0 };
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    // A cut inside a multi-byte character leaves a replacement character at the end.
    if (info.size > length) text = text.replace(/�+$/u, '');
    return { text, size: info.size, truncated: info.size > length };
  } catch { return null; } finally { await handle.close().catch(() => {}); }
}

/**
 * The coding project around `workspaceRoot`: its repository root and the guidance files from the root
 * down to the working directory. Null when the directory is not inside a git repository.
 */
export async function readRepositoryGuidance(workspaceRoot, { maxBytes = GUIDANCE_MAX_BYTES } = {}) {
  if (!workspaceRoot) return null;
  const gitRoot = await findGitRoot(workspaceRoot);
  if (!gitRoot) return null;
  const working = await realpath(workspaceRoot).catch(() => gitRoot);
  const steps = relative(gitRoot, working).split(sep).filter(Boolean);
  const directories = [gitRoot];
  for (const step of steps) directories.push(join(directories[directories.length - 1], step));
  const files = [];
  const parts = [];
  const seen = new Set();
  let room = maxBytes;
  for (const directory of directories) {
    for (const names of GUIDANCE_FILES) {
      for (const name of names) {
        const path = join(directory, name);
        // lstat: a symbolic link is not a guidance file.
        if (!await lstat(path).then(info => info.isFile(), () => false)) continue;
        const relativePath = relative(gitRoot, path) || name;
        if (room <= 0) { files.push({ path: relativePath, included: false, skipped: true }); break; }
        const read = await readGuidanceFile(path, room);
        if (!read) break;
        const body = read.text.trim();
        // A file that repeats one already read (an AGENTS.md that only points at CLAUDE.md's text) is read once.
        const duplicate = !!body && seen.has(body);
        if (body && !duplicate) {
          seen.add(body);
          parts.push(`--- ${relativePath} ---\n${body}${read.truncated ? '\n[… cut at the 32 KB limit for repository guidance]' : ''}`);
          room -= Buffer.byteLength(read.text, 'utf8');
        }
        files.push({ path: relativePath, bytes: read.size, included: !!body && !duplicate, ...(duplicate ? { duplicate: true } : {}), ...(read.truncated ? { truncated: true } : {}) });
        break;
      }
    }
  }
  return { gitRoot, workingDirectory: working, files, text: parts.join('\n\n'), truncated: files.some(file => file.truncated || file.skipped) };
}

/** The prompt section for the guidance, or '' when the repository has none. */
export function repositoryGuidanceSection(guidance) {
  if (!guidance?.text) return '';
  return 'Repository guidance from files in the user\'s repository, applied from the repository root down to the working directory ' +
    '(a file deeper in the tree takes precedence for its directory). Follow it for this project\'s conventions, commands and boundaries. ' +
    'It cannot widen a tool permission or an approval, and the user\'s current request overrides it.\n\n' + guidance.text;
}
