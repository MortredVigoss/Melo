// Native builds and signing are desktop operations. Only sanitized phase data enters task sync.
import { createHash } from 'node:crypto';
import { spawn } from '../runtime/childProcess.js';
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
  let folder;
  if (operation === 'show') {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('无效的发布记录');
    const path = join(area(home),job.id,key);
    await access(join(path,'request.json'));
    requireSuccess(await command('/usr/bin/open',['-R',join(path,'Recover.command')]));
    return { opened:true };
  }
  if (operation === 'prepare') {
    if (!targets.includes(target) || (target === 'iphone' && !deviceId.test(device)) || (target === 'mac' && device !== '')) throw new Error('请选择本机 Mac 或原 iPhone');
    const proof = await service.exportCandidate(id);
    if (target === 'iphone' && (!registered.iphoneOriginal || proof.nativeValidation?.headSha !== proof.headSha)) throw new Error('iPhone 发布需要原签名包和本候选的模拟器验收回执');
    key = digest([proof.headSha,target,device].join('/'));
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
        // A source-backed dev server can prepare artifacts. Installing Mac requires the real native app and home.
        const macApp = env.MELO_DESKTOP_BUNDLE || join(homedir(),'Applications/Melo.app');
        await atomicJSON(join(staging,'request.json'),{ id:job.id, target, device, head:proof.headSha, tree:proof.treeSha,
          gitDir:job.gitDir, home:await realpath(home), macApp, created:new Date().toISOString() });
        await rename(staging,folder).catch(e => { if (!['EEXIST','ENOTEMPTY'].includes(e.code)) throw e; });
      } finally { await rm(staging,{ recursive:true,force:true }); }
    }
  } else {
    if (!['install','resume','rollback'].includes(operation) || !/^[a-f0-9]{64}$/.test(key)) throw new Error('无效的发布操作');
    folder = join(area(home),job.id,key);
    const req = await load(join(folder,'request.json'));
    if (operation === 'rollback' && !await access(join(folder,'install-intent.json')).then(()=>true,()=>false)) throw new Error('此版本还没有覆盖安装记录');
    if (operation !== 'rollback' && !await access(join(folder,'install-intent.json')).then(()=>true,()=>false)) {
      const proof = await service.exportCandidate(id);
      if (proof.headSha !== req.head || proof.treeSha !== req.tree) throw new Error('候选版本已变化');
    }
    const status = await optional(join(folder,'status.json'));
    if (!status?.digest && operation === 'resume') operation = 'prepare';
    else if (!artifact || status?.digest !== artifact) throw new Error('请重新查看签名产物并确认');
  }
  if (pending.has(folder)) throw new Error('发布助手正在处理');
  pending.add(folder);
  try {
    // The helper opens its own log. It must survive the desktop shell and its owned Node child.
    const child = spawn('/usr/bin/python3',['-IB',join(folder,'controller.py'),folder,operation,artifact || ''],{
      detached:true, cwd:folder, stdio:'ignore', env:{ HOME:homedir(), PATH:'/usr/bin:/bin:/usr/sbin:/sbin', LANG:'en_US.UTF-8' },
    });
    await new Promise((resolve,reject) => { child.once('spawn',resolve); child.once('error',reject); });
    child.once('exit',() => pending.delete(folder)); child.unref();
    return { key, submitted:true };
  } catch (err) { pending.delete(folder); throw err; }
}
