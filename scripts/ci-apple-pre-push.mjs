// Installed in this repository's private Git directory. No code is loaded from
// the working tree at push time, including when pushing from another worktree.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,copyFileSync,mkdirSync,existsSync,renameSync,unlinkSync,lstatSync,symlinkSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {reviewSnapshot} from './review-evidence.mjs';

const self=fileURLToPath(import.meta.url);
const repo='MortredVigoss/Melo', variable='MELO_APPLE_VERIFICATION';
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:'pipe'}).trim();
const area=()=>resolve(git('rev-parse','--git-common-dir'),'melo-apple');
const keys=['nativeShell','swift','macFileSafety','taskReplay','iosBuild',
  'testSaveKeyThenReopenAndUseConnection','testAQuestionOutlivesARestartAndATappedAnswerGoesOn'];

export function meloOrigin(url) {
  try {
    const parsed=new URL(url);
    return parsed.protocol==='https:'&&parsed.host==='github.com'&&
      !parsed.username&&!parsed.password&&!parsed.search&&!parsed.hash&&
      ["/"+repo,"/"+repo+".git"].includes(parsed.pathname)&&parsed.href===url;
  } catch {return false;}
}

export function pushTarget(remote,url,stdin) {
  if(remote!=='origin'||!meloOrigin(url))return null;
  const updates=stdin.trim().split(/\r?\n/);
  if(updates.length!==1)return null;
  const match=/^\S+ ([a-f0-9]{40}) refs\/heads\/master ([a-f0-9]{40})$/.exec(updates[0]);
  if(!match||/^0+$/.test(match[1])||/^0+$/.test(match[2])||match[1]===match[2])return null;
  return {head:match[1],base:match[2]};
}

export function publicReceipt(record,{head,tree,base,source},now=Date.now()) {
  if(!source||record?.source!==source||record.version!==1||record.base!==base||record.status!=='passed'||
     record.platform!=='darwin'||!/^[a-f0-9]{16}$/.test(record.selection)||
     !Number.isSafeInteger(record.completed)||record.completed>now||now-record.completed>86400000)return null;
  const checks=Object.fromEntries(keys.filter(k=>record.checks?.[k]==='passed').map(k=>[k,'passed']));
  if(!Object.keys(checks).length)return null;
  return {version:1,repository:repo,base,head,tree,proof:'tested-'+tree+'-'+record.selection,
    verifiedAt:new Date(record.completed).toISOString(),platform:'darwin',status:'passed',checks};
}

function install() {
  const home=area(),hook=resolve(home,'../hooks/pre-push');
  if(!meloOrigin(git('remote','get-url','--push','origin')))throw Error('Unexpected origin');
  if(git('config','--get-regexp','^core\\..*').match(/^core\.hookspath /im))throw Error('Custom hooks path already configured');
  const legacy='#!/bin/sh\n# Melo Apple receipt v1\nexec node "$(dirname "$0")/../melo-apple/ci-apple-pre-push.mjs" "$@"\n';
  // GUI Git clients often launch without nvm or Homebrew on PATH. Resolve the
  // tools at install time and propagate publisher failures to Git.
  const content=`#!/bin/sh
# Melo Apple receipt v2
home="$(dirname "$0")/../melo-apple"
export PATH="$home:$PATH"
exec node "$home/ci-apple-pre-push.mjs" "$@"
`;
  if(existsSync(hook)&&(lstatSync(hook).isSymbolicLink()||![content,legacy].includes(readFileSync(hook,'utf8'))))throw Error('Refusing to replace an existing hook');
  const gh=execFileSync('/usr/bin/which',['gh'],{encoding:'utf8'}).trim();
  mkdirSync(home,{recursive:true,mode:0o700});
  mkdirSync(dirname(hook),{recursive:true});
  for(const name of ['review-evidence.mjs','ci-apple-pre-push.mjs']) {
    const next=join(home,name+'.'+process.pid);
    copyFileSync(join(dirname(self),name),next);
    renameSync(next,join(home,name));
  }
  for(const [name,tool] of [['node',process.execPath],['gh',gh]]) {
    const next=join(home,name+'.'+process.pid);
    symlinkSync(tool,next);
    renameSync(next,join(home,name));
  }
  const next=hook+'.'+process.pid;
  writeFileSync(next,content,{mode:0o755,flag:'wx'});
  renameSync(next,hook);
  git('config','--local','melo.appleReceipts','true');
  console.log('Melo Apple receipt sync enabled in this Git repository.');
}

export function publish(receipt,execute=execFileSync) {
  const gh=(args,input)=>execute('gh',args,{input,encoding:'utf8',stdio:'pipe',timeout:20000});
  const value=JSON.stringify(receipt);
  gh(['variable','set',variable,'--repo','github.com/'+repo],value);
  const read=gh(['api','--hostname','github.com','repos/'+repo+'/actions/variables/'+variable,'--jq','.value']);
  if(read.trim()!==value)throw Error('Receipt readback failed');
}

async function sync([remote,url]) {
  const target=pushTarget(remote,url,readFileSync(0,'utf8'));
  if(!target||git('config','--local','--get','melo.appleReceipts')!=='true')return;
  const {head,base}=target;
  const [tree,...parents]=git('show','-s','--format=%T %P',head).split(' ');
  if(parents.length!==1)return;
  git('merge-base','--is-ancestor',base,head);
  const source=await reviewSnapshot({root:process.cwd(),ref:head});
  const file=join(area(),base+'-'+source+'.json');
  const record=source&&existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null;
  const receipt=publicReceipt(record,{head,tree,base,source});
  if(!receipt) {
    if(record)throw Error('Missing confirmation for recorded checks');
    console.log('Melo: no matching Apple receipt. CI will run selected checks.');
    return;
  }
  const lock=join(area(),'publishing');
  writeFileSync(lock,head,{mode:0o600,flag:'wx'});
  try {
    publish(receipt);
    console.log('Melo: synced and verified Apple receipt for '+head.slice(0,12)+' ('+Object.keys(receipt.checks).length+' checks).');
  } finally {unlinkSync(lock);}
}

if(process.argv[1]&&resolve(process.argv[1])===self) {
  if(process.argv.length===3&&process.argv[2]==='--install')install();
  else await sync(process.argv.slice(2)).catch(()=>{
    console.error('Melo: Apple receipt is incomplete, expired, or could not be synced. Push stopped.');
    process.exitCode=1;
  });
}
