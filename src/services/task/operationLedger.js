import { runtimeMessage } from '../../../shared/agent/runtimeMessages.js';
import { callEffect, interruptionCode } from '../../../shared/agent/toolEffects.js';
import { recordFailure } from '../../runtime/failureCounters.js';
import { getMeloHome } from '../../config.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { toolConcurrencySafe } from '../../tools/tool.js';
import { redactSecretsInText } from '../../tools/secretRedaction.js';
import { recoveryReceipt } from '../../domain/activity/activityLog.js';

const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const pathFor = home => join(home,'desktop','task-operations.sqlite');
const reject = (message,code) => { throw Object.assign(new Error(message),{code,statusCode:409}); };

// This database is dedicated to task effects. Upgrade the old fingerprint
// and key-only tables once, under the same lock as the next reservation.
function migrate(db) {
  const version=db.prepare('PRAGMA user_version').get().user_version;
  if (version===1) return;
  if (version!==0) reject('Unknown task receipt version.','OPERATION_VERSION');
  db.exec('CREATE TABLE IF NOT EXISTS operations (key TEXT PRIMARY KEY, result TEXT)');
  const columns=new Set(db.prepare('PRAGMA table_info(operations)').all().map(row=>row.name));
  for (const name of ['taskId','toolId','fingerprint','invocation','nonce','recovery','ownerPid']) {
    if (!columns.has(name)) db.exec('ALTER TABLE operations ADD COLUMN '+name+' TEXT');
  }
  db.exec(`CREATE INDEX IF NOT EXISTS operations_fingerprint ON operations(fingerprint);
    CREATE UNIQUE INDEX IF NOT EXISTS operations_invocation ON operations(invocation) WHERE invocation IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS operations_nonce ON operations(nonce) WHERE nonce IS NOT NULL;
    PRAGMA user_version=1`);
}

function transaction(path, work) {
  const db=new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    migrate(db);
    const result=work(db);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); } // Closing rolls back any failed transaction.
}

function live(owner) {
  const pid=Number(owner);
  if (!Number.isSafeInteger(pid)||pid<1) return false;
  try { process.kill(pid,0); return true; }
  catch(error) { return error.code!=='ESRCH'; }
}

function statusOf(row) {
  if (row.result!==null) return JSON.parse(row.result).ok===true?'completed':'failed';
  if (live(row.ownerPid))return 'running';
  return row.recovery && JSON.parse(row.recovery).partial?'partial':'uncertain';
}

// A release token is specific to a reservation, not to its repeatable
// fingerprint. Legacy rows have no nonce and keep their old key until cleared.
const publicKey = row => row.nonce || row.key;
const uuid = value => typeof value==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
function recoveryFields(meta) {
  const safe=recoveryReceipt({...meta,outcome:'uncertain'});
  const slot=safe.recoveryPath;
  return {
    ...(uuid(safe.operationId) && {operationId:safe.operationId}),
    ...(uuid(safe.backupOperationId) && {backupOperationId:safe.backupOperationId}),
    ...(safe.path && {path:safe.path}),
    ...(typeof safe.published==='boolean' && {published:safe.published}),
    ...(slot && /(?:^|\/)\.melo-publish-[0-9a-f-]{36}\.tmp$/.test(slot) && {recoveryPath:slot}),
  };
}
function identity(operationId,operationStatus,meta={}) {
  return { ...meta,taskOperationId:operationId,operationId:meta.operationId||operationId,operationStatus };
}

// Store a compact receipt, never a new copy of attachments, private paths,
// plugin output, arguments, or application metadata. Only the old command
// interface needs a bounded, redacted textual excerpt for retransmission.
function portable(toolId,result) {
  const meta={};
  if (Number.isInteger(result.meta?.exitCode)) meta.exitCode=result.meta.exitCode;
  for(const field of ['operationId','backupOperationId']) if(uuid(result.meta?.[field]))meta[field]=result.meta[field];
  const error=result.ok?null:'TOOL_FAILED';
  const output=toolId==='bash'?redactSecretsInText(String(result.output||'')).slice(0,12000):'';
  return {ok:result.ok===true,status:error?'error':'ok',...(error&&{code:error,error}),output,meta};
}

function existing(row,locale,owner,conflict=false) {
  const status=statusOf(row);
  if (conflict || row.result===null) {
    const recovery=!conflict && row.recovery && JSON.parse(row.recovery);
    // A task shares the duplicate guard, but distinct members, chats or
    // workspace identities must not receive another actor's recovery data.
    if (recovery?.owner && recovery.owner!==owner) return {result:{ok:false,error:'OPERATION_UNCERTAIN',
      code:'OPERATION_UNCERTAIN',status:'error',output:runtimeMessage('operationUncertain',locale),
      meta:{executionStarted:false,operationStatus:status}}};
    const code=conflict?'OPERATION_ID_CONFLICT':status==='running'?'OPERATION_RUNNING':status==='partial'?'OPERATION_PARTIAL':row.recovery?'FILE_OUTCOME_UNKNOWN':'OPERATION_UNCERTAIN';
    const fields=recovery && recoveryFields(recovery);
    const meta=conflict?{denied:true}:identity(publicKey(row),status,
      recovery?{...fields,outcome:status,replayed:true}:{});
    const output=code==='FILE_OUTCOME_UNKNOWN'
      ? [code,'Read-only review required. Do not repeat the write.',fields.operationId,fields.path,fields.recoveryPath].filter(Boolean).join(' ')
      : code+' '+runtimeMessage(conflict?'operationIdentityConflict':'operationUncertain',locale);
    return {result:{ok:false,error:code,code,status:'error',output,
      meta:{...meta,executionStarted:false}}};
  }
  const saved=portable(row.toolId,JSON.parse(row.result));
  return {result:{...saved,output:runtimeMessage('operationReplay',locale)+'\n'+saved.output,
    meta:identity(publicKey(row),status,{...saved.meta,replayed:true,executionStarted:false})}};
}

function classify(toolId,result) {
  const meta=result?.meta;
  if ((toolId==='file_delete' && meta?.removed?.length && !result.ok) ||
      (toolId==='file_restore' && meta?.restored?.length && meta?.skipped?.length)) return 'partial';
  if (result?.ok===true) return 'completed';
  if (result?.code==='FILE_OUTCOME_UNKNOWN'||result?.error==='FILE_OUTCOME_UNKNOWN') return 'uncertain';
  if (meta?.executionStarted===false || (meta?.executionStarted==null && meta?.denied===true)) return 'refused';
  return toolId==='bash' && Number.isInteger(meta?.exitCode) && !interruptionCode(result)?'failed':'uncertain';
}

// Never hold a database handle or lock while a permission card, command or
// remote operation is outstanding. A stale callback cannot update a new row.
function ticket(path,key,nonce,toolId,owner) {
  let waiting=false,finished=false,receipt;
  function persist(result) {
    const status=classify(toolId,result);
    transaction(path,db=>{
      if(status==='refused') {
        db.prepare('DELETE FROM operations WHERE key=? AND nonce=?').run(key,nonce);
      } else {
        const saved=status==='uncertain'||status==='partial'?null:JSON.stringify(portable(toolId,result));
        const recovery=status==='partial'?JSON.stringify({partial:true}):
          result?.code==='FILE_OUTCOME_UNKNOWN'||result?.error==='FILE_OUTCOME_UNKNOWN'?JSON.stringify({...recoveryFields(result.meta),owner}):null;
        db.prepare('UPDATE operations SET result=?,recovery=?,ownerPid=NULL WHERE key=? AND nonce=?').run(saved,recovery,key,nonce);
      }
    });
  }
  // A timeout ends the waiter, not necessarily the operation. Keep the row
  // locked until actual work ends. Late success is durable, but does not
  // change the answer already returned to the caller.
  function drained(late) {
    waiting=false;
    if (finished) {
      const known=late?.ok===true || late?.meta?.executionStarted===false ||
        (late?.error||late?.code)==='FILE_OUTCOME_UNKNOWN';
      persist(known?late:receipt);
    }
  }
  return {
    operationId:nonce,
    track(work) {
      waiting=true;
      work.then(drained,()=>drained()).catch(error=>recordFailure('task:late-receipt',error)); // A storage failure leaves the live guard in place.
    },
    finish(result) {
      if(finished)return;
      finished=true;
      receipt=result;
      const status=classify(toolId,result);
      if(!waiting)persist(result);
      return identity(nonce,waiting?'running':status,result.meta);
    },
  };
}

// Existing shell read exemption. A redirect or compound command never
// takes this path. Permission checks still run in the normal executor.
function repeatableRead(tool,args) {
  return tool.id==='bash' && /^(?:cat|ls|pwd|whoami)(?:[ \t]+[A-Za-z0-9_./*?=+,:@%~-]+)*[ \t]*$/.test(args.command||'');
}
export function reserveTaskOperation({ home, taskId, tool, args, workspacePath, invocationId, locale='zh', receiptScope }) {
  if (!taskId || tool.category==='agent' || tool.id==='agent') return null;
  const minimal=toolConcurrencySafe(tool,args) || (tool.requiresPermission===false && tool.id!=='bash');
  if ((minimal && ['read','compute'].includes(callEffect(tool.id,args,tool))) || repeatableRead(tool,args))return null;
  const fingerprint=hash([taskId,tool.id,workspacePath||'',args]);
  const owner=hash([taskId,receiptScope]);
  const key=invocationId?hash([fingerprint,invocationId]):fingerprint;
  const invocation=invocationId?hash([taskId,invocationId]):null;
  const path=pathFor(home);
  mkdirSync(join(home,'desktop'),{recursive:true});
  return transaction(path,db=>{
    // One invocation cannot move to another payload, tool or workspace.
    const bound=invocation && db.prepare('SELECT * FROM operations WHERE invocation=?').get(invocation);
    if(bound)return existing(bound,locale,owner,bound.key!==key);
    const previous=db.prepare(`SELECT * FROM operations WHERE key=? OR
        (result IS NULL AND (fingerprint=? OR key=?)) ORDER BY key=? DESC LIMIT 1`).get(key,fingerprint,fingerprint,key);
    if(previous){
      if(previous.taskId==null)
        db.prepare('UPDATE operations SET taskId=?,toolId=?,fingerprint=? WHERE key=?').run(taskId,tool.id,fingerprint,previous.key);
      if(invocation && previous.key===key && !previous.invocation)
        db.prepare('UPDATE operations SET invocation=? WHERE key=? AND invocation IS NULL').run(invocation,key);
      return existing(previous,locale,owner);
    }
    const nonce=randomBytes(32).toString('hex');
    db.prepare('INSERT INTO operations(key,result,taskId,toolId,fingerprint,invocation,nonce,ownerPid) VALUES(?,NULL,?,?,?,?,?,?)')
      .run(key,taskId,tool.id,fingerprint,invocation,nonce,String(process.pid));
    return ticket(path,key,nonce,tool.id,owner);
  });
}

export function listTaskOperations(taskId,home=getMeloHome()) {
  const path=pathFor(home);
  if(!existsSync(path))return [];
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    const columns=db.prepare('PRAGMA table_info(operations)').all();
    if(!columns.some(c=>c.name==='taskId'))return [];
    return db.prepare('SELECT * FROM operations WHERE taskId=?').all(taskId).map(row=>{
      const status=statusOf(row);
      return {key:publicKey(row),toolId:row.toolId,status,uncertain:Number(status==='uncertain'),
        retryAllowed:status==='uncertain' && !row.recovery,
        ...(row.recovery && recoveryFields(JSON.parse(row.recovery)))};
    });
  } finally {db.close();}
}

export function releaseTaskOperation(taskId,key,home=getMeloHome()) {
  const path=pathFor(home);
  if(!existsSync(path))reject('找不到操作记录。','OPERATION_NOT_FOUND');
  return transaction(path,db=>{
    const row=db.prepare('SELECT * FROM operations WHERE taskId=? AND (nonce=? OR (nonce IS NULL AND key=?))').get(taskId,key,key);
    if(!row || row.result!==null)reject('操作已确认或不存在。','OPERATION_NOT_FOUND');
    if(live(row.ownerPid))reject('操作仍在执行。','OPERATION_RUNNING');
    if(statusOf(row)==='partial')reject('部分操作已完成，不能整批重试。','OPERATION_PARTIAL');
    if(row.recovery)reject('文件发布结果待核对，不能重复写入。','FILE_OUTCOME_UNKNOWN');
    db.prepare('DELETE FROM operations WHERE key=?').run(row.key);
    return {ok:true};
  });
}
