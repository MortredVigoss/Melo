import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { measure } from './contracts/harness.js';
import { checkCore } from './contracts/properties.js';
import { checkRecovery, checkTaskRecovery } from './contracts/recovery.js';
import { checkHosts } from './contracts/observations.js';
import { checkFiles } from './contracts/files.js';
import { checkProtocols } from './contracts/protocol.js';
import { checkRegressions } from './contracts/regression.js';

const { values } = parseArgs({options:{
  seed:{type:'string',default:'20261220'},replay:{type:'string'},
  json:{type:'boolean'},core:{type:'boolean'},regressions:{type:'boolean'},child:{type:'boolean'}
}});
if (values.core && values.regressions) throw Error('Select either --core or --regressions');
const seed=Number(values.seed);
if (!/^\d+$/.test(values.seed) || !Number.isSafeInteger(seed) || seed>0xffffffff)
  throw Error('Expected an unsigned 32-bit seed');
if (values.replay !== undefined && !/^[A-Za-z0-9_.+-]{1,120}$/.test(values.replay))
  throw Error('Expected a case ID from the report');

if (!values.child) {
  // Run this same script with each checkout as cwd. Credentials, model env,
  // application home, caches and writes are never shared across candidates.
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'melo-contract-')));
  try {
    const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),...process.argv.slice(2),'--child'],{
      stdio:'inherit', timeout:120000, env:{
        PATH:process.env.PATH,HOME:directory,TMPDIR:directory,MELO_HOME:join(directory,'home'),
        MELO_TEST_MODE:'1',MELO_DREAMING_ENABLED:'0',MELO_MOCK_RESPONSE:'fixture reply',
        MELO_CODEX_DISABLE_CLI_FALLBACK:'1',NODE_NO_WARNINGS:'1'
      }
    });
    if (child.error) throw child.error;
    process.exitCode=child.status ?? 2;
  } finally { rmSync(directory,{recursive:true,force:true}); }
} else {
  if (!process.env.MELO_TEST_MODE || !process.env.HOME?.includes('melo-contract-') ||
      process.env.MELO_HOME!==join(process.env.HOME,'home')) throw Error('Missing isolated environment');
  const started=performance.now();
  // Anchor literal references in the evaluated checkout so dependency selection
  // sees every edge even when an older checkout lacks this harness.
  const require = createRequire(join(process.cwd(),'scripts/verify-contracts.js'));
  const run=measure(seed,values.replay);
  const core=require('../shared/agent/index.js');
  if (values.regressions) {
    checkRegressions(run,{...core,...require('../shared/agent/retrieval/requestPolicy.js'),
      ...require('../shared/agent/interpretation/parse.js'),
      ...require('../shared/agent/interpretation/limits.js')},seed,values.replay);
  } else {
    checkCore(run,{...core,...require('../shared/agent/turnAccess.js')},seed);
    checkRecovery(run,core.evaluate);
  }
  if (!values.core && !values.regressions) {
    await checkTaskRecovery(run,require('../src/services/task/taskRunLifecycle.js'));
    await checkHosts(run,process.env.HOME);
    await checkFiles(run,process.env.HOME);
    await checkProtocols(run);
  }
  const report=run.report();
  report.elapsedMs=Math.round(performance.now()-started);
  if (values.json) console.log(JSON.stringify(report));
  else {
    console.table(report.groups);
    for (const result of report.results.filter(r=>!r.passed)) {
      console.log(JSON.stringify(result));
      console.log('node scripts/verify-contracts.js '+(values.regressions?'--regressions ':'')+'--seed '+seed+' --replay '+result.id);
    }
    if (values.regressions && values.replay && report.passed) console.log(JSON.stringify(report.results[0]));
    console.log('Seed '+seed+', '+report.results.length+' cases, '+report.elapsedMs+' ms');
  }
  if (!report.passed) process.exitCode=1;
}
