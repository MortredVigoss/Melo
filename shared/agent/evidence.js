// A delivery must retain the whole observation ledger, not only the last page.
// Bodies go first to verified reads (ok + executed): those carry the facts the
// answer may cite. Failed or unexecuted rows keep id, provenance and read state
// with a short body. Identical bodies at one URL share space; distinct page
// portions retain their evidence even when they have the same URL. Bodies remain untrusted evidence. (2026-11-04: the fair split used to
// give every row chars / N, so thirty observations left each verified page
// with ~800 chars of navigation and the delivery called the facts unverified.)
const SHORT_BODY = 160;
const MAX_BODY = 4000;
// How much of the ledger a limit delivery is written from, and how much its check reads. The check used to
// get half, so a fact the writer took from the second half of a page came back as "unverified".
export const DELIVERY_EVIDENCE_CHARS = 48000;
export function deliveryEvidence(observations = [], chars = 24000) {
  const rows = Array.isArray(observations) ? observations : [];
  const bodies = rows.map(row => String(row.text || row.output || ''));
  const verified = rows.map(row => row.ok === true && row.executed === true);
  const duplicateBodies = new Set();
  const primary = rows.map((row, index) => {
    if (!verified[index]) return false;
    // The same URL can carry different offset windows or revised contents.
    // Only identical bodies are duplicates, never independent page portions.
    if (!row.url) return true;
    const key = JSON.stringify([row.url, bodies[index]]);
    if (duplicateBodies.has(key)) return false;
    duplicateBodies.add(key);
    return true;
  });
  const primaryCount = primary.filter(Boolean).length;
  const short = Math.max(24, Math.min(SHORT_BODY, Math.floor(chars / Math.max(1, rows.length))));
  const reserved = (rows.length - primaryCount) * short;
  const allowance = primaryCount ? Math.max(short, Math.min(MAX_BODY, Math.floor((chars - reserved) / primaryCount))) : short;
  return rows.map((row, index) => {
    const raw = bodies[index];
    const limit = primary[index] ? allowance : short;
    return { id: row.id, name: row.name, type: row.type, effect: row.effect, binding: row.binding,
      ok: row.ok === true, executed: row.executed === true, url: row.url,
      reading: row.reading, text: raw.slice(0, limit), truncated: row.truncated === true || raw.length > limit };
  });
}

// The checker and the final receipt must agree on which observations can
// support a requirement. A prerequisite read may accompany an effect receipt,
// but it cannot stand in for one. A native finish needs the current goal
// and the other device steps, checked together in goalEffectIds.
export function supportsRequirement(row, kind) {
  if (!row || typeof row.id !== 'string' || !row.id.trim() || row.type === 'handoff' ||
      row.ok !== true || row.executed !== true || ['snippet','unread','unknown','metadata','blocked','unavailable'].includes(row.reading)) return false;
  if (kind !== 'external_effect') return true;
  return row.type === 'tool' && row.nativeAction !== 'finish' && row.effect === 'write';
}

// Keep only the actual resource identifiers of successful calls. Never
// infer destinations from the assistant's prose or a tool's output text.
const fileOperations = new Map([
  ['file_write','write'], ['file_edit','edit'], ['file_delete','delete'],
  ['file_move','move'], ['file_mkdir','mkdir'], ['file_restore','restore'],
  ['xlsx','write'], ['pdf','write'], ['candidate_write','write'], ['candidate_edit','edit'],
]);
function resourcePath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024 || /[\0\r\n]|:\/\//u.test(value)) return null;
  return value.replace(/^(?:\.\/)+/u,'').normalize('NFC');
}
export function effectBinding(name, args) {
  const operation = name === 'candidate_write' && args?.remove === true ? 'delete' : fileOperations.get(name);
  if (!operation) return undefined;
  if (operation === 'move') return { operation, source: resourcePath(args?.src), target: resourcePath(args?.dst) };
  return { operation, target: resourcePath(args?.path) };
}

// Recognize explicit file operands, keeping the full directory and case.
// Quoted paths may include spaces. Source files from an earlier read are
// outside the write clause. Do not treat an arbitrary URL as a local path.
const actions = [
  ['write', /创建|新建|写入|生成|另存为|保存|导出|\b(?:create|write|save|export|generate)(?:d|s)?\b/iu],
  ['edit', /编辑|修改|更新|更改|\b(?:edit(?:s|ed)?|modify|modified|update[ds]?|changed?)\b/iu],
  ['delete', /删除|移除|\b(?:delete|remove)(?:d|s)?\b/iu],
  ['move', /移动|重命名|\b(?:move|rename)(?:d|s)?\b/iu],
  ['restore', /还原|恢复|\brestore(?:d|s)?\b/iu],
  ['send', /发送|发给|上传|\b(?:send|sent|upload|email)\b/iu],
  // Commands and source reads introduce inputs, not additional destinations.
  ['input', /读取|查看|参考|打开|执行|运行|验证|\b(?:read|open|inspect|run|execute|verify|test)\b/iu],
];
// An action word inside a file name (e.g. edit.txt) is an operand.
const actionWords = new RegExp('(?<![./_-])(' + actions.map(([,pattern]) => pattern.source).join('|') + ')(?![./_-])','iu');
function requestedFiles(text) {
  const requests = [];
  let operation;
  const parts = String(text || '').split(actionWords);
  for (let i = 0; i < parts.length; i += 2) {
    if (i) operation = actions.find(([,pattern])=>pattern.test(parts[i-1]))?.[0];
    if (operation === 'input') continue;
    const body = parts[i].replace(/https?:\/\/[^\s，。；]+/giu,' ');
    const directory = /文件夹|目录|\b(?:folder|directory)\b/iu.test(body);
    const paths = [];
    const unquoted = body.replace(/["“'\x60「]([^"”'\x60」\n]{1,1024})["”'\x60」]/gu, (_,name) => {
      if (/[./]/u.test(name) || directory || /文件|\bfiles?\b/iu.test(body)) paths.push(resourcePath(name));
      return ' ';
    });
    const names = unquoted.replace(/文件夹|文件|目录|以及|和|与|并且|分别|路径|到|为|至|[。！？]/gu,' ');
    for (const match of names.matchAll(/(?:^|[\s,，、;；:：()（）])((?:\.{0,2}\/|~\/)?[\p{L}\p{N}_@+./-]{1,1024}\.[a-z0-9_-]{1,24})(?=$|[^\w./-]|\.(?:\s|$))/giu)) {
      paths.push(resourcePath(match[1]));
    }
    // A file can be named without an extension. Only infer an operand
    // here when a file/directory label is followed by a literal name.
    if (!paths.length) {
      const label = /(?:文件夹|文件|目录|\b(?:files?|directory|folder)\b)\s*(?:[:：]\s*)?([A-Za-z0-9_./-]+(?:\s*(?:和|与|、|,|\band\b)\s*[A-Za-z0-9_./-]+)*)/iu.exec(unquoted);
      if (label) paths.push(...label[1].split(/\s*(?:和|与|、|,|\band\b)\s*/iu).map(resourcePath));
    }
    if (paths.length) requests.push({ operation: directory && operation === 'write' ? 'mkdir' : operation, paths });
    else if (operation === 'send' && requests.length && !requests.at(-1).operation) requests.at(-1).operation = 'send';
  }
  return requests;
}

function covers(requests, receipts) {
  return requests.every(({operation,paths})=>{
    if (operation === 'move' && paths.length === 2) {
      return receipts.some(row => row.binding?.operation === 'move' &&
        paths[0] && paths[0] === row.binding.source && paths[1] && paths[1] === row.binding.target);
    }
    return paths.every(path => path && receipts.some(row => row.binding?.target === path &&
      (!operation || row.binding.operation === operation)));
  });
}

// Both the model's verdict and the host's final receipt must meet the
// same coverage condition. Missing requirements can still request work.
export function effectsCovered(requirements, eligible, observations, completeGoal = '') {
  const byId = new Map(observations.map(row => [row.id,row]));
  const cited = new Set();
  const unbound = new Map();
  for (const row of requirements) {
    if (row.kind !== 'external_effect' || row.status !== 'met') continue;
    const proofs = (row.evidenceIds || []).filter(id => eligible.has(id)).map(id => byId.get(id));
    if (!proofs.length) return false;
    const requests = requestedFiles(row.text);
    if (!covers(requests,proofs)) return false;
    if (!requests.length) {
      const operation = actions.find(([key,pattern]) => key !== 'input' && pattern.test(row.text))?.[0];
      const match = proofs.find(proof => (!proof.binding || !operation || proof.binding.operation === operation) &&
        (!unbound.has(proof.id) || unbound.get(proof.id) === row.text));
      if (!match) return false;
      unbound.set(match.id,row.text);
    }
    for (const proof of proofs) cited.add(proof);
  }
  if (!completeGoal) return true;
  // A checker may omit the second file from its requirement list.
  const explicit = requestedFiles(completeGoal).filter(request => request.operation);
  return covers(explicit,[...cited]);
}
