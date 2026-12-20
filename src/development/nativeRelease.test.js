import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { developmentCheckpoint } from './checkpoint.js';

const worker = fileURLToPath(new URL('./release/', import.meta.url));

test('mobile release checkpoint reports partial device success without exposing host controls', () => {
  const job = { id:'dev_fixture', agentId:'main', revision:7, goal:'update', commands:[], updatedAt:'2026-01-01', status:'awaiting_merge' };
  const releases = ['completed','waiting'].map((phase,i) => ({
    phase, target:i ? 'iphone' : 'mac', revision:2, updatedAt:'2026-02-01', device:'private-udid', detail:'/private/secret',
  }));
  const row = developmentCheckpoint(job,releases);
  assert.equal(row.status,'blocked');
  assert.equal(row.needsApproval,false);
  assert.match(row.checkpoint,/Mac · 覆盖完成/);
  assert.match(row.checkpoint,/iPhone · 需要处理/);
  assert.doesNotMatch(JSON.stringify(row),/private-udid|private\/secret/);
  assert.equal(developmentCheckpoint(job,[releases[0]]).status,'done');
});

test('release acceptance rejects external links and handles iOS build number rollover', () => {
  // Only the archive parser and the build-number allocator run here, on synthetic input.
  execFileSync('python3',['-IB','-c',`
import io, sys, tarfile, tempfile
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from build import extract,next_build
assert next_build('54','54.99.99') == '55.0.0'
with tempfile.TemporaryDirectory() as tmp:
 root = Path(tmp)
 archive = root/'input.tgz'
 with tarfile.open(archive,'w:gz') as tar:
  link = tarfile.TarInfo('Melo.app/escape')
  link.type = tarfile.SYMTYPE
  link.linkname = '../../outside'
  tar.addfile(link)
 try:
  extract(archive,root)
 except ValueError:
  pass
 else:
  raise AssertionError('external symlink accepted')
`, worker]);
});

test('intent cannot authorize an interrupted experiment after retirement, legacy recovery and explicit rollback remain available',async t=>{
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {validateNativeLaunch}=await import('./nativeRelease.js');
  const folder=await mkdtemp(join(tmpdir(),'melo-test-intent-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  await writeFile(join(folder,'install-intent.json'),'{}');
  await writeFile(join(folder,'request.json'),JSON.stringify({experiment:'a'.repeat(64)}));
  let calls=0;
  const job={id:'dev_fixture',iteration:{mode:'transfer'}};
  const service={async exportCandidate(id,flags){
    assert.equal(id,job.id);
    assert.deepEqual(flags,{forRelease:true});
    calls++;
    throw Error('retired');
  }};
  const check=operation=>validateNativeLaunch({operation,folder,job,service});
  for(const action of ['install','resume'])await assert.rejects(check(action),/retired/);
  assert.equal(await check('rollback'),'');
  await writeFile(join(folder,'request.json'),'{}');
  await assert.rejects(check('resume'),/retired/);
  delete job.iteration;
  assert.equal(await check('resume'),'');
  assert.equal(calls,3);
});

test('only the current protected helper accepts a frozen experiment, including on resume',async t=>{
  const {mkdtemp,realpath,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const root=await realpath(await mkdtemp(join(tmpdir(),'melo-test-release-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  // A child process gives homedir() an isolated root. Never invoke a helper.
  execFileSync(process.execPath,['--input-type=module','-e',`
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import assert from 'node:assert/strict';
const {validateNativeLaunch}=await import(process.argv[1]);
const dir=process.argv[2], root=process.argv[3];
assert.equal(homedir(),root);
const hash=x=>createHash('sha256').update(x).digest('hex');
const id='dev_'+randomUUID(),head='a'.repeat(40),tree='b'.repeat(40),binding='c'.repeat(64);
const home=join(root,'home'), dev=join(home,'development',id),gitDir=join(dev,'git');
const folder=join(root,'Library/Application Support/Melo/ReleaseControl/jobs',hash(home),id,hash(head+'/mac//promotion-v1'));
await mkdir(folder,{recursive:true});
await mkdir(gitDir,{recursive:true});
const registered={engineHashes:{}};
for(const file of ['controller.py','common.py','mac.py','phone.py','build.py','builder.py','local_build.py','local.sb','Recover.command']){
  const data=await readFile(join(dir,file));
  await writeFile(join(folder,file),data);
  registered.engineHashes[file]=hash(data);
}
const job={id,gitDir,headSha:head,treeSha:tree,iteration:{mode:'transfer'},promotion:{headSha:head,valid:true,binding}};
const proof={id,headSha:head,treeSha:tree,experiment:{binding,releaseEligible:true}};
const releaseProof={version:'promotion-v1',area:hash(home),candidate:{id,assessment:hash('assess'),holdout:hash('seed')},
  parent:null,bundle:hash(JSON.stringify(proof,null,2)+'\\n')};
const req={id,gitDir,experiment:binding,head,tree,home,releaseProof,target:'mac',device:''};
const raw=JSON.stringify(req);
await writeFile(join(folder,'request.json'),raw);
await writeFile(join(folder,'install-intent.json'),'{}');
await writeFile(join(dev,'assessment.json'),'assess');
await writeFile(join(dev,'holdout-seed'),'seed');
const check=()=>validateNativeLaunch({operation:'resume',job,home,folder,registered,service:{exportCandidate:async()=>proof}});
assert.equal(await check(),hash(raw));
await writeFile(join(dev,'holdout-seed'),'other');
await assert.rejects(check,/凭据/);
await writeFile(join(dev,'holdout-seed'),'seed');
await writeFile(join(folder,'controller.py'),'legacy');
registered.engineHashes['controller.py']=hash('legacy');
await assert.rejects(check,/助手/);
`,new URL('./nativeRelease.js',import.meta.url).href,worker,root],{env:{HOME:root,PATH:process.env.PATH}});
});

test('detached helper rejects drift after approval or backup before either effect, without preventing rollback',()=>{
  execFileSync('python3',['-IB','-c',`
import sys, tempfile, hashlib, json
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,sys.argv[1])
import common, controller, mac, phone, build
from common import save, read, filehash, verify_experiment, installation_authority

def reject(fn):
    try:
        fn()
    except (ValueError,FileExistsError):
        return
    raise AssertionError('expired grant accepted')

with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp).resolve()
    common.ROOT=controller.ROOT=mac.ROOT=root/'control'
    controller.CONFIG=common.ROOT/'host.json'
    save(controller.CONFIG,{})
    home=root/'home'
    jid='dev_'+'1'*36
    jobdir=home/'development'/jid
    gitdir=jobdir/'git'
    gitdir.mkdir(parents=True)
    head='a'*40
    token='b'*64
    tree='c'*40
    status={'promotable':True}
    grant={'valid':True,'binding':token,'headSha':head}
    run='2'*36
    save(jobdir/'runs'/(run+'.json'),{'exitCode':0})
    log=jobdir/'runs'/(run+'.log')
    log.write_bytes(b'ok')
    tests=[{'id':run,'headSha':head,'treeSha':tree,'status':'passed','exitCode':0,
      'receiptHash':filehash(jobdir/'runs'/(run+'.json')),'logHash':filehash(log)}]
    job={'id':jid,'treeSha':tree,'headSha':head,'gitDir':str(gitdir),'status':'awaiting_merge','tests':tests,
         'promotion':grant,'manualReview':{'headSha':head},
         'iteration':{'mode':'transfer','assessment':status,'comparisonState':'recorded'}}
    def authorize(active=True):
        grant['valid']=active
        save(jobdir/'job.json',job)
    authorize()
    save(jobdir/'assessment.json',{'binding':token,'summary':status})
    save(jobdir/'holdout-seed',{'seed':1})
    bundle=jobdir/'candidate-bundle.json'
    save(bundle,dict(id=jid,headSha=head,treeSha=tree,tests=tests,experiment=dict(binding=token,releaseEligible=True)))
    sha=lambda s:hashlib.sha256(s.encode()).hexdigest()
    proof={'version':'promotion-v1','area':sha(str(home)),'parent':None,'bundle':filehash(bundle),
      'candidate':{'id':jid,'assessment':filehash(jobdir/'assessment.json'),'holdout':filehash(jobdir/'holdout-seed')}}
    dest=root/'Melo.app'
    current={'id':jid,'home':str(home),'gitDir':str(gitdir),'experiment':token,'releaseProof':proof,
        'head':head,'tree':tree,'macApp':str(dest),'target':'mac','device':''}
    folder=common.ROOT/'jobs'/proof['area']/jid/sha(head+'/mac//promotion-v1')
    save(folder/'request.json',current)
    verify_experiment(folder,current)
    with installation_authority(folder,current):
        assert (jobdir/'lock'/'owner.json').exists()
    assert not (jobdir/'lock').exists()
    log.write_bytes(b'changed')
    reject(lambda:verify_experiment(folder,current))
    log.write_bytes(b'ok')
    grant['retiredAt']='now'
    authorize()
    reject(lambda:verify_experiment(folder,current))
    del grant['retiredAt']
    authorize()
    save(folder/'status.json',{'digest':'new'})
    save(folder/'install-intent.json',dict(previous='old',slot=str(root/'slot'),backup=str(root/'backup'),digest='new'))
    sys.argv=['controller.py',str(folder),'resume','new',filehash(folder/'request.json')]
    with patch.object(controller,'seal',return_value='new'), patch.object(controller,'confirm',side_effect=lambda *_:authorize(False)), patch.object(mac,'deploy') as deploy, patch.object(controller.traceback,'print_exc'):
        controller.main(folder,'resume')
        assert not deploy.called and read(folder/'status.json')['phase']=='waiting'
    with patch.object(controller,'seal',return_value='new'), patch.object(controller,'confirm'), patch.object(mac,'rollback') as rollback:
        controller.main(folder,'rollback')
        assert rollback.called and read(folder/'status.json')['phase']=='rolled_back'
    authorize()
    def stage(s):
        if s=='installing':authorize(False)
    with patch.object(mac,'seal',side_effect=lambda p:'old' if p==dest else 'new'), patch.object(mac,'stop'), patch.object(mac,'run'), patch.object(mac,'swap') as swap, patch.object(mac,'inventory',return_value={}), patch.object(mac,'plist',return_value={'CFBundleIdentifier':'com.melo.desktop'}):
        reject(lambda:mac.deploy(folder,dict(current,digest='new'),{},None,stage))
        assert not swap.called
    authorize()
    current.update(target='iphone',device='0'*40)
    folder=common.ROOT/'jobs'/proof['area']/jid/sha(head+'/iphone/'+'0'*40+'/promotion-v1')
    save(folder/'request.json',current)
    verify_experiment(folder,current)
    old=root/'old'
    app=root/'new'
    def plist(path):
        return dict(CFBundleVersion='1' if path.parent==old else '2',CFBundleShortVersionString='1',CFBundleExecutable='Melo')
    with patch.object(build,'phone_identity',return_value=('test','team',{})),patch.object(phone,'baseline',return_value=old),patch.object(phone,'installed',return_value=dict(version='1',bundleVersion='1')),patch.object(phone,'plist',side_effect=plist),patch.object(phone,'quiesce'),patch.object(phone,'capture',return_value={}),patch.object(phone,'ctl') as ctl:
        reject(lambda:phone.deploy(folder,dict(current,digest='new'),{'iphoneBundle':'test'},app,stage))
        assert not ctl.called
    plain={'head':head,'target':'mac','device':''}
    assert verify_experiment(root/sha(head+'/mac/'),plain)==[]
`,worker]);
});
