import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, open, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Store complete logs without feeding thousands of passing assertions back
// into the terminal/agent context. Never cache success; a failed stage throws
// unless the caller asked for the record back (`allowFailure`) to decide — the
// daily runner uses that for the one isolated rerun of timeout-class failures,
// and records the rerun as its own stage so nothing is hidden.
export async function createStageRunner({root = process.cwd(), env = {...process.env}, emit = console.log} = {}) {
  const parent = resolve(root, '.tmp/test-runs');
  await mkdir(parent, {recursive:true});
  const directory = await mkdtemp(join(parent, 'run-'));
  const records = [];
  let sequence = 0;
  let reporting = Promise.resolve();
  const report = join(directory,'report.json');
  return {
    directory,
    records,
    async run(label, command, args, {allowFailure = false,signal,ownsDevice=false,activeUI} = {}) {
      const started = Date.now();
      const childEnv=activeUI?{...env,MELO_TEST_ACTIVE_UI:activeUI}:env;
      // Reserved before the first await: two stages of one group start in the same tick.
      const log = join(directory, `${++sequence}.log`);
      const handle = await open(log, 'w+');
      let tail = '';
      emit(`▶ ${label}`);
      let code;
      try {
        signal?.throwIfAborted();
        code = await new Promise((accept, reject) => {
          const group=Boolean(signal)&&process.platform!=='win32';
          const child = spawn(command, args, {cwd:root, env:childEnv, detached:group, stdio:['ignore',handle.fd,handle.fd]});
          const stop=()=>{
            // The UI script owns its simulator. Notify it directly so that its
            // cleanup subprocesses remain live. Other tasks own a process group.
            if(!child.pid)return;
            try{process.kill(group&&!ownsDevice?-child.pid:child.pid,'SIGTERM');}
            catch(error){if(error.code!=='ESRCH')emit('无法停止 '+label+' '+error.message);}
          };
          signal?.addEventListener('abort',stop,{once:true});
          child.once('error',reject);
          child.once('close',value=>{
            signal?.removeEventListener('abort',stop);
            accept(signal?.aborted?1:value??1);
          });
        });
      } catch (error) {
        code = 1; tail += `\n${error.message}`;
      } finally {
        if(code) {
          const size=(await handle.stat()).size;
          const buffer=Buffer.alloc(Math.min(size,12000));
          await handle.read(buffer,0,buffer.length,Math.max(0,size-buffer.length));
          tail=buffer.toString()+tail;
        }
        await handle.close();
      }
      const finished = Date.now();
      const record = {label, command, args, code, started, finished, seconds:(finished-started)/1000, log};
      records.push(record);
      // Concurrent completions must not truncate a newer report with an older snapshot.
      const writing = reporting.then(async()=>{
        await writeFile(report+'.tmp',JSON.stringify({records},null,2)+'\n');
        await rename(report+'.tmp',report);
      });
      reporting=writing.catch(()=>{});
      await writing;
      emit(`${code ? '✗' : '✓'} ${label} ${record.seconds.toFixed(2)}s · ${log}`);
      if(code && !allowFailure) { emit(tail); throw Error(`${label} failed (${code})`); }
      return {...record, tail};
    },
  };
}
