// A daily result attests only to the tested source. Do not infer a match
// from commit times, the mutable checkout, or the last successful test run.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const git = (root, ...args) => new TextDecoder('utf-8', {fatal:true}).decode(
  execFileSync('git', args, {cwd:root, stdio:'pipe', maxBuffer:16*1024*1024}));
// Keep executable policy, agent guidance, bundled prompts and test fixtures
// in the digest even when file selection treats them as documentation.
export function reviewDocOnly(path) {
  return /^(?:docs\/.*\.md|README\.md|MELO_OVERVIEW\.md|PROGRESS\.md|codex\.md)$/u.test(path);
}
const entries = text => text.split('\0').filter(Boolean);
const count = value => Number.isSafeInteger(value) && value >= 0;

export function reviewCommit(root, ref) {
  if (!ref) return null;
  try {
    return git(root, 'rev-parse', '--verify', '--end-of-options', ref+'^{commit}').trim();
  } catch { return null; }
}

// Hash sorted [relative path, mode, blob id] tuples. Read real file bytes
// so staged, unstaged, new and deleted files are represented even before a
// commit. Unsupported files (symlinks, submodules) give no verification.
export async function reviewSnapshot({root, ref}) {
  try {
    const rows = [];
    if (ref !== undefined) {
      const commit = reviewCommit(root, ref);
      if (!commit) return null;
      for (const entry of entries(git(root,'ls-tree','-rz','--full-tree',commit))) {
        const tab = entry.indexOf('\t'), path = entry.slice(tab+1);
        if (reviewDocOnly(path)) continue;
        const [mode, type, id] = entry.slice(0,tab).split(' ');
        if (type !== 'blob' || !['100644','100755'].includes(mode)) return null;
        rows.push([path,mode,id]);
      }
    } else {
      if (realpathSync(root) !== realpathSync(git(root,'rev-parse','--show-toplevel').trim())) return null;
      const format = git(root,'rev-parse','--show-object-format').trim();
      const paths = entries(git(root,'ls-files','--eol','-z','--cached','--others','--exclude-standard'));
      for (const entry of paths) {
        const tab = entry.indexOf('\t');
        if (tab < 0) return null;
        const path = entry.slice(tab+1), attributes = entry.slice(0,tab);
        if (reviewDocOnly(path)) continue;
        const file = join(root,path);
        const stat = lstatSync(file, {throwIfNoEntry:false});
        if (!stat) continue;
        if (!stat.isFile() || stat.size > 128*1024*1024) return null;
        let bytes = readFileSync(file);
        // Some text is stored as LF in Git and explicitly checked out
        // with CRLF. Use a byte-preserving encoding for just that conversion.
        // Never apply whitespace normalization or arbitrary clean filters.
        if (/\bw\/crlf\s+attr\/text eol=crlf\s*$/u.test(attributes)) {
          bytes = Buffer.from(bytes.toString('latin1').replaceAll('\r\n','\n'),'latin1');
        }
        const id = createHash(format).update('blob '+bytes.length+'\0').update(bytes).digest('hex');
        rows.push([path,stat.mode & 0o100 ? '100755' : '100644',id]);
      }
    }
    rows.sort(([a],[b]) => a<b ? -1 : a>b ? 1 : 0);
    return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  } catch { return null; } // No Git, unsupported encoding, or a racing write.
}

const fullStages = ['语法检查','生成器与依赖预检','共享渲染资源预检','Android JVM / Lint / Debug / Release','Swift 编译','Swift 回归','JS 回归','设置浏览器验收'];
const labels = list => Array.isArray(list) && list.every(x => typeof x === 'string' && x.trim());
// Do not trust a pair of mutually consistent but incomplete arrays. These
// minimums follow the actual changed surfaces, even for a narrowed run.
function coversSurfaces(paths, planned) {
  const changed = pattern => paths.some(path => pattern.test(path));
  const has = label => planned.includes(label);
  if (changed(/\.[cm]?js$/u) && !has('语法检查')) return false;
  if (changed(/^ios\/.*\.swift$/u) && (!has('Swift 编译') || !has('Swift 回归'))) return false;
  if (changed(/^(?:android\/|scripts\/android\.mjs$|\.github\/workflows\/android\.yml$)/u) &&
      !has('Android JVM / Lint / Debug') && !has('Android JVM / Lint / Debug / Release')) return false;
  if (changed(/^(?:shared\/(?:agent|protocol)\/|ios\/Melo\/Scene\/|src\/shared\/(?:replyDocument|sessionEvents)\.js$)/u) &&
      !has('Android JVM / Lint / Debug / Release')) return false;
  if (changed(/^ios\/Melo\/Scene\//u) && !has('共享渲染资源预检')) return false;
  return true;
}

function describe(s, base, run, paths) {
  const proof = s.evidence;
  const stages = Array.isArray(s.stages) ? s.stages : [];
  const planned = labels(s.planned) ? s.planned : [];
  const counts = ['tests','pass','fail','skipped','cancelled'];
  const js = counts.every(k => count(s.js?.[k])) ? Object.fromEntries(counts.map(k => [k,s.js[k]])) : null;
  const numbers = {
    selected:count(s.selected) ? s.selected : null, total:count(s.total) ? s.total : null,
    js, seconds:Number.isFinite(s.elapsedSeconds) && s.elapsedSeconds >= 0 ? s.elapsedSeconds : null,
    planned:planned.length, stages:stages.length,
    notRun:labels(s.notRun) ? s.notRun.length : null,
    platformSkipped:labels(s.platform?.skipped) ? s.platform.skipped.length : null,
  };
  const result = (status, reason) => ({status, run, reason, ...numbers});
  const retried = s.flaky?.passed === true && s.ok === true && stages.some(row=>row?.label==='JS 隔离复测' && row.code===0);
  if (s.ok === false || stages.some(row=>Number.isInteger(row?.code) && row.code !== 0 && !(retried && row.label==='JS 回归')) ||
      (!retried && (js?.fail || js?.cancelled || s.js?.failures?.length))) return result('failed','集成回归失败');
  if (proof.before !== proof.after) return result('partial','运行期间源码发生变化');
  const suppliedCommit = typeof s.base === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(s.base);
  if (proof.all !== true && (proof.all !== false || !base || proof.base !== base || (suppliedCommit && s.base !== base))) {
    return result('partial','未覆盖本次提交基线');
  }
  if (s.ok !== true || s.flaky || s.integrationRequired || !planned.length || numbers.notRun !== 0 ||
      numbers.platformSkipped !== 0 || !['darwin','linux'].includes(s.platform?.name) ||
      planned.length !== stages.length || new Set(planned).size !== planned.length ||
      planned.some(label=>!stages.some(row=>row?.label===label && row.code===0))) {
    return result('partial','阶段未齐、平台跳过或需要隔离复测');
  }
  if (!coversSurfaces(paths, planned)) return result('partial','变更涉及的必要阶段缺失');
  if (!numbers.selected || !numbers.total || numbers.selected > numbers.total || !planned.includes('JS 回归') ||
      !js?.tests || js.tests !== js.pass || js.skipped || js.fail || js.cancelled ||
      (proof.all === true && (numbers.selected !== numbers.total || fullStages.some(stage=>!planned.includes(stage))))) {
    return result('partial','选组、必需阶段或测试计数不完整');
  }
  return result('passed', proof.all ? '相同源码的完整日常回归' : '相同源码和基线的集成回归');
}

// Collect only bounded aggregate metadata. Paths, failures, stdout, stderr
// and other report text never enter the review prompt or gate receipt.
export async function reviewEvidence({root, base, head}) {
  const digest = await reviewSnapshot({root,ref:head});
  const start = reviewCommit(root,base);
  const unknown = {status:'unknown', run:null, reason:'没有绑定待审源码的集成回执'};
  if (!digest || !start || !head) return unknown;
  let paths;
  try { paths = entries(git(root,'diff','--no-renames','--name-only','-z',start,head,'--')); }
  catch { return unknown; }
  const directory = join(root,'.tmp','test-runs');
  let runs;
  try { runs = readdirSync(directory,{withFileTypes:true}); } catch { return unknown; }
  let latest;
  let failureTime = -1;
  let passTime = -1;
  let failure;
  const rank = {failed:3,partial:2,passed:1};
  for (const dir of runs) {
    if (!dir.isDirectory() || !/^run-[a-zA-Z0-9_-]{1,64}$/.test(dir.name)) continue;
    const file = join(directory,dir.name,'summary.json');
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 4*1024*1024) continue;
      const s = JSON.parse(readFileSync(file,'utf8')), proof = s.evidence;
      if (s.version!==1 || s.tier!=='integration' || proof?.version!==1 || !count(proof.finishedAt) || proof.finishedAt>Date.now() ||
          (proof.before!==digest && proof.after!==digest)) continue;
      const value = describe(s,start,dir.name,paths);
      if (value.status==='failed' && proof.finishedAt>failureTime) {
        failureTime=proof.finishedAt;
        failure=value;
      }
      if (value.status==='passed') passTime=Math.max(passTime,proof.finishedAt);
      if (!latest || proof.finishedAt>latest.time ||
          (proof.finishedAt===latest.time && rank[value.status]>rank[latest.value.status])) {
        latest = {time:proof.finishedAt,value};
      }
    } catch { /* Incomplete, unreadable or malformed receipt. */ }
  }
  // A partial/other-range run can never clear a recorded failure.
  if (failure && failureTime>=passTime) return failure;
  return latest?.value ?? unknown;
}
