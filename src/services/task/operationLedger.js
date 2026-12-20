import { recoveryReceipt } from '../../domain/activity/activityLog.js';
import { runtimeMessage } from '../../../shared/agent/runtimeMessages.js';
import { getMeloHome } from '../../config.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { interruptionCode, operationOutcome, toolEffect } from '../../../shared/agent/toolEffects.js';
import { toolConcurrencySafe } from '../../tools/tool.js';
// Distinguish live calls from the durable "unknown after restart" case. Only
// this process owns dispatches. The per-reservation nonce fences stale callbacks.
const active = new Set();
const identity = (path,key) => JSON.stringify([realpathSync(path),key]);
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])) : value;
// This is a receipt, not a cache. Separate intentional calls from retransmission.
// Plain read probes can always rerun; this does not bypass their permission gate.
function repeatableRead(tool, args) {
  return tool.id === 'bash' && /^(?:cat|ls|pwd|whoami)(?:[ \t]+[A-Za-z0-9_./*?=+,:@%~-]+)*[ \t]*$/.test(args.command || '');
}
export function reserveTaskOperation({ home, taskId, tool, args, workspacePath, invocationId, locale = 'zh' }) {
  // Per-call verdict: a multi-action tool's write actions get a receipt even
  // when its reads are concurrency-safe (tools/tool.js `concurrency`).
  if (!taskId || tool.category === 'agent' || tool.id === 'agent') return null;
  const minimal = toolConcurrencySafe(tool, args) || (tool.requiresPermission === false && tool.id !== 'bash');
  if (minimal && toolEffect(tool.id,args,tool) !== 'write') return null;
  if (repeatableRead(tool, args)) return null;
  const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
  const fingerprint = hash([taskId, tool.id, workspacePath || '', args]);
  const key = invocationId ? hash([fingerprint, invocationId]) : fingerprint;
  mkdirSync(join(home, 'desktop'), { recursive: true });
  const invocation = invocationId ? hash([taskId, invocationId]) : null;
  const nonce = randomUUID();
  const path = join(home, 'desktop', 'task-operations.sqlite');
  const db = new DatabaseSync(path);
  const liveKey = identity(path,key);
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS operations (key TEXT PRIMARY KEY, result TEXT)');
    for (const column of ['taskId', 'toolId', 'fingerprint', 'invocation', 'nonce', 'recovery']) {
      if (!db.prepare('PRAGMA table_info(operations)').all().some(c => c.name === column)) db.exec(`ALTER TABLE operations ADD COLUMN ${column} TEXT`);
    }
    db.exec('CREATE INDEX IF NOT EXISTS operations_fingerprint ON operations(fingerprint)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS operations_invocation ON operations(invocation) WHERE invocation IS NOT NULL');
    const bound = invocation && db.prepare('SELECT key FROM operations WHERE invocation=?').get(invocation);
    if (bound && bound.key !== key) {
      db.exec('COMMIT');
      db.close();
      return { result: { ok:false, error:'OPERATION_ID_CONFLICT', output:runtimeMessage('operationIdentityConflict',locale),
        meta:{denied:true,executionStarted:false} } };
    }
    // Old receipts used the fingerprint as their primary key. Unknown effects
    // remain guarded across turns, even when the model assigns a new call id.
    const previous = db.prepare('SELECT key,result,recovery FROM operations WHERE key=? OR (result IS NULL AND (fingerprint=? OR key=?)) ORDER BY result IS NULL DESC LIMIT 1').get(key, fingerprint, fingerprint);
    if (previous) {
      if (invocation && previous.key === key && !bound)
        db.prepare('UPDATE operations SET invocation=? WHERE key=? AND invocation IS NULL').run(invocation,key);
      db.exec('COMMIT');
      db.close();
      if (previous.recovery) {
        const receipt = recoveryReceipt(JSON.parse(previous.recovery));
        return {result:{ok:false,status:'error',error:'FILE_OUTCOME_UNKNOWN',code:'FILE_OUTCOME_UNKNOWN',
          output:['FILE_OUTCOME_UNKNOWN','Read-only review required. Do not repeat the write.',
            receipt.operationId,receipt.path,receipt.recoveryPath].filter(Boolean).join(' '),
          meta:{...receipt,replayed:true,executionStarted:false}}};
      }
      const result = previous.result && JSON.parse(previous.result);
      return { result: result ? { ...result, output: runtimeMessage('operationReplay',locale) + '\n' + (result.output || ''), meta: { ...result.meta, replayed: true } }
        : { ok: false, error: 'OPERATION_UNCERTAIN', output: runtimeMessage('operationUncertain',locale) } };
    }
    db.prepare('INSERT INTO operations(key,result,taskId,toolId,fingerprint,invocation,nonce) VALUES(?,NULL,?,?,?,?,?)')
      .run(key, taskId, tool.id, fingerprint, invocation, nonce);
    db.exec('COMMIT');
    active.add(liveKey);
  } catch (error) { db.close(); throw error; }
  let finished = false, inFlight = false;
  const settled = () => {
    inFlight = false;
    if (finished) active.delete(liveKey);
  };
  return {
    // The caller may time out before an adapter that ignored AbortSignal.
    // Keep the manual retry lock until *both* the wait and actual work end.
    track(work) {
      inFlight = true;
      work.then(settled, settled);
    },
    finish(result) {
      if (finished) return;
      finished = true;
      try {
        const outcome = operationOutcome(result);
        if (result?.ok === false && result.meta?.outcome === 'uncertain' &&
            (result.code || result.error) === 'FILE_OUTCOME_UNKNOWN') {
          const recovery=JSON.stringify(recoveryReceipt(result.meta));
          db.prepare('UPDATE operations SET recovery=? WHERE key=? AND nonce=?').run(recovery,key,nonce);
        } else if (outcome === 'unstarted') {
          db.prepare('DELETE FROM operations WHERE key=? AND nonce=?').run(key,nonce);
        } else if (outcome === 'successful' || (tool.id === 'bash' && Number.isInteger(result.meta?.exitCode) && !interruptionCode(result))) {
          // A known nonzero exit is a result, not an unknown interruption. A new
          // approved invocation may retry; exact retransmissions get this receipt.
          // Newly guarded writes retain only the fact of completion, no new
          // storage of plugin outputs, attachments or provider metadata.
          const stored = minimal ? {ok:true} : {...result,output:String(result.output || '').slice(0,12000)};
          db.prepare('UPDATE operations SET result=? WHERE key=? AND nonce=?').run(JSON.stringify(stored),key,nonce);
        }
      } finally {
        if (!inFlight) active.delete(liveKey);
        db.close();
      }
    }
  };
}

export function listTaskOperations(taskId, home = getMeloHome()) {
  const path=join(home,'desktop','task-operations.sqlite');if(!existsSync(path)) return [];
  const db=new DatabaseSync(path);
  try {
    const columns=db.prepare('PRAGMA table_info(operations)').all().map(c=>c.name);
    if (!columns.includes('taskId')) return [];
    const recovery=columns.includes('recovery')?'recovery':'NULL AS recovery';
    return db.prepare('SELECT key,toolId,result IS NULL AS uncertain,'+recovery+' FROM operations WHERE taskId=?').all(taskId)
      .map(({recovery,...row})=>recovery ? {...row,...recoveryReceipt(JSON.parse(recovery))} : row);
  } finally {db.close();}
}
export function releaseTaskOperation(taskId,key,home=getMeloHome()) {
  const path=join(home,'desktop','task-operations.sqlite');if(!existsSync(path)) throw new Error('找不到操作记录。');
  if (active.has(identity(path,key))) throw Object.assign(new Error('操作仍在执行，暂不能释放记录。'),{code:'OPERATION_RUNNING',statusCode:409});
  const db=new DatabaseSync(path);
  try {
    const guard=db.prepare('PRAGMA table_info(operations)').all().some(c=>c.name==='recovery')?' AND recovery IS NULL':'';
    const changed=db.prepare('DELETE FROM operations WHERE key=? AND taskId=? AND result IS NULL'+guard).run(key,taskId);
    if(!changed.changes) throw new Error('操作已确认或不存在。');
    return {ok:true};
  } finally {db.close();}
}
