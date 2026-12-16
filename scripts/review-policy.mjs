// The reviewer supplies observations. The same local code computes both verdicts.
import Ajv from 'ajv';
import { strict as assert } from 'node:assert';

export const VERSION = 1;
export const DIMENSIONS = [
  ['功能正确性', {behavior: [12,'目标行为与边界输入'], contracts: [8,'接口与跨端契约'], recovery: [6,'错误、取消与恢复'], integration: [4,'实测集成回执']}],
  ['安全与权限', {authority: [10,'授权、撤销与执行入口'], privacy: [8,'凭据、隐私和跨账号隔离'], security: [7,'不可信输入和安全边界']}],
  ['数据完整性', {durability: [8,'持久化、迁移与恢复'], idempotency: [6,'重试、幂等与并发'], delivery: [6,'执行回执与实际交付']}],
  ['架构一致性', {architecture: [6,'共享策略、调用方与职责'], scope: [4,'变更范围与无关差异'], migration: [3,'抽取原样移植约束'], handoff: [2,'进度、验证记录与未验边界']}],
  ['性能与体验', {performance: [5,'延迟、资源与预算'], experience: [5,'用户可见反馈、失败与重试']}],
];
export const HAZARDS = {
  authority:'越权或撤权失效', security:'安全边界破坏或敏感信息泄露',
  data_loss:'数据丢失、覆盖或不可恢复', duplicate_charge:'重复计费、未授权付费或重复不可逆操作',
  false_completion:'未执行却宣告关键任务完成', core_failure:'核心路径不可用或严重回归',
};
const checks = Object.assign({}, ...DIMENSIONS.map(([, rows]) => rows));
const reviewed = Object.keys(checks).filter(id => id !== 'integration');
const hazards = Object.keys(HAZARDS);
const mandatory = ['behavior','scope','handoff'];
const string = {type:'string'};
const oneOf = (...values) => ({...string, enum:values});
const object = properties => ({type:'object', properties, required:Object.keys(properties), additionalProperties:false});
const array = items => ({type:'array', items});
const checklist = (ids, states) => object(Object.fromEntries(ids.map(id =>
  [id, object({status:oneOf(...states), evidence:string})])));

// Keep the wire schema in the CLI's supported strict JSON Schema subset.
// Size, provenance, coverage and cross-field checks also run locally.
export function reviewSchema({phase, base, head}) {
  return object({
    phase:oneOf(phase), base:oneOf(base), head:oneOf(head), commits:array(string),
    checks:checklist(reviewed, ['pass','finding','unverified','na']),
    risks:checklist(hazards, ['clear','confirmed','uncertain','na']),
    findings:array(object({
      check:oneOf(...reviewed), severity:oneOf('critical','major','minor','advice'),
      hazard:oneOf('none',...hazards), proof:oneOf('reproduced','trace','suspected'),
      origin:oneOf('introduced','worsened','existing','unknown'),
      side:string, path:string, line:{type:'integer'},
      trigger:string, expected:string, actual:string, evidence:string, fix:string,
    })),
    measurements:array(object({
      check:oneOf(...reviewed), metric:string, unit:string,
      actual:{type:'number'}, direction:oneOf('lte','gte'), limit:{type:'number'}, source:string,
    })),
  });
}

export function checklistText() {
  return [...reviewed.map(id => id + ' ' + checks[id][1]),
    ...hazards.map(id => '风险 ' + id + ' ' + HAZARDS[id])].join('\n');
}

function requireText(value, name) {
  assert(value.trim() && value.length <= 2048 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value),
    name + ' 为空、过长或含控制字符');
}
// A rubric answer must cite a real line of the pinned diff. We can verify
// its location, but not the truth of the reviewer's interpretation.
function verifyCitation(item, name, scope) {
  requireText(item.evidence,name);
  if (item.status==='na' || item.status==='unverified' || item.status==='uncertain') return;
  if (!scope.paths.length) {
    assert(scope.commits.some(id=>item.evidence.startsWith(id+' ') && item.evidence.slice(id.length).trim()),
      '无净差异的检查需引用本批完整提交号和依据');
    return;
  }
  const side = item.evidence.startsWith('base ') ? 'base' : 'head';
  const citation = side==='base' ? item.evidence.slice(5) : item.evidence;
  const present = scope.paths.some(path => {
    if (!citation.startsWith(path+':')) return false;
    const match = /^([1-9]\d*)\s+\S/u.exec(citation.slice(path.length+1));
    return match && Number(match[1]) <= scope.lineCount(side,path);
  });
  assert(present, name + ' 未引用本批有效文件行及依据');
}

const confirmed = row => row.proof !== 'suspected';

function validate(report, scope) {
  const validateShape = new Ajv({strict:true}).compile(reviewSchema(scope));
  if (!validateShape(report)) {
    const issue = validateShape.errors[0];
    throw Error('审查报告格式错误 ' + issue.instancePath + ' ' + issue.message);
  }
  assert(scope.commits.length && new Set(report.commits).size === report.commits.length &&
    report.commits.length === scope.commits.length && scope.commits.every(id => report.commits.includes(id)),
    '审查提交覆盖不完整、重复或超出本批');
  const distinct = new Set();
  for (const row of report.findings) {
    for (const field of ['path','trigger','expected','actual','evidence','fix']) requireText(row[field],field);
    const intermediate = scope.commits.includes(row.side);
    assert(intermediate || ['base','head'].includes(row.side), '无效发现版本');
    const paths = intermediate ? scope.historyPaths : scope.paths;
    assert(Number.isSafeInteger(row.line) && row.line >= 1 && paths.includes(row.path),
      '发现必须定位到本批差异内的文件及有效行号');
    assert(row.line <= scope.lineCount(row.side, row.path), '发现位置超出指定版本的文件范围');
    assert(row.expected.trim() !== row.actual.trim(), '期望和实际必须可区分');
    const key = JSON.stringify([row.side,row.path,row.line,row.trigger.trim(),row.actual.trim()]);
    assert(!distinct.has(key), '同一触发与后果重复计入');
    distinct.add(key);
  }
  for (const id of reviewed) {
    const item = report.checks[id];
    verifyCitation(item,id,scope);
    assert(!(mandatory.includes(id) && item.status === 'na'), id + ' 不可免检');
    assert((item.status === 'finding') === report.findings.some(f => f.check === id),
      id + ' 检查结论与发现不一致');
  }
  for (const id of hazards) {
    const item = report.risks[id];
    verifyCitation(item,id,scope);
    const rows = report.findings.filter(f => f.hazard === id);
    const expected = rows.some(confirmed) ? 'confirmed' : rows.length ? 'uncertain' : null;
    if (expected) assert(item.status === expected, id + ' 风险与发现矛盾');
    else assert(item.status !== 'confirmed', id + ' 缺少证实风险的具体发现');
  }
  for (const row of report.measurements) {
    for (const field of ['metric','unit','source']) requireText(row[field],field);
    verifyCitation({evidence:row.source},'实测指标依据',scope);
    assert(report.checks[row.check].status !== 'na', '有实测数据的检查不可免检');
    assert(Number.isFinite(row.actual) && Number.isFinite(row.limit), '指标非有限数');
  }
}

// Every applicable check has a bounded loss. Severe risks are vetoes even
// when the reviewer calls the same fact a minor issue, or it predates HEAD.
export function evaluateReview(report, scope, integration) {
  validate(report,scope);
  const blockers = new Set();
  const penalties = new Map();
  const deduct = (id, points) => penalties.set(id, Math.min(checks[id][0], (penalties.get(id) ?? 0) + points));
  let severe = false, highRisk = false, minor = false;
  for (const [id, risk] of Object.entries(report.risks)) {
    if (risk.status === 'confirmed' || risk.status === 'uncertain') {
      highRisk = true;
      if (risk.status === 'confirmed') severe = true;
      blockers.add(HAZARDS[id] + (risk.status === 'confirmed' ? '（已证实）' : '（待核实）'));
    }
  }
  for (const [id, item] of Object.entries(report.checks)) {
    if (item.status === 'unverified') {
      deduct(id,checks[id][0]);
      blockers.add(checks[id][1] + '缺少证据');
    }
  }
  const findings = report.findings.map((row, index) => {
    const critical = row.hazard !== 'none' || row.severity === 'critical';
    const substantive = critical || row.severity === 'major' || row.check === 'migration' || !confirmed(row);
    const points = substantive ? checks[row.check][0] : row.severity === 'minor' ? 2 : 1;
    deduct(row.check,points);
    if (critical) highRisk = true;
    if (critical && confirmed(row)) severe = true;
    if (substantive) blockers.add('F' + (index + 1) + ' ' + checks[row.check][1] + (confirmed(row) ? '未通过' : '待核实'));
    if (row.severity === 'minor') minor = true;
    return {id:'F' + (index + 1), points, ...row};
  });
  const measurements = report.measurements.map(row => {
    const pass = row.direction === 'lte' ? row.actual <= row.limit : row.actual >= row.limit;
    if (!pass) {
      deduct(row.check, checks[row.check][0]);
      blockers.add(row.metric + ' 未满足已有指标');
    }
    return {...row,pass};
  });
  const requireIntegration = !scope.docsOnly || integration.status === 'failed';
  if (requireIntegration && integration.status !== 'passed') {
    deduct('integration',checks.integration[0]);
    blockers.add('集成验证未通过或范围不匹配');
  }
  const dimensions = DIMENSIONS.map(([name,items]) => {
    const details = Object.entries(items).map(([id,[weight,label]]) => {
      const status = id === 'integration' ? (requireIntegration ? integration.status : 'na') : report.checks[id].status;
      return {id,label,weight,status,deducted:penalties.get(id) ?? 0};
    });
    const possible = details.filter(x => x.status !== 'na').reduce((sum,x) => sum+x.weight,0);
    const lost = details.reduce((sum,x) => sum+x.deducted,0);
    return {name,earned:possible-lost,possible,details};
  });
  const total = dimensions.reduce((n,row) => n+row.possible,0);
  const earned = dimensions.reduce((n,row) => n+row.earned,0);
  const score = Math.floor(100 * earned / total);
  if (score < 80) blockers.add('量化分低于 80');
  const grade = severe ? 'D' : blockers.size ? 'C' : score === 100 ? 'S' : minor || score < 90 ? 'B' : 'A';
  return {version:VERSION,score,earned,total,dimensions,grade,findings,measurements,
    risk:highRisk ? '高' : blockers.size || minor ? '中' : '低',
    blockers:[...blockers], allowed:!blockers.size && !severe};
}
