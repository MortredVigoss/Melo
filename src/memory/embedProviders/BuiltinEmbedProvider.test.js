import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BuiltinEmbedProvider,stopBuiltinEmbeddings } from './BuiltinEmbedProvider.js';
import { getEmbeddingProvider,REGISTRY,_resetEmbeddingProviderForTests } from './createEmbeddingProvider.js';

test('missing built-in assets report unavailable instead of using another service',async()=>{
  const provider=new BuiltinEmbedProvider({modelDir:'/nonexistent/melo-model'});
  assert.equal(await provider.isAvailable(),false);assert.equal(await provider.embed('memory'),null);
});
test('default retrieval never probes external software or cloud fallback',async()=>{
  const savedEnv={...process.env};
  const savedFactories=new Map(REGISTRY);
  let externalCalls=0;
  try {
    delete process.env.MELO_EMBED_PROVIDER;
    process.env.MELO_EMBED_MODEL_DIR='/nonexistent/melo-model';
    for(const name of ['ollama','openai','http']) REGISTRY.set(name,()=>{externalCalls++;return {isAvailable:async()=>true};});
    _resetEmbeddingProviderForTests();
    assert.equal(await getEmbeddingProvider(),null);
    assert.equal(externalCalls,0);
  }finally{
    for(const name of ['MELO_EMBED_PROVIDER','MELO_EMBED_MODEL_DIR']) {
      if(savedEnv[name]===undefined) delete process.env[name]; else process.env[name]=savedEnv[name];
    }
    for(const [name,factory] of savedFactories) REGISTRY.set(name,factory);
    _resetEmbeddingProviderForTests();
  }
});
test('bundled model performs real Chinese semantic retrieval without network',async t=>{
  const provider=new BuiltinEmbedProvider();
  if(!await provider.isAvailable()){t.skip('Run the build-time prepare-memory-model script first');return;}
  try {
    const q=await provider.embed('用户喜欢什么饮料？');
    const relevant=await provider.embed('我更喜欢喝茶，不喜欢咖啡。');
    const unrelated=await provider.embed('项目使用 TypeScript，部署在本地。');
    assert.equal(q.length,1024);assert.ok([...q.slice(384)].every(n=>n===0));
    const dot=(a,b)=>a.reduce((s,n,i)=>s+n*b[i],0);
    assert.ok(dot(q,relevant)>dot(q,unrelated)+0.03);
  }finally{await stopBuiltinEmbeddings();}
});

test('native worker drains pending inference and can restart after graceful disposal',async t=>{
  const provider=new BuiltinEmbedProvider();
  assert.equal(await provider.isAvailable(),true,'built-in model assets must be prepared for this acceptance');
  t.after(stopBuiltinEmbeddings);
  for(let round=0;round<3;round++){
    const pending=provider.embed('A queued memory request');
    await new Promise(resolve=>setImmediate(resolve));
    const stopping=stopBuiltinEmbeddings();
    assert.equal((await pending)?.length,1024,'shutdown must not discard queued inference');
    await stopping;
  }
  assert.equal((await provider.embed('New request after restart'))?.length,1024);
});

// The native runtime keeps a database and a device id under the user's home as soon as its usage
// reporting is on. Its folder is therefore the proof, not the switch that Melo sets.
test('the native runtime does not report its use, whichever thread starts it',async t=>{
  assert.equal(await new BuiltinEmbedProvider().isAvailable(),true,'built-in model assets must be prepared for this acceptance');
  const root=await mkdtemp(join(tmpdir(),'melo-embed-home-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const provider=JSON.stringify(new URL('./BuiltinEmbedProvider.js',import.meta.url).href);
  const embed=`const {BuiltinEmbedProvider,stopBuiltinEmbeddings}=await import(${provider});const v=await new BuiltinEmbedProvider().embed('memory');await new Promise(r=>setTimeout(r,500));await stopBuiltinEmbeddings();if(v?.length!==1024)throw new Error('no vector');`;
  const inWorker=`await import(${JSON.stringify(new URL('../../runtime/derivedIndexing.js',import.meta.url).href)});const {Worker}=await import('node:worker_threads');await new Promise((done,fail)=>{const w=new Worker(new URL('data:text/javascript,'+encodeURIComponent(${JSON.stringify(embed)})));w.on('error',fail);w.on('exit',code=>code?fail(new Error('exit '+code)):done());});`;
  await Promise.all([['main',embed],['worker',inWorker]].map(async([name,code])=>{
    const home=join(root,name),env={...process.env,HOME:home,XDG_CACHE_HOME:join(home,'cache'),MELO_HOME:join(home,'melo')};
    for(const key of ['ORT_DISABLE_TELEMETRY','NODE_TEST_CONTEXT'])delete env[key];
    await promisify(execFile)(process.execPath,['--input-type=module','-e',code],{env,timeout:60_000});
    const left=await readdir(home,{recursive:true}).catch(()=>[]);
    assert.deepEqual(left.filter(path=>/microsoft|onnxruntime|deviceid/iu.test(path)),[],name);
  }));
});

test('an idle load shares the real worker with a live request, releasing only unused warmups',async t=>{
  t.after(stopBuiltinEmbeddings);
  const p=new BuiltinEmbedProvider();
  const w=p.warm();
  const v=p.embed('parallel first user input');
  assert.equal(await w,true);
  assert.equal((await v)?.length,p.dims);
  assert.equal(p.releaseUnused(),false);
  await stopBuiltinEmbeddings();
  assert.equal(await p.warm(),true);
  assert.equal(p.releaseUnused(),true);
  assert.equal(await new BuiltinEmbedProvider({modelDir:'/not-a-model'}).warm(),false);
});
