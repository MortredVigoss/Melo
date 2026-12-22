import { GOAL_REVIEW_LIMITS } from './goalReview.js';
import { AGENT_LOOP_CONTRACT } from './loopContract.js';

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
// and the other device steps, checked together in goalEvidence.
function supportsRequirement(row, kind) {
  if (!['tool','source'].includes(row.type) || row.ok !== true || row.executed !== true) return false;
  if ((row.type === 'source' || row.reading != null) && !['extracted','partial','provider'].includes(row.reading)) return false;
  if (row.binding?.targets?.length === 0) return false;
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
export function effectBinding(name, args, data = {}) {
  const operation = name === 'candidate_write' && args?.remove === true ? 'delete' : fileOperations.get(name);
  if (!operation) return undefined;
  if (name === 'file_delete' || name === 'file_restore') {
    const [applied, omitted] = name === 'file_delete' ? [data.removed,data.failed] : [data.restored,data.skipped];
    const paths = value => Array.isArray(value) ? value : [];
    const excluded = new Set(paths(omitted).map(item => resourcePath(item?.path)));
    const targets = [...new Set(paths(applied).map(resourcePath).filter(path => path && !excluded.has(path)))];
    return {operation, targets};
  }
  if (Array.isArray(data.fileTargets)) {
    const paths = values => [...new Set(values.map(resourcePath).filter(Boolean))];
    return {operation,targets:paths(data.fileTargets),
      ...(operation === 'move' ? {sources:paths(data.fileSources || [])} : {})};
  }
  if (operation === 'move') return { operation, source: resourcePath(args?.src), target: resourcePath(args?.dst) };
  return { operation, target: resourcePath(args?.path) };
}

// Recognize explicit file operands, keeping the full directory and case.
// Quoted paths may include spaces. Source files from an earlier read are
// outside the write clause. Do not treat an arbitrary URL as a local path.
const actions = [
  ['write', /创建|新建|写入|(?:写|建)(?=\s*(?:(?:[一二两三四五六七八九十几多\d]+个?)?(?:文件|目录)|\0|(?:[^\s，。；、]{1,128}\.\w+)))|生成|另存为|保存|导出|\b(?:create|write|save|export|generate)(?:d|s)?\b/iu],
  ['edit', /编辑|修改|更新|更改|改动|\b(?:edit(?:s|ed)?|modify|modified|update[ds]?|changed?)\b/iu],
  ['delete', /删除|移除|删掉|\b(?:delete|remove)(?:d|s)?\b/iu],
  ['move', /移动|重命名|\b(?:move|rename)(?:d|s)?\b/iu],
  ['restore', /还原|恢复|\brestore(?:d|s)?\b/iu],
  ['send', /发送|发给|上传|\b(?:send|sent|upload|email)\b/iu],
  // Commands and source reads introduce inputs, not additional destinations.
  ['input', /读取|查看|参考|打开|执行|运行|验证|\b(?:read|open|inspect|run|execute|verify|test)\b/iu],
];
// An action word inside a file name (e.g. edit.txt) is an operand.
const actionWords = new RegExp('(?<![./_-])(' + actions.map(([,pattern]) => pattern.source).join('|') + ')(?![./_-])','iu');
const quotedOperand = /(?:["“\x60「]|(?<![A-Za-z])')([^"”'\x60」\n]{1,1024})["”'\x60」]/gu;
const operand = /(?:^|[\s,，、;；:：()（）])((?:\.{0,2}\/|~\/)?[\p{L}\p{N}_@+./-]{0,1024}\.[a-z0-9_-]{1,24})(?=$|[^\w./-]|\.(?:\s|$))|\0(\d+)\0/giu;
// A slash path, a filename suffix or a structured identifier can anchor
// an extensionless list. Preserve case and require stronger evidence than
// a short acronym, ordinary word or sentence fragment in isolation.
const pathLike = /^(?:(?:~?\/|[\w@+.-]+\/)[\w@+./-]+|[A-Z][A-Z0-9]{4,}|[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)+|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]+|[A-Z][a-z]{3,}file)$/u;
const fileLabel = /文件夹|文件|目录|\b(?:files?|directory|folder)\b/iu;
const joinNames = /^\s*(?:和|跟|与|及|以及|、|[,，]|\band\b|[,，]\s*and\b)\s*$/iu;

// Resolve requested identities before looking at receipts. A bare identifier
// can stand alone as a direct file operand. Articles and prose require
// another file signal; names inside quoted file clauses remain opaque.
const bareIdentifier = /^(?=[A-Za-z0-9]*[a-z])[A-Za-z][A-Za-z0-9]*$/u;
const pronoun = /^(?:it|them|this|that|these|those)$/iu;

function fileOperands(body, quoted, directory, direct = false) {
  const named = name => pathLike.test(name) || (direct && bareIdentifier.test(name) && !pronoun.test(name));
  // Keep offsets to merge labelled lists with ordinary path matches in
  // source order. A bare name must be a file operand, not nearby prose.
  const names = body.split(/(?:[,，:：]\s*)?(?:文件)?内容(?:是|为|如下|[:：])|\bwith\s+(?:the\s+)?(?:content|text)\b/iu,1)[0].replace(/(?:^|\s)(?:把|将)|[。！？]|(?<=\.[a-z0-9_-]{1,24})(?:并且|到|为|至)|^(?:到|为|至)/giu,' ')
    .replace(/[.!?](?=\s|$)/gu,' ')
    .replace(/(?<=\.[a-z0-9_-]{1,24})(?:以及|和|与|跟)(?=[\p{L}\p{N}_./~-]|\0)/giu,'、')
    .replace(/(?<![./_-])(?:文件夹|文件|目录|分别叫|路径)(?![./_-])/gu,' 文件 ');
  const tokens = [];
  const first = names.search(/\S/u);
  // Tokenize the gaps only. Otherwise the ".md" in "dir/文件.md" would
  // count as a second destination and "and" would hide its left operand.
  function bareNames(from, until) {
    for (const match of names.slice(from,until).matchAll(/[A-Za-z0-9_@+./~-]{1,1024}/gu)) {
      const name = match[0];
      if (/^(?:and|or|to|files?|directory|folder|https?)$/iu.test(name)) continue;
      const start = from + match.index, end = start + name.length;
      const labelled = /(?:文件|\b(?:files?|directory|folder)\b)\s*[:：]?\s*$/iu.test(names.slice(Math.max(0,start-40),start));
      const boundary = /^\s*(?:$|[，,、。！？!?;；]|和|与|跟|以及|及|然后|接着|并|后再|\b(?:and|then|but)\b)/iu.test(names.slice(end,end+32));
      tokens.push({name,start,end,explicit:labelled || (start === first && named(name) && boundary),boundary});
    }
  }
  let offset = 0;
  for (const match of names.matchAll(operand)) {
    const name = match[1] || quoted[match[2]];
    const end = match.index + match[0].length;
    const start = match[1] ? end - name.length : match.index;
    bareNames(offset,start);
    const version = !!match[1] && /^v?\d+(?:\.\d+)+$/iu.test(name) && !fileLabel.test(body);
    const explicit = !version && (!!match[1] || /[./]/u.test(name) || directory || fileLabel.test(body) || named(name) || (direct && start === first));
    tokens.push({name,start,end,explicit,boundary:true});
    offset = end;
  }
  bareNames(offset,names.length);

  // A path anywhere in a coordinated list establishes its other operands.
  // A following instruction ("and explain the format") is not a bare name.
  const paths = [];
  for (let i=0; i<tokens.length;) {
    let end = i+1, anchored = tokens[i].explicit;
    while (end < tokens.length && joinNames.test(names.slice(tokens[end-1].end,tokens[end].start))) {
      anchored ||= tokens[end].explicit;
      end++;
    }
    if (anchored) for (let j=i; j<end; j++) {
      const token = tokens[j];
      if (token.explicit || (token.boundary && (j > i || token.start === first))) paths.push(resourcePath(token.name));
    }
    i = end;
  }
  return paths;
}

// The verbs above name file operations; an interpretation names kinds of effect.
// Creating a file and changing one are not told apart by the words of a request.
const EFFECTS_OF = Object.freeze({ write: ['write', 'edit'], mkdir: ['write'], edit: ['write', 'edit'], delete: ['delete'], move: ['move'], send: ['send'] });

/** The file operations a goal asks for or forbids. An interpretation takes out those the user only talks about. */
function goalFiles(goal, delivery) {
  const read = requestedFiles(goal).filter(request => request.operation);
  return delivery ? read.filter(({ operation, forbidden }) => forbidden || !EFFECTS_OF[operation] || EFFECTS_OF[operation].some(kind => delivery.kinds.includes(kind))) : read;
}

const negativeAction = /(?:不要|禁止|(?<![分识区特])别|不准|不许|请勿|不得(?!不)|无需|不用|勿|不允许|不需要)(?:再|去|尝试|直接|同时|擅自|\s)*$|\b(?:do not|don['’]t|never|without|must not|no need to)\s*$/iu;
const explaining = /(?:如何|怎样|怎么|讲解|介绍|解释|示例|举例|教程|方法|教我|请问)\s*(?:才能|可以|能|去)?\s*$|\b(?:how (?:do i|can i|to|would i)|explain how to|example of)\s*$/iu;

// An object in a new clause can precede its verb ("不要把 b.txt 删除").
// Bind it on that side of the clause boundary, never to the previous verb.
function frontedObject(body, quoted) {
  const clause = /(?:^|[，,。！？!?;；\n])([^，,。！？!?;；\n]+)$/u.exec(body);
  if (!clause) return;
  const tail = clause[1];
  const marker = /把|将/u.exec(tail);
  const forbidden = negativeAction.test(tail) || (marker && negativeAction.test(tail.slice(0,marker.index)));
  // Without 把 / 将, only move a target across an explicit separator.
  // "Create a.txt but do not delete b.txt" must keep the first operand.
  if (!marker && (!forbidden || clause[0] === tail)) return;
  const operand = marker ? tail.slice(marker.index + 1) : tail;
  const paths = fileOperands(operand, quoted, false, true);
  if (paths.length) return { paths, forbidden: Boolean(forbidden), start: marker ? body.length - tail.length + marker.index : clause.index };
}

const coordinated = /^\s*(?:或|或者|和|以及|、|\bor\b|\band\b|\bnor\b)\s*$/iu;
export function requestedFiles(text, allowBare = true) {
  const requests = [], quoted = [];
  // Keep literal paths opaque while recognizing verbs, including verbs
  // embedded in Chinese filenames and spaces in quoted paths.
  const parts = String(text || '').replace(/\0/gu,' ').replace(/https?:\/\/[^\s，。；]+/giu,' ')
    .replace(quotedOperand, (_,name) => '\0' + (quoted.push(name)-1) + '\0').split(actionWords);
  let previous, fronted;
  const prohibitions = [];
  for (let i = 0; i < parts.length; i += 2) {
    // Classify using the original suffix too. Short verbs can require a file operand.
    const operation = i ? actions.find(([,pattern])=>pattern.exec(parts[i-1] + parts[i])?.index === 0)?.[0] : undefined;
    const prefix = parts[i-2] || '';
    const object = fronted;
    fronted = i+1 < parts.length ? frontedObject(parts[i],quoted) : undefined;
    const body = fronted ? parts[i].slice(0,fronted.start) : parts[i];
    const forbidden = object?.forbidden || negativeAction.test(prefix) || prohibitions.length > 0;
    if (operation === 'input' || explaining.test(prefix)) {
      previous = undefined;
      prohibitions.length = 0;
      continue;
    }
    const directory = /文件夹|目录|\b(?:folder|directory)\b/iu.test(body);
    // A bare writing prompt may name a genre rather than an artifact.
    // Explicit file syntax, a coordinated list or an earlier file operation
    // disambiguates it. Moving binds an ordered source/destination pair.
    const composition = /^(?:write|generate|生成|写)$/iu.test(parts[i-1] || '');
    const direct = !!operation && operation !== 'send' && (fileLabel.test(body) || !!previous?.operation || (allowBare && !composition));
    const pair = operation === 'move' && !object && !/^\s*(?:it\b|它)/iu.test(body)
      ? /^(.+?)(?:\s+to\s+|\s+(?:为|到|至)\s+)(.+)$/iu.exec(body) : null;
    const paths = pair
      ? pair.slice(1).flatMap(side => fileOperands(side, quoted, directory, true))
      : operation === 'move' && object
        ? [...object.paths, ...fileOperands(body, quoted, directory, direct)]
        : object?.paths || fileOperands(body, quoted, directory, direct);
    if (operation === 'move' && !object && paths.length === 1 && previous?.paths.length === 1 &&
        !previous.forbidden && /^(?:\s*(?:它|it\b))?\s*(?:为|到|至|to\b)/iu.test(body)) {
      paths.unshift(previous.paths[0]);
    }
    // "Do not delete or edit b.txt" shares one object and a single denial.
    if (forbidden && operation && !paths.length && coordinated.test(body)) {
      prohibitions.push(operation);
      continue;
    }
    if (paths.length) {
      for (const op of prohibitions) requests.push({ operation:op, paths, forbidden:true });
      previous = { operation: directory && operation === 'write' ? 'mkdir' : operation, paths, forbidden };
      requests.push(previous);
    } else if (previous && operation) {
      // A trailing verb binds a preceding list. A second action on the
      // same object needs its own receipt, even when named only as "it".
      if (!previous.operation) { previous.operation = operation; previous.forbidden = forbidden; }
      else if (operation !== previous.operation && (operation === 'send' || /^(?:\s*(?:它|这些|该文件|这两个文件)|\s*(?:it|them|both)\b)/iu.test(body))) {
        previous = { operation, paths: previous.paths, forbidden };
        requests.push(previous);
      }
    }
    prohibitions.length = 0;
  }
  return requests;
}

function targetsOf(binding) {
  return binding?.targets ?? (binding?.target ? [binding.target] : []);
}
function sourcesOf(binding) {
  return binding?.sources ?? (binding?.source ? [binding.source] : []);
}

function covers(requests, receipts, executed, final = false) {
  const histories = new Map();
  const expect = (path,step) => {
    if (!histories.has(path)) histories.set(path,{steps:[],events:[]});
    histories.get(path).steps.push(step);
  };
  for (const {operation,paths,forbidden} of requests) {
    if (forbidden) {
      if (executed.some(({binding}) => binding.operation === operation &&
        [...targetsOf(binding), ...sourcesOf(binding)].some(path => paths.includes(path)))) return false;
      continue;
    }
    if (operation === 'move') {
      const [source,target] = paths;
      if (paths.length !== 2 || !source || !target) return false;
      const matches = ({binding}) => binding?.operation === 'move' &&
        sourcesOf(binding).includes(source) && targetsOf(binding).includes(target);
      if (!receipts.some(matches)) return false;
      expect(source,matches);
      expect(target,matches);
    } else {
      for (const path of paths) {
        const matches = ({binding}) => targetsOf(binding).includes(path) && (!operation || binding.operation === operation);
        if (!path || !receipts.some(matches)) return false;
        expect(path,matches);
      }
    }
  }
  // A single requirement may describe an intermediate step. Only the whole
  // goal constrains the order and final state of each resource. Walk those
  // histories backwards so a replacement cannot inherit a previous proof.
  if (final && histories.size) {
    const cited = new Set(receipts);
    for (const row of executed) {
      for (const path of new Set([...targetsOf(row.binding), ...sourcesOf(row.binding)])) {
        histories.get(path)?.events.push(row);
      }
    }
    for (const {steps,events} of histories.values()) {
      for (const matches of steps.reverse()) {
        let actual = events.pop();
        // In-place edits preserve the identity of an earlier creation.
        while (actual?.binding.operation === 'edit' && !matches(actual)) actual = events.pop();
        if (!actual || !cited.has(actual) || !matches(actual)) return false;
      }
    }
  }
  return true;
}

function effectsCovered(requirements, effects, executed, files) {
  // Check prohibitions against ALL executed effects, including applied
  // portions of failures. Positive goals require cited successful receipts.
  const cited = new Set();
  const unbound = new Map();
  for (const row of requirements) {
    if (row.kind !== 'external_effect' || row.status !== 'met') continue;
    const proofs = row.evidenceIds.map(id => effects.get(id)).filter(Boolean);
    if (!proofs.length) return false;
    // The user goal already binds all requested names independently of
    // execution. A reviewer's shorthand can omit a determiner. Do not
    // reinterpret an unlabelled noun as a new path on a non-file receipt.
    const requests = requestedFiles(row.text, proofs.some(proof => proof.binding));
    if (!covers(requests,proofs,executed)) return false;
    if (!requests.length) {
      const operation = actions.find(([key,pattern]) => key !== 'input' && pattern.test(row.text))?.[0];
      const match = proofs.find(proof => (!proof.binding || !operation || proof.binding.operation === operation) &&
        (!unbound.has(proof.id) || unbound.get(proof.id) === row.text));
      if (!match) return false;
      unbound.set(match.id,row.text);
    }
    for (const proof of proofs) cited.add(proof);
  }
  return covers(files,[...cited],executed,true);
}

export const MAX_REQUIREMENTS = GOAL_REVIEW_LIMITS.requirements;
export const externalRequirement = row => row.kind === 'external_fact' || row.kind === 'external_effect';
const usableId = id => typeof id === 'string' && id.length <= GOAL_REVIEW_LIMITS.id && !!id.trim();
const invalid = reason => ({supported:false,selfContained:false,reason,evidenceIds:[]});

// Build from the full host history first. The reviewer's bounded view may
// narrow the set it can cite but cannot hide a collision or undo a change.
export function observationLedger(goal, observations, visible, nativeProof, delivery = null) {
  const limit = AGENT_LOOP_CONTRACT.guardLimits.completionObservations;
  const rows = Array.isArray(observations) ? observations.slice(0,limit).filter(Boolean) : [];
  // A Host may bound its history before crossing the bridge. A clipped
  // excerpt (truncated) still has a receipt, an evicted event does not.
  const truncated = !Array.isArray(observations) || observations.length > limit ||
    rows.some(row => row.historyTruncated === true);
  const byId = new Map(), attempted = new Set(), facts = new Set(), effects = new Map();
  for (const row of rows) {
    if (usableId(row.id)) byId.set(row.id,byId.has(row.id) ? null : row);
  }
  const native = nativeProof(rows);
  for (const view of visible || rows) {
    const row = byId.get(view.id);
    if (!row || !String(view.text || view.output || '').trim()) continue;
    attempted.add(row.id);
    if (!supportsRequirement(row,'external_fact')) continue;
    facts.add(row.id);
    if (row === native || supportsRequirement(row,'external_effect')) effects.set(row.id,row);
  }
  const performed = rows.filter(row => row.ok === true && row.executed === true && row.binding?.targets?.length !== 0);
  const actions = rows.filter(row => row.type === 'tool' && row.effect === 'write');
  const applied = rows.filter(row => row.executed === true && row.binding &&
    (row.ok === true || row.binding.targets?.length));
  const files = goalFiles(goal, delivery);
  // The user asked for something to be done, and no tool has even tried. An attempt
  // that was refused or left uncertain must not be repeated because of this.
  // Looking at a screen can be all that was asked of a device.
  const unperformed = !!delivery?.requested.some(kind => !['operate_device', 'navigate'].includes(kind)) && !native &&
    !rows.some(row => row.type === 'tool' && row.effect !== 'read');
  const filesSatisfied = () => !truncated && covers(files,[...effects.values()],applied,true);

  // Interpret a model report and a serialized task with the same rules.
  // Invalid verdicts are distinct from valid reports of unfinished work.
  function assess(task) {
    if (truncated || task.goalTruncated || task.candidateTruncated) return invalid('GOAL_CHECK_TRUNCATED');
    if (task.deliveryCheck != null && task.deliveryCheck !== 'checked') return invalid('GOAL_CHECK_UNAVAILABLE');
    const delivery = task.decision === 'deliver';
    const complete = task.decision === 'complete';
    const items = delivery && task.requirements === undefined ? [] : task.requirements;
    if (!Array.isArray(items) || (!delivery && !items.length) || items.length > MAX_REQUIREMENTS ||
      items.some(row => !row || !['response','context','constraint','external_fact','external_effect'].includes(row.kind)))
      return invalid('GOAL_CHECK_INVALID');
    const requirements = [];
    for (const row of items) {
      const ids = row.evidenceIds === undefined ? [] : row.evidenceIds;
      const eligible = row.status === 'met' ? facts : attempted;
      if (typeof row.text !== 'string' || !row.text.trim() || row.text.length > 1200 ||
          !['met','missing','unavailable'].includes(row.status) || !Array.isArray(ids) ||
          ids.length > GOAL_REVIEW_LIMITS.evidence || ids.some(id => !usableId(id) || !eligible.has(id))) return invalid('GOAL_EVIDENCE_INVALID');
      requirements.push({text:row.text.trim(),kind:row.kind,status:row.status,evidenceIds:[...new Set(ids)]});
    }
    if (!effectsCovered(requirements,effects,applied,complete || delivery ? files : [])) return invalid('GOAL_EVIDENCE_INVALID');
    const evidenceIds = [...new Set(requirements.flatMap(row => row.evidenceIds))];
    const selfContained = (delivery || complete && task.reasonType === 'self_contained') &&
      !rows.length && !task.evidenceRequired && requirements.every(row =>
        !externalRequirement(row) && row.status === 'met' && !row.evidenceIds.length);
    const requiresProof = !['answer','feedback','clarification'].includes(task.turnKind) ||
      task.turnKind === 'answer' && (actions.length > 0 || task.research && task.evidenceRequired);
    const supported = complete && !selfContained &&
      requirements.every(row => row.status === 'met' && (!externalRequirement(row) || row.evidenceIds.length)) &&
      (!requiresProof || requirements.some(externalRequirement));
    return {requirements,evidenceIds,supported,selfContained};
  }
  return {rows,performed,unperformed,facts,truncated,assess,filesSatisfied,actions,requiresFiles:files.some(request => !request.forbidden)};
}
