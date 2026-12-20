import { mismatch } from './harness.js';

// Expected decisions use only independently stated facts. Three slots give
// mixed batches: an already delivered item, a possible charge, and a new job.
const cases = [
  ['pending',false],['dispatched',false],['unknown',false],['failed',false],
  ['cancelled',false],['saved',false],['saved',true],
];
export function checkRecovery(run, evaluate) {
  if (!run.selected('recovery.decisions')) return;
  let checked = 0, failed = 0, first;
  for (let n=0; n<cases.length ** 3; n++) {
    const items = Array.from({length:3},(_,i)=>{
      const [status,verified] = cases[Math.floor(n / cases.length ** i) % cases.length];
      return {id:'slot-'+i,status,verified};
    });
    for (let flags=0;flags<8;flags++) {
      const input = { version:1,op:'turnLifecycle',action:'recover',items,
        authorized:!!(flags&1),bindingMatches:!!(flags&2),explicitResume:!!(flags&4) };
      const ids = rows => rows.map(row=>row.id);
      const completedIds = ids(items.filter(item=>item.verified));
      const pending = ids(items.filter(item=>item.status==='pending'));
      const reviewIds = ids(items).filter(id=>!pending.includes(id) && !completedIds.includes(id));
      const resumeIds = flags===7 ? pending : [];
      const decision = completedIds.length===3 ? 'complete' : resumeIds.length ? 'resume' : reviewIds.length ? 'review' : 'hold';
      const expected = {decision,completedIds,resumeIds,reviewIds};
      const result = evaluate(input);
      const error = mismatch('verified-recovery',expected,result.ok ? result.value : result.error);
      checked++;
      if (error) {failed++;first ??= {...error,input};}
    }
  }
  run.record('recovery.decisions',first,'recovery',{checked,failed});
}

// Exercise the actual desktop mutators independently of the shared decision
// table. Never call a provider or resolve a user workspace in this test.
export async function checkTaskRecovery(run, { recoverTaskRuns, finishTaskRun }) {
  const terminal = {id:'reply',role:'assistant',content:'fixture',
    metadata:{runId:'run',turnRequestId:'request',chatId:'chat',completion:{outcome:'completed'}}};
  const base = () => ({
    tasks:[{id:'task',status:'running',execution:{runId:'run',chatId:'chat',requestId:'request',
      status:'running',pendingApprovals:{old:'publish'}}}],
    chats:[{id:'chat',messages:[structuredClone(terminal)]}],
    chatRuns:[{runId:'run',chatId:'chat',requestId:'request',assistantMessageId:'reply',status:'completed'}],
  });
  for (const [id,setup,expected] of [
    ['committed',()=>{},'review'],
    ['missing',s=>{s.chats[0].messages=[];},'blocked'],
    ['mismatch',s=>{s.chats[0].messages[0].metadata.turnRequestId='different';},'blocked'],
    ['lost-run',s=>{s.chatRuns=[];},'blocked'],
    ['split-status',s=>{s.tasks[0].execution.status='failed';},'blocked'],
    ['cancelled',s=>{s.chatRuns[0].status='cancelled';},'blocked'],
    ['incomplete',s=>{s.chats[0].messages[0].metadata.completion.outcome='partial';},'blocked'],
    ['running',s=>{s.chatRuns[0].status='running';},'blocked'],
  ]) {
    const name = 'restart.'+id;
    if (!run.selected(name)) continue;
    const state=base();
    setup(state);
    await recoverTaskRuns(state);
    const once=structuredClone(state);
    await recoverTaskRuns(state);
    const task=state.tasks[0];
    const observed = {status:task.status,waiting:Object.keys(task.execution.pendingApprovals || {}).length,
      stable:JSON.stringify(state)===JSON.stringify(once)};
    run.record(name,mismatch('restart-state',{status:expected,waiting:0,stable:true},observed),'restart',{observed});
  }
  for (const outcome of ['completed','partial','blocked','cancelled','needs_user']) {
    const name='completion.'+outcome;
    if (!run.selected(name)) continue;
    const state=base();
    const message=state.chats[0].messages[0];
    message.metadata.completion.outcome=outcome;
    finishTaskRun(state,state.chatRuns[0],{message});
    const next=state.tasks[0].status;
    run.record(name,mismatch('task-review',outcome==='completed'?'review':'blocked',next),'completion',{observed:next});
  }
}
