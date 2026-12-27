import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { observe } from './contractObserver.js';

const digest = value => createHash('sha256').update(value).digest('hex');

// The reference relations are deliberately separate from shared/agent. A
// change to an implementation cannot automatically change the expected value.
export function generateRegressions(seed) {
  if (!Number.isSafeInteger(seed) || seed<0 || seed>0xffffffff) throw Error('Invalid regression seed');
  let index=0;
  const pick = () => digest(seed+'/'+index++).slice(0,12);
  const cases=[];
  function add(id,rule,input,expected,labels=[]) {
    cases.push({id,rule,input,expected,labels});
  }
  const local=['file_read','calculator'], remote=['web_search','image_generation'];
  for (let mask=0;mask<16;mask++) {
    const policy={localToolsForbidden:!!(mask&1),fetchForbidden:!!(mask&2),
      searchForbidden:!!(mask&4),imageAnalysisOnly:!!(mask&8)};
    const tools=[...local,...remote].map(name=>[pick(),name]).sort().map(([,name])=>name);
    const allowed=tools.filter(name=>local.includes(name) ? !(mask&1) :
      !(mask&2) && !(name==='web_search'?mask&4:mask&8));
    add('access.'+mask,'preserve-exact-tool-scope',{op:'turnAccess',tools,policy},[allowed,null]);
  }
  for (const [name,text,update,grouping,reason] of [
    ['consistent','Please keep editing the same pictures separately with all the same settings.', 'confirm','each',null],
    ['regroup','Please combine these images into one.', 'revise','together','IMAGE_PLAN_CHANGED'],
    ['stop','Stop generating images.', null,null,'IMAGE_PERMISSION_REVOKED'],
  ]) {
    const ids=Array.from({length:2+parseInt(pick()[0],16)%5},pick);
    const tools=['calculator','image_generation'];
    const amendment={text,reading:{continuesPrevious:true,
      restrictions:update?[]:[{limit:'generateMedia',quote:text}],
      requestedEffects:update?[{kind:'generate_media',medium:'image',revises:true,target:text,
        imageGrouping:grouping,imagePlanUpdate:update,confidence:0.96}]:[]}};
    add('image.'+name,'bind-image-plan',{op:'turnAccess',plan:{grouping:'each',ids,count:ids.length},
      amendment,tools},[reason ? ['calculator'] : tools,reason]);
  }
  for (let flags=0;flags<8;flags++) {
    const [next,paid,done,lost]=[pick(),pick(),pick(),pick()];
    const items=[{id:done,status:'saved',verified:true},{id:paid,status:'dispatched'},
      {id:lost,status:'saved',verified:false},{id:next,status:'pending'}];
    add('recovery.'+flags,'resume-only-unsent',{op:'turnLifecycle',action:'recover',items,
      bindingMatches:!!(flags&1),authorized:!!(flags&2),explicitResume:!!(flags&4)},
      [flags===7?'resume':'review',[done],flags===7?[next]:[],[paid,lost]]);
  }
  for (const [status,decision] of [['running','busy'],['completed','replay'],['cancelled','interrupted'],
    ['interrupted','interrupted'],['failed','interrupted']]) {
    for (const matches of [true,false]) add('delivery.'+status+'.'+Number(matches),'never-repeat-an-existing-request',
      {op:'turnLifecycle',action:'admit',exists:true,status,matches},matches?decision:'conflict');
  }
  add('delivery.new','admit-new-work',{op:'turnLifecycle',action:'admit',exists:false},'start');
  for (const [name,action,expected] of [['image','generate','write'],['image','info','read'],
      ['file_restore','list','read'],['file_restore','restore','write'],['file_edit','replace','write'],
      ['phone_action','observe','read'],['phone_action','tap','write']]) {
    add('effect.'+name+'.'+action,'distinguish-read-and-write',{op:'toolEffect',name,arguments:{action}},expected);
  }
  for(let i=0;i<8;i++) {
    const a=pick(), b=pick(), units=()=>10+parseInt(pick().slice(0,3),16)%490;
    const x=units(),y=i%2?x:units(), actualA=units(),actualB=units();
    for(const repeat of [false,true]) {
      const openA={open:true,id:a,units:x},openB={open:true,id:b,units:y};
      const closeA={id:a,units:actualA},closeB={id:b,units:actualB};
      const steps=[openA,openB,closeA,...(repeat?[closeA]:[]),closeB];
      const expected=[[x,0,0],[x+y,0,0],[y,actualA,1],...(repeat?[[y,actualA,1]]:[]),[0,actualA+actualB,2]];
      const labels=steps.map(s=>(s.open?'reserve':'settle')+(s.id===a?'-A':'-B'));
      add('budget.'+(repeat?'duplicate.':'normal.')+i,'settle-each-reservation-once',{steps},expected,labels);
    }
  }
  return cases;
}

export function judgeRegressions(cases,actual) {
  if (!Array.isArray(actual) || !cases.length || actual.length!==cases.length) throw Error('Incomplete independent observations');
  const failures=[];
  for(const [i,{id,rule,expected,labels}] of cases.entries()) {
    if (isDeepStrictEqual(actual[i],expected)) continue;
    const first=labels.length && Array.isArray(actual[i])
      ? expected.findIndex((row,n)=>!isDeepStrictEqual(row,actual[i][n])) : -1;
    failures.push({id,rule,...(labels.length ? {minimal:labels.slice(0,first<0?labels.length:first+1)} : {})});
  }
  return {total:cases.length,passed:failures.length===0,failed:failures.length,failures};
}

// Only synthetic input crosses the observation boundary. A replay prints a
// self-contained sample; it never creates tests or edits a candidate checkout.
export function checkRegressions(run, core, seed, replay) {
  const rows = generateRegressions(seed).filter(row => run.selected(row.id));
  if (!rows.length) throw Error('No matching cases');
  const actual = rows.map(({input}) => observe(core, structuredClone(input)));
  const report = judgeRegressions(rows, actual);
  const failures = new Map(report.failures.map(row => [row.id, row]));
  for (const [i, row] of rows.entries()) {
    const failure = failures.get(row.id);
    const sample = replay || failure ? {input:row.input,expected:row.expected,actual:actual[i]} : {};
    run.record(row.id, failure, row.id.split('.')[0], {rule:row.rule,...sample});
  }
}
