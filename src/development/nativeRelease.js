// Native builds and signing are desktop operations. Only sanitized phase data enters task sync.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicJSON } from './store.js';
import { command, requireSuccess } from './process.js';

const control = join(homedir(), 'Library/Application Support/Melo/ReleaseControl');
const targets = ['mac', 'iphone'];
const trustedFiles = ['controller.py', 'common.py', 'build.py', 'builder.py', 'phone.py', 'mac.py', 'local_build.py', 'local.sb', 'Recover.command'];
const pending = new Set();
const deviceId = /^[a-f0-9]{8}-[a-f0-9]{16}$|^[a-f0-9]{40}$/i;
const digest = value => createHash('sha256').update(value).digest('hex');
const load = async path => JSON.parse(await readFile(path, 'utf8'));
const optional = async path => load(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
const area = home => join(control, 'jobs', digest(home));

// A release folder persists across application restarts. An install intent
// describes the work in progress; it never extends an RSI approval.
const guardVersion = 'promotion-v1';
const candidateKey = ({head, target, device, experiment}) =>
  digest([head,target,device,...(experiment ? [guardVersion] : [])].join('/'));

async function freezeExperiment(home, job, proof) {
  if (!job.iteration && !proof.experiment) return null;
  const binding=proof.experiment?.binding;
  if (job.iteration?.mode !== 'transfer' || !proof.experiment?.releaseEligible ||
      !/^[a-f0-9]{64}$/.test(binding) || job.promotion?.binding !== binding ||
      job.promotion?.valid !== true || job.promotion?.retiredAt || job.promotion?.headSha !== proof.headSha ||
      job.headSha !== proof.headSha || job.treeSha !== proof.treeSha || job.id !== proof.id)
    throw Error('未核实本次改进的晋级记录');
  const root=await realpath(home);
  const freeze = async id => {
    if (!/^dev_[a-f0-9-]{36}$/.test(id)) throw Error('无效的晋级作业');
    const folder=join(root,'development',id);
    if (await realpath(folder)!==folder) throw Error('晋级作业目录已变化');
    return {id, assessment:digest(await readFile(join(folder,'assessment.json'))),
      holdout:digest(await readFile(join(folder,'holdout-seed')))};
  };
  const ancestor=job.iteration.predecessor;
  return {version:guardVersion, area:digest(home), candidate:await freeze(job.id),
    parent:ancestor ? await freeze(ancestor) : null, bundle:digest(JSON.stringify(proof,null,2)+'\n')};
}

// A pre-upgrade engine cannot recheck consent after it detaches. Never patch
// the operator's registered copy or invalidate an older recovery path.
async function checkHelper(folder,registered) {
  for(const name of trustedFiles) {
    const expected=registered.engineHashes?.[name];
    if (!expected || digest(await readFile(join(folder,name)))!==expected ||
        (['controller.py','common.py','mac.py','phone.py'].includes(name) &&
        digest(await readFile(new URL('./release/'+name,import.meta.url)))!==expected))
      throw Error('请用当前受信任的发布助手重新登记工具链并重新准备候选，已有备份和回滚入口仍可用');
  }
}

export async function validateNativeLaunch({operation,folder,job,home,registered,service,prepared}) {
  if (operation === 'rollback') return '';
  const raw=await readFile(join(folder,'request.json'));
  const request=JSON.parse(raw);
  const guarded=!!(job.iteration || request.experiment || request.releaseProof);
  if (!guarded && await access(join(folder,'install-intent.json')).then(()=>true,()=>false)) return '';
  const proof = prepared || await service.exportCandidate(job.id,{forRelease:true});
  if (proof.headSha!==request.head || proof.treeSha!==request.tree ||
      (request.experiment || null)!==(proof.experiment?.binding || null)) throw Error('候选版本已变化');
  if (!guarded) return '';
  const expected=await freezeExperiment(home,job,proof);
  if (!expected || request.id !== job.id || request.home!==await realpath(home) ||
      request.gitDir!==job.gitDir || await realpath(job.gitDir)!==join(request.home,'development',job.id,'git') ||
      folder!==join(area(home),job.id,candidateKey(request)) || await realpath(folder)!==folder ||
      JSON.stringify(request.releaseProof)!==JSON.stringify(expected)) throw Error('改进实验凭据已变化，请重新准备候选');
  await checkHelper(folder,registered);
  return digest(raw);
}

export async function nativeBuilderConfig() {
  return optional(join(control, 'host.json'));
}

export async function releaseDevices() {
  if (process.platform !== 'darwin') throw new Error('需要在 Mac 上连接 iPhone');
  const r = await command('/usr/bin/xcrun',['devicectl','list','devices','--quiet','--timeout','10','--json-output','-'],{ timeoutMs: 15000 });
  const rows = JSON.parse(requireSuccess(r)).result.devices;
  return rows.filter(d => d.hardwareProperties?.deviceType === 'iPhone' && deviceId.test(d.hardwareProperties.udid))
    .map(d => ({ id: d.hardwareProperties.udid, name: d.deviceProperties?.name || 'iPhone' }));
}

export async function releasesFor(home, id) {
  if (!/^dev_[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid job ID');
  const dir = join(area(home), id);
  const names = await readdir(dir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  return Promise.all(names.filter(n => /^[a-f0-9]{64}$/.test(n)).sort().map(async name => {
    const path = join(dir,name), req = await load(join(path,'request.json'));
    const canRecover = await access(join(path,'install-intent.json')).then(()=>true,()=>false);
    const status = await optional(join(path,'status.json')) || { phase:'interrupted', revision:0, updatedAt:req.created };
    if (status.pid && !['completed','rolled_back','ready','waiting'].includes(status.phase)) {
      try { process.kill(status.pid,0); } catch (error) { if (error.code === 'ESRCH') status.phase = 'interrupted'; }
    }
    return { key:name, canRecover, target:req.target, device:req.device, head:req.head, ...status };
  }));
}

export const releasePhase = {
  preparing:'准备构建', building:'隔离构建', signing:'签名', ready:'等待安装确认', approval:'等待系统确认',
  backing_up:'备份与核对', installing:'覆盖安装', verifying:'首启与数据核验', completed:'覆盖完成',
  waiting:'需要处理', interrupted:'执行已中断', recovering:'正在恢复旧版', rolled_back:'已恢复旧版',
};

export async function releaseAction({ service, home, env }, { id, operation, target, device = '', key, artifact }) {
  if (process.platform !== 'darwin' || env.MELO_TEST_MODE === '1') throw new Error('正式发布需要 Mac 桌面应用');
  const registered = await nativeBuilderConfig();
  if (!registered?.worker) throw new Error('请先登记本机构建工具链');
  const job = await service.read(id);
  let folder, prepared;
  if (operation === 'show') {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('无效的发布记录');
    const path = join(area(home),job.id,key);
    await access(join(path,'request.json'));
    requireSuccess(await command('/usr/bin/open',['-R',join(path,'Recover.command')]));
    return { opened:true };
  }
  if (operation === 'prepare') {
    if (!targets.includes(target) || (target === 'iphone' && !deviceId.test(device)) || (target === 'mac' && device !== '')) throw new Error('请选择本机 Mac 或原 iPhone');
    const proof = prepared = await service.exportCandidate(id,{forRelease:true});
    const releaseProof=await freezeExperiment(home,job,proof);
    if (target === 'iphone' && (!registered.iphoneOriginal || proof.nativeValidation?.headSha !== proof.headSha)) throw new Error('iPhone 发布需要原签名包和本候选的模拟器验收回执');
    key = candidateKey({head:proof.headSha,target,device,experiment:releaseProof});
    folder = join(area(home),job.id,key);
    const parent = join(area(home),job.id);
    await mkdir(parent,{ recursive:true, mode:0o700 });
    if (!await optional(join(folder,'request.json'))) {
      const staging = await mkdtemp(join(parent,'.preparing-'));
      try {
        if (!registered.engine) throw new Error('请登记本地发布助手');
        for (const name of trustedFiles) {
          const frozen = join(staging,name);
          await copyFile(join(registered.engine,name),frozen);
          if (digest(await readFile(frozen)) !== registered.engineHashes?.[name]) throw new Error('发布助手摘要不匹配');
        }
        if (releaseProof) await checkHelper(staging,registered);
        // A source-backed dev server can prepare artifacts. Installing Mac requires the real native app and home.
        const macApp = env.MELO_DESKTOP_BUNDLE || join(homedir(),'Applications/Melo.app');
        await atomicJSON(join(staging,'request.json'),{ id:job.id, target, device, head:proof.headSha, tree:proof.treeSha,
          experiment:proof.experiment?.binding || null, releaseProof,
          gitDir:job.gitDir, home:await realpath(home), macApp, created:new Date().toISOString() });
        await rename(staging,folder).catch(e => { if (!['EEXIST','ENOTEMPTY'].includes(e.code)) throw e; });
      } finally { await rm(staging,{ recursive:true,force:true }); }
    }
  } else {
    if (!['install','resume','rollback'].includes(operation) || !/^[a-f0-9]{64}$/.test(key)) throw new Error('无效的发布操作');
    folder = join(area(home),job.id,key);
    await access(join(folder,'request.json'));
    if (operation === 'rollback' && !await access(join(folder,'install-intent.json')).then(()=>true,()=>false)) throw new Error('此版本还没有覆盖安装记录');
    const status = await optional(join(folder,'status.json'));
    if (!status?.digest && operation === 'resume') operation = 'prepare';
    else if (!artifact || status?.digest !== artifact) throw new Error('请重新查看签名产物并确认');
  }
  const requestHash=await validateNativeLaunch({operation,folder,job,home,registered,service,prepared});
  if (pending.has(folder)) throw new Error('发布助手正在处理');
  pending.add(folder);
  try {
    // The helper opens its own log. It must survive the desktop shell and its owned Node child.
    const child = spawn('/usr/bin/python3',['-IB',join(folder,'controller.py'),folder,operation,artifact || '',requestHash],{
      detached:true, cwd:folder, stdio:'ignore', env:{ HOME:homedir(), PATH:'/usr/bin:/bin:/usr/sbin:/sbin', LANG:'en_US.UTF-8' },
    });
    await new Promise((resolve,reject) => { child.once('spawn',resolve); child.once('error',reject); });
    child.once('exit',() => pending.delete(folder)); child.unref();
    return { key, submitted:true };
  } catch (err) { pending.delete(folder); throw err; }
}
