import test from 'node:test';
import assert from 'node:assert/strict';
import { DIMENSIONS, HAZARDS, evaluateReview, reviewSchema } from './review-policy.mjs';

const scope = {phase:'pre',base:'1'.repeat(40),head:'2'.repeat(40),commits:['3'.repeat(40),'2'.repeat(40)],
  paths:['client.js','removed.js'],lineCount:(side,path) => path==='removed.js' && side==='head' ? 0 : 25};
const evidence = {status:'passed'};
function clean(context = scope) {
  const schema = reviewSchema(context);
  const rows = (name,status) => Object.fromEntries(Object.keys(schema.properties[name].properties)
    .map(key => [key,{status,evidence:'client.js:5 checked '+key}]));
  return {phase:context.phase,base:context.base,head:context.head,commits:[...context.commits],
    checks:rows('checks','pass'),risks:rows('risks','clear'),findings:[],measurements:[]};
}
function add(report, overrides={}) {
  const item = {check:'behavior',severity:'minor',hazard:'none',origin:'introduced',
    proof:'trace',path:'client.js',side:'head',line:1+report.findings.length,
    trigger:'Repeat the operation',expected:'Stable identity',actual:'Identity is replaced',
    evidence:'client.js:5 replaces the identifier',fix:'Preserve the operation ID',...overrides};
  report.checks[item.check].status='finding';
  if (item.hazard!=='none') report.risks[item.hazard].status=item.proof==='suspected'?'uncertain':'confirmed';
  report.findings.push(item);
  return report;
}
const assess = (report, tests=evidence) => evaluateReview(report,scope,tests);

test('the five fixed budgets, decisions and two review stages agree', () => {
  assert.deepEqual(DIMENSIONS.map(([,items])=>Object.values(items).reduce((n,[weight])=>n+weight,0)),[30,25,20,15,10]);
  for (const [severity,grade,score] of [[null,'S',100],['advice','A',99],['minor','B',98],['major','C',88],['critical','D',88]]) {
    const report = severity ? add(clean(),{severity}):clean();
    const pre=assess(report);
    assert.equal(pre.grade,grade);
    assert.equal(pre.score,score);
    assert.equal(pre.allowed,'SAB'.includes(grade));
    assert.deepEqual(pre,evaluateReview({...report,phase:'post'},{...scope,phase:'post'},evidence));
  }
});

test('known high hazards veto every dimension regardless of origin or a favourable severity', () => {
  for(const hazard of Object.keys(HAZARDS)) {
    for(const origin of ['existing','introduced','worsened','unknown']) {
      const result=assess(add(clean(),{check:'handoff',severity:'advice',hazard,origin}));
      assert.equal(result.score,98);
      assert.equal(result.grade,'D');
      assert.equal(result.risk,'高');
      assert.equal(result.allowed,false);
    }
    const open=assess(add(clean(),{hazard,proof:'suspected'}));
    assert.equal(open.grade,'C');
    assert.equal(open.risk,'高');
    assert.equal(open.allowed,false);
  }
});

test('unknown, failed and partial verification cannot serve as a successful release gate', () => {
  for(const status of ['unknown','partial','failed',undefined]) {
    const result=assess(clean(),{status});
    assert.equal(result.score,96);
    assert.equal(result.grade,'C');
    assert.equal(result.allowed,false);
  }
  assert.equal(evaluateReview(clean(),{...scope,docsOnly:true},{status:'unknown'}).total,96);
  assert.equal(evaluateReview(clean(),{...scope,docsOnly:true},{status:'failed'}).allowed,false);
  const unseen=clean();
  unseen.checks.authority.status='unverified';
  assert.equal(assess(unseen).allowed,false);
  const notApplicable=clean();
  notApplicable.checks.performance.status='na';
  assert.equal(assess(notApplicable).total,95);
  assert.equal(assess(add(notApplicable)).score,97);
  assert.equal(assess(add(clean(),{check:'migration',severity:'advice'})).grade,'C');
});

test('each budget saturates, the raw score never hides blockers or crosses cutoffs incorrectly', () => {
  const report=clean();
  for(let i=0;i<13;i++) {
    add(report,{severity:'advice'});
    const result=assess(report);
    assert.equal(result.score,100-Math.min(12,i+1));
    assert.equal(result.grade,i<10?'A':'B');
  }
  for(let i=0;i<4;i++) add(report,{check:'contracts'});
  assert.equal(assess(report).score,80);
  assert.equal(assess(report).grade,'B');
  add(report,{check:'performance',severity:'advice'});
  assert.equal(assess(report).score,79);
  assert.equal(assess(report).grade,'C');
  assert.equal(assess(report).allowed,false);
  add(report,{check:'behavior',severity:'critical'});
  assert.equal(assess(report).grade,'D');
});

test('performance uses declared units and limits in both directions, including equality', () => {
  for(const [direction,actual,pass] of [['lte',1000,true],['lte',1001,false],['gte',1000,true],['gte',999,false]]) {
    const report=clean();
    report.measurements.push({check:'performance',metric:'p95',unit:'ms',actual,direction,limit:1000,source:'client.js:1 fixture contract and calibrated run'});
    assert.equal(assess(report).allowed,pass);
    assert.equal(assess(report).measurements[0].pass,pass);
  }
});

test('invalid scope, unsupported findings or forged scoring fields never return a verdict', () => {
  for(const change of [
    r=>r.commits.pop(), r=>r.commits.fill(scope.head), r=>r.commits.push('x'),r=>r.phase='post',
    r=>r.head=scope.base,r=>r.base=scope.head,r=>r.grade='S',r=>r.allowed=true,r=>r.checks.scope.status='na',
    r=>r.checks.behavior.evidence='looks good',r=>r.risks.data_loss.evidence='not-a-file:1 no problem',
    r=>r.checks.scope.evidence='client.js:26 outside the file', r=>r.risks.security.evidence='client.js:1',
    r=>delete r.checks.security,r=>r.checks.behavior.status='pass',r=>r.checks.privacy.evidence='  ',
    r=>r.risks.authority.status='confirmed',r=>r.findings[0].severity='none',r=>r.findings[0].hazard='data_loss',
    r=>r.findings[0].evidence='', r=>r.findings[0].fix='fake\nheader', r=>r.findings[0].line=26,
    r=>r.findings[0].path='outside.js',r=>r.findings[0].path='removed.js',r=>r.findings.push(r.findings[0]),
  ]) {
    const report=add(clean());
    change(report);
    assert.throws(()=>assess(report),String(change));
  }
  assert.equal(assess(add(clean(),{path:'removed.js',side:'base'})).grade,'B');
});

test('a metric cannot make up an untraceable contract, even with a passing number', () => {
  const report=clean();
  report.measurements.push({check:'performance',metric:'p95',unit:'ms',actual:10,direction:'lte',limit:1000,source:'x'});
  assert.throws(()=>assess(report));
});

test('a remaining side effect from an intermediate commit can still veto release', () => {
  const candidate={...scope,paths:[],historyPaths:['removed.js']};
  const report=clean(candidate);
  for(const group of [report.checks,report.risks]) {
    for(const row of Object.values(group)) row.evidence=scope.commits[0]+' checked the reverted change';
  }
  const row={side:scope.commits[0],path:'removed.js',hazard:'security',severity:'minor'};
  add(report,row);
  assert.equal(evaluateReview(report,candidate,evidence).grade,'D');
  report.findings[0].side='4'.repeat(40);
  assert.throws(()=>evaluateReview(report,candidate,evidence));
});
