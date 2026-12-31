import { publishesFile } from '../batchPlan.js';
import {missingWorkspaceResult} from '../workspace.js';
import {fileTransaction, refused, validText} from '../../safety/fileTransaction.js';

let _postCommitHookForTests = null;
export function _setPostCommitHookForTests(hook) {
  _postCommitHookForTests = typeof hook === 'function' ? hook : null;
}

// The lines that change, without the equal ones before and after them. All of the
// new text is there, because that is what the user approves. The old text can be a
// file of any size and is still on disk; `hidden` counts what is left out of it.
const MAX_OLD_CHARS = 20_000;
export function buildDiffPreview(oldText, newText) {
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const shorter = Math.min(oldLines.length, newLines.length);
  let head = 0, tail = 0;
  while (head < shorter && oldLines[head] === newLines[head]) head++;
  while (tail < shorter - head && oldLines.at(-1 - tail) === newLines.at(-1 - tail)) tail++;
  const equal = count => count ? [`... (${count} unchanged lines)`] : [];
  const removed = oldLines.slice(head, oldLines.length - tail).join('\n');
  const text = [
    `--- old (${oldLines.length} lines, ${oldText.length} characters)`,
    `+++ new (${newLines.length} lines, ${newText.length} characters)`,
    ...equal(head),
    '--- BEGIN OLD ---', removed.slice(0, MAX_OLD_CHARS),
    '--- BEGIN NEW ---', ...newLines.slice(head, newLines.length - tail),
    ...equal(tail),
  ].join('\n');
  return { text, hidden: Math.max(0, removed.length - MAX_OLD_CHARS) };
}

export const fileWriteTool = {
  id: 'file_write',
  resourceAccess: publishesFile,
  name: 'File Write',
  description: 'Create or replace UTF-8 after approval. Parent must exist. Then reopens and verifies all bytes. This completes readback. Read again only for more content or an explicitly separate call. Use file_edit for append.',
  category: 'filesystem',
  requiresPermission: true,
  permissionGate: 'file-safety', // One operation-specific prompt; executor still enforces explicit deny rules.
  observesOwnLifecycle: true, // Nothing has run until the card is answered.
  isConcurrencySafe: false,
  // Self-description (tools/tool.js); see that file for the fallback tables.
  capability: 'writeFiles',
  needsWorkspace: true,
  uiModule: 'files',
  inputKeys: ['path'],
  previousWire: { keys: ['path', 'content'], added: ['expected_version'] },
  parametersSchema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      expected_version: { type: 'string', description: 'file_read version or "missing" for create only.' },
      content: { type: 'string' },
    },
    required: ['path', 'content'],
  },
  examples: [
    {
      path: 'src/utils/helpers.js',
      content: 'export function clamp(n, min, max) {\n  return Math.min(Math.max(n, min), max);\n}\n',
    },
  ],

  async run(args,context={}) {
    const missing=missingWorkspaceResult(context.workspacePath);
    if(missing)return missing;
    const input={...args};
    const {content}=input;
    if(!validText(content))return refused('INVALID_CONTENT','content must be valid UTF-8 text.');
    return fileTransaction(input,context,{
      afterApproval:_postCommitHookForTests,
      prepare(original,isCreate) {
        const diff=isCreate?null:buildDiffPreview(original,content);
        return {content,reason:isCreate?'create':'overwrite',diffPreview:diff?.text||null,diffHidden:diff?.hidden||0};
      },
    });
  },
};
