import { publishesFile } from '../batchPlan.js';
import {missingWorkspaceResult} from '../workspace.js';
import {fileTransaction, describeText, refused, validText} from '../../safety/fileTransaction.js';

let _postCommitHookForTests = null;
export function _setPostCommitHookForTests(hook) {
  _postCommitHookForTests = typeof hook === 'function' ? hook : null;
}

function buildEditDiffPreview(oldString, newString, count, replaceAll) {
  const head = replaceAll
    ? `replace_all: ${count} occurrence(s)`
    : `replace: 1 occurrence (file contains ${count})`;
  const out = [`# ${head}`];
  out.push('--- old_string');
  out.push(oldString);
  out.push('+++ new_string');
  out.push(newString);
  return out.join('\n');
}

// A ranged edit replaces complete logical lines. A final delimiter is
// an attribute of the file, not another empty line. Preserve intentional
// blank lines, literal dollar sequences and the original line ending.
function prepareLines(original,args) {
  const {start_line:start,end_line:end,append,new_string:value}=args;
  if (!args.expected_version || args.old_string!=null || args.replace_all===true ||
      (append && (start!=null || end!=null || !value))) {
    return refused('INVALID_ARGS','Supply a full-read version and either an inclusive line range or append, without old_string.');
  }
  const {lines,lineEnding,endsWithNewline}=describeText(original);
  if (lineEnding==='mixed')return refused('MIXED_LINE_ENDINGS','Use an exact text edit to preserve mixed line endings.');
  if (!append && (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start<1 || end<start || end>lines.length))return refused('INVALID_RANGE','Choose complete existing lines, starting at line 1.');
  const delimiter=lineEnding==='CRLF'?'\r\n':lineEnding==='CR'?'\r':'\n';
  const added=describeText(value);
  const first=append?lines.length:start-1;
  const last=append?lines.length:end;
  const before=lines.slice(first,last).join(delimiter);
  const after=added.lines.join(delimiter);
  const all=lines.slice(0,first).concat(added.lines,lines.slice(last));
  const terminal=all.length && (endsWithNewline || (append && added.endsWithNewline));
  const content=all.join(delimiter)+(terminal?delimiter:'');
  const location=append?'Append after line '+lines.length:'Replace lines '+start+'–'+end;
  return {content,reason:location,before,after,
    diffPreview:location+'\n'+buildEditDiffPreview(before,after,1,false),
    details:{oldLines:last-first,newLines:added.lines.length,occurrencesReplaced:1}};
}

function prepareEdit(original,args) {
  const {old_string:before,new_string:after,replace_all:all=false}=args;
  if(args.append===true || args.start_line!=null || args.end_line!=null)return prepareLines(original,args);
  if(!validText(before) || !before)return refused('INVALID_ARGS','An exact non-empty old_string is required.');
  const pieces=original.split(before);
  const count=pieces.length-1;
  if(!count)return refused('NOT_FOUND','old_string not found. Check the exact text or use a versioned line range.');
  if(count>1 && !all)return refused('AMBIGUOUS','old_string appears '+count+' times. Select unique text, a line range, or replace_all.');
  // join treats the string literally, including $&, $1 and $$.
  return {content:pieces.join(after),before,after,reason:'edit '+count+'×',
    diffPreview:buildEditDiffPreview(before,after,count,all),
    details:{occurrencesReplaced:count,oldLines:before.split('\n').length,newLines:after.split('\n').length}};
}

export const fileEditTool = {
  id: 'file_edit',
  resourceAccess: publishesFile,
  name: 'File Edit',
  description: 'Edit UTF-8 after approval. Use exact old_string, or a full-read version with an inclusive line range or append. Then reopens and verifies all bytes. This completes readback. Read again only for more content or an explicitly separate call.',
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
  previousWire: { keys: ['path', 'old_string', 'new_string', 'replace_all'],
    added: ['expected_version', 'start_line', 'end_line', 'append'], requiredText: 'old_string' },
  parametersSchema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      expected_version: { type: 'string', description: 'Version from file_read.' },
      start_line: { type: 'integer', minimum: 1, description: '1-based.' },
      end_line: { type: 'integer', minimum: 1 },
      append: { type: 'boolean', description: 'Adds a line break if needed.' },
      old_string: { type: 'string' },
      new_string: {
        type: 'string',
        description: 'Empty deletes selected text.',
      },
      replace_all: {
        type: 'boolean',
        description: 'Default false requires one match.',
      },
    },
    required: ['path', 'new_string'],
  },
  examples: [
    {
      path: 'src/index.js',
      old_string: 'const foo = 1;',
      new_string: 'const foo = 2;',
    },
    {
      path: 'src/index.js',
      old_string: 'oldFunctionName',
      new_string: 'newFunctionName',
      replace_all: true,
    },
  ],

  async run(args,context={}) {
    const missing=missingWorkspaceResult(context.workspacePath);
    if(missing)return missing;
    const input={...args};
    if (!validText(input.new_string) || [input.append,input.replace_all].some(v=>v!=null && typeof v!=='boolean'))
      return refused('INVALID_ARGS','Expected UTF-8 replacement text and boolean options.');
    return fileTransaction(input,context,{edit:true,afterApproval:_postCommitHookForTests,prepare:original=>prepareEdit(original,input)});
  },
};
