import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { candidateFileOperation } from './candidateFiles.js';
import { digest } from './runner.js';
import { guidePath } from './transferPlan.js';

// Never import repository code into the controller. The worker receives the
// pinned module and the selected page, without the job checkout or Git history.
const command = `
import { readFile } from 'node:fs/promises';
const {driver,goal,source,path}=JSON.parse(await readFile('/workspace/invocation.json','utf8'));
const {guide}=await import('data:text/javascript;base64,'+driver);
const advice=guide({goal,source,path});
if(typeof advice!=='string'||!advice.trim()||Buffer.byteLength(advice)>800) process.exit(2);
process.stdout.write(JSON.stringify(advice));`;

export async function baselineDiagnoser({ job, git, execute, signal, authorize, save }) {
  if (job.iteration) return null;
  const base = job.baseSha;
  const entry = await git.privateGit(job, ['ls-tree','-l',base,'--',guidePath]);
  const match = /^100(?:644|755) blob [a-f0-9]+ +(\d+)\t(.+)$/.exec(entry);
  if (!match || match[2] !== guidePath || Number(match[1]) > 16384) return null;
  const module = await git.privateGit(job, ['show',base+':'+guidePath], {raw:true});
  if (!module.trim() || Buffer.byteLength(module)!==Number(match[1])) return null;
  const hash = digest(module), driver = Buffer.from(module).toString('base64');
  const workspace = job.workspace, folder = dirname(workspace), goal = job.goal;
  async function check() {
    await authorize(job);
    signal.throwIfAborted();
    if (job.baseSha!==base || job.workspace!==workspace || job.goal!==goal || job.iteration)
      throw Error('Development guide scope changed');
  }
  return async function diagnose(path) {
    if (typeof path!=='string' || path.length>512 || path==='@evidence' || /[\p{Cc}\p{Cf}]/u.test(path))
      throw Error('Expected a relative source path');
    await check();
    const page = await candidateFileOperation(workspace,'read',{path,limit:12000});
    if (typeof page.content!=='string') throw Error('Select a source file');
    const empty = await mkdtemp(join(folder,'diagnosis-'));
    try {
      await check();
      const receipt = await execute(['node','--input-type=module','-e',command], {
        workspace:empty, gitDir:null, collectChanges:false, timeoutMs:15000,
        input:{driver,goal,path:page.path,source:page.content},
      });
      if (receipt.status!=='passed' || receipt.exitCode!==0 || receipt.cleanupWarning ||
          !/^[a-f0-9-]{36}$/.test(receipt.id)) throw Error('Isolated diagnosis failed');
      const log = await readFile(join(folder,'runs',receipt.id+'.log'),'utf8');
      let advice;
      if (log.length<=5000 && receipt.logHash===digest(log)) {
        try { advice=JSON.parse(log); } catch { /* Never echo worker output in errors. */ }
      }
      if (typeof advice!=='string' || !advice.trim() || Buffer.byteLength(advice)>800)
        throw Error('Invalid diagnostic output');
      await check();
      job.guideUsage={hash,count:job.guideUsage?.hash===hash ? job.guideUsage.count+1 : 1};
      await save(job);
      await check();
      return {untrustedAdvice:advice,sourceTruncated:page.nextOffset!==null};
    } finally {
      await rm(empty,{recursive:true,force:true});
    }
  };
}
