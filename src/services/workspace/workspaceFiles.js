import { closeSync, fstatSync, lstatSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { isPublicationStage, publishFile } from '../../safety/atomicPublication.js';
import { C, openParentDirFd, _raw as dirfd } from '../../safety/dirfdOps.js';
import { workspaceError } from './workspacePolicy.js';
// ─── Workspace file service ──────────────────────────────────────────────────
// Path sanitation + safe read/write/list helpers for a project's workspace
// directory. Every function that touches the filesystem goes through the
// path-escape guard in resolveWorkspaceFilePath — callers cannot reach
// outside the workspace root even with `..` segments.
//
// This module owns:
//   - resolveWorkspaceFilePath(rootPath, relativePath) — throws if the
//     resolved path escapes rootPath; used by every file operation below
//   - extensionToLanguage(filePath) — file extension → highlight token for
//     the UI code viewer
//   - readWorkspaceFile(rootPath, relativeFilePath) — reads the file,
//     returns a preview object; handles binary detection (NUL byte sniff)
//     and truncation past MAX_FILE_PREVIEW_CHARS
//   - writeWorkspaceFile(rootPath, relativeFilePath, content, fileVersion) — mkdir -p
//     parent + write + re-read for the caller's UI refresh
//   - listWorkspaceEntries(rootPath) — depth-2 file tree with ignored dirs
//     (.git, node_modules, etc.) and capped at MAX_TREE_ENTRIES /
//     MAX_WORKSPACE_INDEXED_FILES
//
// Extracted from desktopStore.js in the Phase 7a refactor (see
// _refactor-backup/REFACTOR_PLAN.md). Guarded writes use the same native
// descriptor primitives as the file tools.

import { readdir, realpath } from 'node:fs/promises';
import { invalidateWorkspaceTree } from './workspaceTreeCache.js';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
} from 'node:path';

const MAX_TREE_ENTRIES = 160;
const MAX_WORKSPACE_INDEXED_FILES = 4000;
const MAX_FILE_PREVIEW_CHARS = 18000;

const IGNORED_DIR_NAMES = new Set([
  '.git',
  '.tmp',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.vite',
  'Melo.app',
]);

/**
 * Resolve a relative path under rootPath, throwing if the result escapes
 * the workspace (defence against ../ traversal).
 */
function resolveWorkspaceFilePath(rootPath, relativePathValue) {
  const candidate = resolve(rootPath, relativePathValue || '.');
  const rel = relative(rootPath, candidate);

  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    throw new Error('File path escapes the workspace root.');
  }

  return candidate;
}

function extensionToLanguage(filePath) {
  const ext = extname(filePath).replace(/^\./, '').toLowerCase();
  switch (ext) {
    case 'js':
    case 'mjs':
    case 'cjs':
      return 'javascript';
    case 'ts':
    case 'tsx':
      return 'typescript';
    case 'jsx':
      return 'jsx';
    case 'json':
      return 'json';
    case 'md':
      return 'markdown';
    case 'css':
      return 'css';
    case 'html':
      return 'html';
    case 'swift':
      return 'swift';
    case 'sh':
      return 'bash';
    case 'yml':
    case 'yaml':
      return 'yaml';
    case 'py':
      return 'python';
    default:
      return ext || 'text';
  }
}

export function exactWorkspacePath(path, message='File path is required.') {
  if (typeof path !== 'string' || !path.trim()) throw new Error(message);
  if (isAbsolute(path) || path.includes('\0') || !path.isWellFormed() ||
      path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('File path escapes the workspace root or is ambiguous.');
  }
  return path;
}

function editVersion(target,raw) {
  return createHash('sha256').update(JSON.stringify(['workspace-edit-v1',target])).update(raw).digest('hex');
}

// Keep the bounded read, decoding and token decision together. An invalid
// UTF-8 byte must not turn into replacement text in a later whole-file save.
function preview(target,filePath,fd) {
  const before = fstatSync(fd,{bigint:true});
  if (version(before,false)!==target.file) throw changedTarget();
  const size = Number(before.size);
  const raw = Buffer.allocUnsafe(Math.min(size,MAX_FILE_PREVIEW_CHARS*4));
  for (let offset=0;offset<raw.length;) {
    const n = readSync(fd,raw,offset,raw.length-offset,offset);
    if (!n) throw changedTarget();
    offset+=n;
  }
  if (version(fstatSync(fd,{bigint:true}),false)!==target.file) throw changedTarget();
  const isBinary = raw.includes(0) || (raw.length===size && !isUtf8(raw));
  const text = isBinary ? '[Binary file preview is not available.]' : raw.toString('utf8');
  const truncated = !isBinary && (text.length>MAX_FILE_PREVIEW_CHARS || raw.length!==size);
  return {
    path:filePath,name:basename(filePath),language:extensionToLanguage(filePath),
    size,isBinary,truncated,
    content:truncated ? text.slice(0,MAX_FILE_PREVIEW_CHARS)+'\n\n... [truncated]' : text,
    fileVersion:isBinary || truncated ? null : editVersion(target,raw),
  };
}

function readTarget(target,filePath) {
  if (!target.file) throw changedTarget();
  const parent = openParentDirFd(dirname(resolve(target.root,filePath)));
  let file;
  try {
    if (version(fstatSync(parent,{bigint:true}),true)!==(target.directories.at(-1)?.id || target.baseId)) throw changedTarget();
    file=dirfd.openat(parent,target.leaf,C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    return preview(target,filePath,file);
  } finally {
    if (file!=null) closeSync(file);
    closeSync(parent);
  }
}

export async function readWorkspaceFile(rootPath,relativeFilePath) {
  const path=exactWorkspacePath(relativeFilePath);
  const root=await realpath(rootPath);
  const absolutePath=resolveWorkspaceFilePath(root,path);
  const canonical=await realpath(absolutePath);
  if (canonical!==absolutePath) throw new Error('File path escapes the workspace root or follows an alias.');
  return readTarget(workspaceWriteTarget(root,path),path);
}

// Missing is a separate create precondition, never an implicit recreation of
// a deleted editor target. Do not issue a fresh token on behalf of a writer.
export function requireWorkspaceVersion(target,filePath,fileVersion) {
  if (!target.file && fileVersion === undefined) return;
  if (!target.file || !fileVersion || readTarget(target,filePath).fileVersion!==fileVersion) throw changedTarget();
}

function changedTarget() {
  return workspaceError('WORKSPACE_CHANGED','文件或工作目录已变化，请刷新文件并重新发起审批。');
}

function version(info, directory) {
  if (!info) return null;
  if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) throw changedTarget();
  const id = [info.dev,info.ino,info.birthtimeNs];
  // Unrelated edits to siblings change directory timestamps. Only bind
  // timestamps and length on the actual file, including same-length edits.
  if (!directory) id.push(info.size,info.mtimeNs,info.ctimeNs);
  return id.join(':');
}

// base is the canonical root or, for a lazily allocated chat, the canonical
// app home. A missing parent/file is a precondition, never an overwrite.
export function workspaceWriteTarget(root, filePath, base = root) {
  exactWorkspacePath(filePath);
  const path = resolveWorkspaceFilePath(root,filePath);
  const parts = relative(base,path).split('/');
  const leaf = parts.pop();
  if (path === root || !leaf || parts.includes('..')) throw changedTarget();
  const inspect = path => lstatSync(path,{bigint:true,throwIfNoEntry:false});
  const baseId = version(inspect(base),true);
  if (!baseId) throw changedTarget();
  let parent = base;
  const directories = parts.map(name => {
    parent = resolve(parent,name);
    return {name,id:version(inspect(parent),true)};
  });
  return {root,base,baseId,directories,leaf,file:version(inspect(path),false)};
}

// Materialize only approved missing ancestors. Bind the resulting parent
// and recheck the entire chain before exchanging the staged file.
function prepareParent(target,createMissing=true) {
  let parent = openParentDirFd(target.base);
  let path = target.base;
  try {
    if (version(fstatSync(parent,{bigint:true}),true) !== target.baseId) throw changedTarget();
    for (const {name,id} of target.directories) {
      if (!id && createMissing) dirfd.mkdirat(parent,name,0o700);
      const next = dirfd.openat(parent,name,C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
      closeSync(parent);
      parent = next;
      path = resolve(path,name);
      if (id && version(fstatSync(parent,{bigint:true}),true)!==id) throw changedTarget();
    }
    return {path,id:version(fstatSync(parent,{bigint:true}),true)};
  } finally { closeSync(parent); }
}

export function writeBoundWorkspaceFile(target,content,fileVersion) {
  try {
    if (target.file ? !fileVersion : fileVersion!==undefined) throw changedTarget();
    if (typeof content!=='string' || !content.isWellFormed()) throw new Error('File content must be UTF-8 text.');
    const bytes=Buffer.from(content,'utf8');
    const parent=prepareParent(target);
    const path=resolve(parent.path,target.leaf);
    const filePath=relative(target.root,path);
    const expected=lstatSync(path,{bigint:true,throwIfNoEntry:false}) ?? null;
    if (version(expected,false)!==target.file) throw changedTarget();
    const current=publishFile({
      parentPath:parent.path,leaf:target.leaf,bytes,expected,
      checkParent(fd) {
        if (version(fstatSync(fd,{bigint:true}),true)!==parent.id ||
            prepareParent(target,false).id!==parent.id) throw changedTarget();
      },
      verifyOriginal(fd) {
        if (expected && preview(target,filePath,fd).fileVersion!==fileVersion) throw changedTarget();
      },
    });
    invalidateWorkspaceTree(target.root);
    return target.file && content.length<=MAX_FILE_PREVIEW_CHARS && !bytes.includes(0)
      ? editVersion({...target,file:version(current,false)},bytes) : null;
  } catch (error) {
    if (['EEXIST','ENOENT','ELOOP','ENOTDIR','EISDIR','ESTALE'].includes(error.code)) throw changedTarget();
    throw error;
  }
}

export async function writeWorkspaceFile(rootPath,relativeFilePath,content,fileVersion) {
  const root=await realpath(rootPath);
  const target=workspaceWriteTarget(root,relativeFilePath);
  requireWorkspaceVersion(target,relativeFilePath,fileVersion);
  writeBoundWorkspaceFile(target,content,fileVersion);
  return readWorkspaceFile(root,relativeFilePath);
}

export async function listWorkspaceEntries(rootPath) {
  const entries = [];
  const filePaths = [];

  async function walk(relativeDir, depth) {
    const absoluteDir = resolveWorkspaceFilePath(rootPath, relativeDir);
    const dirEntries = await readdir(absoluteDir, { withFileTypes: true });
    dirEntries.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }));

    for (const entry of dirEntries) {
      if (entry.name === '.DS_Store' || isPublicationStage(entry.name)) {
        continue;
      }

      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory() && IGNORED_DIR_NAMES.has(entry.name)) {
        continue;
      }

      if (entries.length < MAX_TREE_ENTRIES) {
        entries.push({
          id: relativePath,
          path: relativePath,
          name: entry.name,
          type: entry.isDirectory() ? 'directory' : 'file',
          depth,
          language: entry.isDirectory() ? null : extensionToLanguage(relativePath),
        });
      }

      if (entry.isDirectory()) {
        if (depth >= 2) {
          continue;
        }

        await walk(relativePath, depth + 1);
      } else if (filePaths.length < MAX_WORKSPACE_INDEXED_FILES) {
        filePaths.push(relativePath);
      }
    }
  }

  await walk('', 0);
  return { entries, filePaths };
}
