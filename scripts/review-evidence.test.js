import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TEST_ROOTS } from './test-discovery.js';
import { reviewEvidence, reviewSnapshot } from './review-evidence.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'melo-review-evidence-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const env = {
    PATH:process.env.PATH, HOME:root, GIT_CONFIG_NOSYSTEM:'1',
    GIT_AUTHOR_NAME:'Test', GIT_AUTHOR_EMAIL:'fixture@example.invalid',
    GIT_COMMITTER_NAME:'Test', GIT_COMMITTER_EMAIL:'fixture@example.invalid',
    MELO_TEST_NESTED:'1', MELO_TEST_CONCURRENCY:'1'
  };
  const git = (...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',env,stdio:'pipe'}).trim();
  const write = (path,value)=>writeFile(join(root,path),value);
  const commit = () => {
    git('add','-A');
    git('commit','-qm','fixture');
    return git('rev-parse','HEAD');
  };
  git('init','-q');
  await write('.git/info/exclude','.tmp/\n');
  await write('EVALUATION.md','rules');
  await write('keep.js','first');
  await write('to delete.js','delete');
  const base = commit();
  await rm(join(root,'to delete.js'));
  await write('keep.js','changed');
  const head = commit();
  const digest = await reviewSnapshot({root,ref:head});
  assert.match(digest,/^[a-f0-9]{64}$/);
  const inspect = () => reviewEvidence({root,base,head});
  const runs = join(root,'.tmp','test-runs');
  const receipt = async (id, patch={}, evidence={}) => {
    const directory = join(runs,'run-'+id);
    await mkdir(directory,{recursive:true});
    const summary = {
      version:1,tier:'integration',base,
      evidence:{version:1,base,all:false,before:digest,after:digest,finishedAt:id,...evidence},
      selected:1,total:2,ok:true,flaky:null,elapsedSeconds:2.1,platform:{name:'darwin',skipped:[]},
      js:{tests:3,pass:3,fail:0,skipped:0,cancelled:0,failures:[]},
      planned:['语法检查','JS 回归'],stages:[{label:'语法检查',code:0},{label:'JS 回归',code:0,log:'/secret-log'}],notRun:[],...patch
    };
    await writeFile(join(directory,'summary.json'),JSON.stringify(summary));
  };
  return {root,base,head,env,git,write,commit,digest,inspect,runs,receipt};
}

test('actual bytes, path and execution mode bind the evidence, including untracked source and review rules', async t=>{
  const {root,write,git,commit,digest,inspect,receipt} = await fixture(t);
  const snapshot = () => reviewSnapshot({root});
  assert.equal(await snapshot(),digest);
  await mkdir(join(root,'docs'));
  await write('docs/report.md','new evidence');
  await write('PROGRESS.md','handoff');
  assert.equal(await snapshot(),digest);
  await write('EVALUATION.md','revised rules');
  assert.notEqual(await snapshot(),digest);
  await write('EVALUATION.md','rules');
  await chmod(join(root,'keep.js'),0o755);
  assert.notEqual(await snapshot(),digest);
  await chmod(join(root,'keep.js'),0o644);
  await write('新增文件.js','new');
  const newSource = await snapshot();
  assert.notEqual(newSource,digest);
  git('add','新增文件.js');
  await write('新增文件.js','unstaged');
  assert.notEqual(await snapshot(),newSource);
  await write('新增文件.js','new');
  const tip = commit();
  assert.equal(await reviewSnapshot({root,ref:tip}),newSource);
  await receipt(1);
  assert.equal((await inspect()).status,'passed','target commit survives concurrent HEAD movement');
  assert.equal((await reviewEvidence({root,base:git('rev-parse','HEAD^'),head:tip})).status,'unknown');
});

test('missing Git, legacy reports, malformed files and another tree do not certify the candidate', async t=>{
  const {root,receipt,inspect,runs} = await fixture(t);
  assert.equal(await reviewSnapshot({root:join(root,'missing')}),null);
  assert.equal((await inspect()).status,'unknown');
  await receipt(1,{evidence:undefined});
  await receipt(2,{tier:'quick'});
  await receipt(3,{}, {before:'wrong',after:'wrong'});
  await receipt(4);
  await writeFile(join(runs,'run-4','summary.json'),'{');
  assert.equal((await inspect()).status,'unknown');
  await receipt(5,{}, {after:'different'});
  assert.equal((await inspect()).status,'partial');
  await receipt(6,{base:'0'.repeat(40)});
  assert.equal((await inspect()).status,'partial');
});

test('do not promote partial coverage, skipped stages, mismatched ranges or a later failure',async t=>{
  const {inspect,receipt,head} = await fixture(t);
  await receipt(1);
  const first = await inspect();
  assert.equal(first.status,'passed');
  assert.equal(first.js.pass,3);
  assert.equal(first.selected,1);
  assert.ok(!JSON.stringify(first).includes('secret'));
  for (const [id,patch,change] of [
    [2,{}, {base:head}], [3,{platform:{name:'linux',skipped:['Swift 回归']}}],
    [4,{notRun:['语法检查']}], [5,{planned:['JS 回归','语法检查','Swift 回归']}], [6,{stages:[]}],
    [7,{selected:0}], [8,{js:null}], [9,{js:{tests:3,pass:2,fail:0,skipped:1,cancelled:0}}],
    [10,{flaky:{passed:true}}], [11,{js:{tests:0,pass:0,fail:0,skipped:0,cancelled:0}}]
  ]) {
    await receipt(id,patch,change);
    assert.equal((await inspect()).status,'partial',String(id));
  }
  await receipt(12);
  await receipt(13,{ok:false,js:{tests:3,pass:2,fail:1,skipped:0,cancelled:0,failures:['secret']}});
  const failed = await inspect();
  assert.equal(failed.status,'failed');
  assert.equal(failed.run,'run-13');
  assert.ok(!JSON.stringify(failed).includes('secret'));
  await receipt(14,{platform:{name:'linux',skipped:['Swift 回归']}});
  assert.equal((await inspect()).status,'failed');
  await receipt(15);
  assert.equal((await inspect()).status,'passed');
  await receipt(16,{stages:[{label:'JS 回归',code:1}]});
  assert.equal((await inspect()).status,'failed');
});

test('only --all with every platform stage and all files can stand in for another base', async t=>{
  const {inspect,receipt} = await fixture(t);
  const all = {base:null,all:true};
  const planned=['语法检查','生成器与依赖预检','共享渲染资源预检','Android JVM / Lint / Debug / Release','Swift 编译','Swift 回归','JS 回归','设置浏览器验收'];
  const summary={planned,stages:planned.map(label=>({label,code:0})),base:'显式完整日常检查'};
  await receipt(1,{selected:2},all);
  assert.equal((await inspect()).status,'partial');
  await receipt(2,summary,all);
  assert.equal((await inspect()).status,'partial');
  await receipt(3,{...summary,selected:2},all);
  assert.equal((await inspect()).status,'passed');
});

test('daily runner binds a pre-commit integration to the eventual tree without changing its exit code', async t=>{
  const {root,env,write,commit,git,runs} = await fixture(t);
  for (const dir of TEST_ROOTS) await mkdir(join(root,dir),{recursive:true});
  await write('package.json','{"type":"module"}');
  await write('scripts/test-quarantine.json','{}');
  await write('scripts/check-syntax.js','');
  const base = commit();
  const script = fileURLToPath(new URL('./verify-daily.js',import.meta.url));
  const run = () => execFileSync(process.execPath,[script,'--base',base.slice(0,12)],{cwd:root,env,stdio:'pipe'});
  await write('src/one.test.js','import test from "node:test";test("check",()=>{});');
  run();
  const head = commit();
  assert.equal((await reviewEvidence({root,base,head})).status,'passed');
  const dir = (await readdir(runs)).find(name => name.startsWith('run-'));
  const first=JSON.parse(await readFile(join(runs,dir,'summary.json'),'utf8'));
  assert.equal(first.evidence.base,base);
  assert.equal(first.evidence.before,first.evidence.after);
  await write('src/one.test.js','throw new Error("planned fixture failure");');
  assert.throws(run,e=>e.status===1);
  commit();
  assert.equal((await reviewEvidence({root,base,head:git('rev-parse','HEAD')})).status,'failed');
});

test('omitting a required native stage from both the plan and its results does not grant credit',async t=>{
  const {root,base,write,commit,receipt}=await fixture(t);
  for(const path of ['ios/Melo/Example.swift','android/app/src/main/java/Example.kt','shared/agent/feature.js']) {
    await mkdir(join(root,path.slice(0,path.lastIndexOf('/'))),{recursive:true});
    await write(path,'source');
    const head=commit(), snapshot=await reviewSnapshot({root,ref:head});
    await receipt(path.split('/')[0],{}, {before:snapshot,after:snapshot,finishedAt:Date.now()});
    assert.equal((await reviewEvidence({root,base,head})).status,'partial',path);
    await rm(join(root,path));
  }
});

test('declared checkout CRLF for text matches the Git object, while edits and binary line endings still differ',async t=>{
  const {root,write,commit,git}=await fixture(t);
  await write('.gitattributes','*.cmd text eol=crlf\n*.bin -text\n');
  await write('delivery.cmd','one\ntwo\n');
  await write('sample.bin','one\ntwo\n');
  const head=commit();
  const expected=await reviewSnapshot({root,ref:head});
  assert.ok(expected);
  await rm(join(root,'delivery.cmd'));
  git('checkout',head,'--','delivery.cmd');
  assert.equal(await readFile(join(root,'delivery.cmd'),'utf8'),'one\r\ntwo\r\n');
  assert.equal(await reviewSnapshot({root}),expected);
  await write('delivery.cmd','one\r\nchanged\r\n');
  assert.notEqual(await reviewSnapshot({root}),expected);
  await write('delivery.cmd','one\r\ntwo\r\n');
  await write('sample.bin','one\r\ntwo\r\n');
  assert.notEqual(await reviewSnapshot({root}),expected);
});
