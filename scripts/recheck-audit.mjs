// The historical manifest is immutable. Current differences and test selection
// are computed anew, including tests in callers that did not themselves change.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildTestImpact } from './test-impact.js';
import { discoverRunnableTests } from './test-discovery.js';

const git = (...args) => execFileSync('git',args,{encoding:'utf8', maxBuffer:8*1024*1024});
const sha = text => createHash('sha256').update(text).digest('hex');
const present = ref => spawnSync('git',['cat-file','-e',ref+'^{commit}'],{stdio:'ignore'}).status===0;
export function inventory() {
  const {start,end,groups} = JSON.parse(readFileSync('docs/audit/recheck-groups.json','utf8'));
  const baseline = readFileSync('docs/audit/recheck-scope.tsv','utf8').replaceAll('\r\n','\n');
  if (sha(baseline)!=='240ba24e26fd136a44c4f0e213e23026f7d4e57943d969e892d173f432cad84d')
    throw Error('Fixed recheck scope changed');
  const rows = baseline.trimEnd().split('\n').map(line=>{
    const [added,removed,file] = line.split('\t');
    return {file,added,removed};
  });
  return {start,end,groups,rows,baseline};
}

export function validate(groups,files) {
  const available=new Set(files);
  if (groups.length!==18) throw Error('Expected R01 through R18');
  for(const [i,row] of groups.entries()){
    if(row.id!=='R'+String(i+1).padStart(2,'0') || !row.expected || !row.tests.length)
      throw Error('Missing recheck group or acceptance condition');
    for(const path of row.tests){
      if(!existsSync(path) || (path.endsWith('.test.js') ? !available.has(path) :
          !/^(ios\/Tests\/.+Tests\.swift|android\/app\/src\/test\/.+Test\.kt)$/.test(path)))
        throw Error(row.id+' test not available: '+path);
    }
  }
}

export async function recheck(run) {
  const {start,end,groups,rows,baseline} = inventory();
  const {files}=await discoverRunnableTests();
  validate(groups,files);
  if(!present(start)||!present(end))throw Error('The two fixed revisions are needed to compare all original paths.');
  if(git('diff','--no-renames','--numstat',start,end)!==baseline)throw Error('Original Git range does not match the fixed inventory');
  const head=git('rev-parse','HEAD').trim();
  const impact=await buildTestImpact();
  if(impact.stale||impact.problems.length)throw Error('Check the dependency map before selecting tests.');
  const changed=new Set(git('diff','--no-renames','--name-only',end).trim().split('\n'));
  const available=new Set(files), chosen=new Set(groups.flatMap(group=>group.tests).filter(test=>available.has(test)));
  const scope=rows.map(row=>{
    const {file}=row;
    const tests=[...new Set([file,...(impact.reverse.get(file)||[])])].filter(name=>available.has(name));
    for(const test of tests)chosen.add(test);
    return {...row,state:!existsSync(file)?'absent':changed.has(file)?'changed':'same',tests,
      swift:Object.keys(impact.swiftSources).filter(s=>impact.swiftSources[s].includes(file))};
  });
  const directory='.tmp/audit-recheck';
  mkdirSync(directory,{recursive:true});
  const report={start,end,head,dirty:!!git('status','--porcelain').trim(),groups,scope,js:[...chosen].sort(),stages:[]};
  const save=()=>writeFileSync(directory+'/report.json',JSON.stringify(report,null,2)+'\n');
  save();
  console.log('固定范围 %d 个路径，%d 组规则，选中 %d 个 JS 测试文件。清单见 %s/report.json。',scope.length,groups.length,chosen.size,directory);
  if(!run)return;
  const commands=[
    ['shared',process.execPath,'scripts/build-agent-core.mjs','--check'],
    ['JS',process.execPath,'scripts/run-focused-tests.js',...report.js],
    ['Swift','python3','ios/scripts/test.py','--skip-js'],
    ['Android',process.execPath,'scripts/android.mjs','test'],
  ];
  for(const [label,command,...args] of commands) {
    const result=spawnSync(command,args,{stdio:'inherit'});
    report.stages.push({label,status:result.status,signal:result.signal});
    save();
    if(result.error)throw result.error;
    if(result.status!==0)throw Error(label+' recheck failed');
  }
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  if(process.argv.length>3 || (process.argv[2] && process.argv[2]!=='--test'))throw Error('Expected --test or no arguments');
  await recheck(process.argv[2]==='--test');
}
