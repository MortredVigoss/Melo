# 真实模型配对测试的运行脚本

对应[实测记录](../contracts-live-20261220.md)和[任务与逐题结果](contracts-live-20261220.json)。此处仅存档，不属于应用启动或测试流程。重新执行会使用 Codex 登录额度。不要在正式数据目录运行。

## 运行环境

本轮使用 macOS 与 Node 22.22.2。两个 Git 检出分别是 704d01f3 与 a612689f，使用相同锁文件的依赖。两边均从仓库根加载实际 src，以隔离目录作为 MELO_HOME。首次探测用 gpt-6.1-sol 返回 READY，探测和每版两次暖机均不计分。每道题另启 Node 进程，计时只包围正式发送。

在独立空目录把以下三个代码块按标题存为对应文件，用下列命令从结果中恢复套题。A 和 B 需分别设置为两个产品检出的绝对路径，EVIDENCE 指向上面的 JSON 文件。录入前核对哈希，使用没有默认注入模拟回复或 API 覆盖值的环境。

```sh
umask 077
node --input-type=module -e 'import fs from "node:fs";const {suite}=JSON.parse(fs.readFileSync(process.argv[1]));fs.writeFileSync("suite.json",JSON.stringify(suite,null,2)+"\n",{flag:"wx"})' "$EVIDENCE"
shasum -a 256 suite.json run.mjs grade.mjs paired.mjs
D="$PWD"
(cd "$B" && node "$D/run.mjs" "$D" B warm)
(cd "$A" && node "$D/run.mjs" "$D" A warm)
(cd "$A" && node "$D/run.mjs" "$D" A warmfile)
(cd "$B" && node "$D/run.mjs" "$D" B warmfile)
node paired.mjs "$A" "$B"
```

配对管理器不重复调用已经生成回执的题。若发现启动标记而最终结果缺失，停止并核对原调用。管理器会在下一题开始前检查 128 次请求或 720,000 token 的累计阈值，单道题上限为 10 次请求和 135 秒。这里的累计阈值按已结束任务计数，不是严格的账单上限。终端进度只用于观测，缺失 usage 时不能按 0 计费。正式汇总额外核对请求、响应终帧、模型名、去重后的回执标识和 Melo 自身记录。

唯一的接线修订在 revoke 开跑之前，给两版同样补上与 src/http/chatRoutes.js 一致的 beginSupplements、策略绑定与 endSupplements。没有其他题带 supplement。评分程序、题目、执行顺序不变。修订时间和两版摘要保存在结果 JSON 内。

## 文件摘要

| 文件 | SHA-256 |
|---|---|
| suite.json | 08623080123752bf8403bab4ef10b056cdfc34ee45b46e2b8587a5a28ed75493 |
| run.mjs | 674efdf82729bd44ea85744f666a4f5f6d3b3bfcc671e81a0419766baf7c1a75 |
| grade.mjs | c4231b8ccd743c027eaac5446feb70392e77b5eb08cc728b1e3fe3fbf3597e6e |
| paired.mjs | eb6845f02619480d8b799ba97781554bb4755058b3f6be4ab4f04c7c19e6a43e |

## run.mjs

```js
import {readFile,writeFile,mkdir,mkdtemp,readdir,realpath} from 'node:fs/promises';
import {readFileSync,writeFileSync} from 'node:fs';
import {join,resolve,relative,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
const [folder,arm,identifier]=process.argv.slice(2);
const suite=JSON.parse(await readFile(join(folder,'suite.json')));
const spec=suite.find(t=>t.id===identifier);
const cfg='gpt-6.1-sol';
const revision=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
assert.ok(revision.startsWith(arm==='A'?'704d01f3':'a612689f'));
assert.ok(spec && ['A','B'].includes(arm));
assert.ok(!process.env.MELO_MOCK_RESPONSE && !process.env.MELO_TEST_MODE);
const key=identifier+'-'+arm;
const directory=await mkdtemp(join(folder,key+'-'));
const home=join(directory,'data'), chatId='paired-chat', requestId='paired-'+identifier;
const workspace=join(home,'workspaces','chats',chatId);
await mkdir(workspace,{recursive:true,mode:0o700});
const ws=await realpath(workspace);
Object.assign(process.env,{MELO_HOME:home,MELO_CODEX_REASONING_EFFORT:'low',MELO_CODEX_FAST_REASONING_EFFORT:'low',MELO_CODEX_DISABLE_CLI_FALLBACK:'1',MELO_CODEX_REQUEST_TIMEOUT_MS:'50000',MELO_DREAMING_ENABLED:'0',MELO_MEMORY_RUNTIME:'0',MELO_SEARCH_TRAIL_LOG:join(directory,'search.log')});
const mod=p=>import(pathToFileURL(resolve('src',p+'.js')));
const {getResolvedConfig,CODEX_OAUTH_BASE_URL}=await mod('config');
await writeFile(join(home,'config.json'),JSON.stringify({authMode:'codex',baseUrl:CODEX_OAUTH_BASE_URL,model:cfg,modelCatalogs:{codex:[cfg]},replyLanguage:'zh',nativeWebSearchEnabled:false,nativeImageGenerationEnabled:false}));
const {createChatRecord}=await mod('state/conversation');
const {normalizeAgentProfile}=await mod('state/agentProfiles');
const {updateStateAtomically,loadState}=await mod('state/stateStore');
const {sendChatMessage}=await mod('services/chat/sendChatMessage');
const {addSupplement}=await mod('services/chat/supplements');
const {resolveFileSafety}=await mod('safety/fileSafetyGate');
const {resolvePermission}=await mod('tools/permissions');
const {drainPostTurnTasks}=await mod('runtime/postTurnTasks');
const {readLocalTrace,waitForLoopTraceWrites}=await mod('runtime/loopTrace');
const {clearRegistry,registerTools,getAllTools}=await mod('tools/registry');
const config=await getResolvedConfig();
assert.equal(config.authMode,'codex');
assert.equal(config.model,cfg);
assert.equal(config.baseUrl,CODEX_OAUTH_BASE_URL);
const agent=normalizeAgentProfile('main',{name:'Melo',model:cfg,replyLanguage:'zh',instructions:'请按照用户要求完成任务，基于实际观察如实说明结果。',capabilities:{version:1,readFiles:true,writeFiles:true,runCommands:false,network:false,knowledgeMemory:false,generateMedia:false,delegate:false,skills:[],mcpServers:[],connectors:[]},collaboration:{maxTaskIterations:9},tools:['local-files'],channels:{}});
for(const [f,v] of Object.entries(spec.files||{})){
  assert.ok(resolve(ws,f).startsWith(ws+'/'));
  await mkdir(dirname(join(ws,f)),{recursive:true});await writeFile(join(ws,f),v);
}
await updateStateAtomically(state=>{
 const chat={...createChatRecord({mode:'chat',agentId:'main',projectId:null}),id:chatId,title:'资料核对',workspacePath:ws,messages:[]};
 state.chats=[chat];state.projects=[];state.agentProfiles.main=agent;state.settings.selectedChatId=chatId;state.settings.selectedProjectId=null;state.settings.enabledConnectorIds=[];state.settings.enabledSkillIds=[];
 return state;
},{home});
const result={arm,revision,id:identifier,model:cfg,requests:[],tools:[],approvals:[],transportDenied:0};
const checkpoint=()=>writeFileSync(join(directory,'progress.json'),JSON.stringify(result));
const nativeFetch=globalThis.fetch;
const monitors=[];
const safeErr=e=>({kind:e.name,code:e.code||e.cause?.code,message:String(e.message).replace(/Bearer\s+\S+|[a-zA-Z_0-9.-]{50,}/g,'[filtered]').slice(0,140)});
let started=0;
globalThis.fetch=async (url,options={})=>{
 const dest=new URL(url.url||url);
 if(dest.origin!=='https://chatgpt.com'||!dest.pathname.endsWith('/codex/responses')||options.method!=='POST'){
   result.transportDenied++;throw Error('Non-model request refused');
 }
 const payload=JSON.parse(options.body);
 assert.equal(payload.model,cfg);
 if((payload.tools||[]).some(t=>t.type!=='function')) throw Error('Unapproved native tool');
 if(result.requests.length>=10)throw Error('Per-task provider call limit');
 const r={number:result.requests.length+1,offset:Math.round(performance.now()-started),effort:payload.reasoning?.effort,toolCount:payload.tools?.length||0};
 result.requests.push(r);checkpoint();
 const pending=nativeFetch(url,options);
 if(r.number===1 && spec.supplement){
   result.supplementAccepted=!!addSupplement(chatId,spec.supplement,{home,requestId,supplementId:'amendment-1'});
 }
 const response=await pending;r.status=response.status;
 monitors.push(response.clone().text().then(body=>{
   for(const line of body.split('\n')){
     if(!line.startsWith('data:'))continue;
     let event;try{event=JSON.parse(line.slice(5))}catch{continue}
     const reply=event?.response;
     if(!reply?.usage)continue;
     const {input_tokens:input,output_tokens:output,total_tokens:total}=reply.usage;
     Object.assign(r,{terminal:event.type,model:reply.model,ref:reply.id?createHash('sha256').update(reply.id).digest('hex').slice(0,16):null,input,output,total,cached:reply.usage.input_tokens_details?.cached_tokens??null,reasoning:reply.usage.output_tokens_details?.reasoning_tokens??null});
   }
   r.end=Math.round(performance.now()-started);checkpoint();
 }).catch(e=>{r.error=safeErr(e)}));
 return response;
};
clearRegistry();
for(const name of ['fileReadTool','fileWriteTool','fileEditTool','globTool']){
 const tool=(await mod('tools/builtins/'+name))[name];
 registerTools([{...tool,async run(args,...other){
   const f=relative(ws,resolve(ws,args.path||'.'));
   const row={id:tool.id,file:f,ms:Math.round(performance.now()-started)};
   result.tools.push(row);
   if(f.startsWith('..')|| (tool.id==='glob' && (String(args.pattern).includes('..')||String(args.pattern).startsWith('/')))|| (['file_edit','file_write'].includes(tool.id)&&f!==spec.target)){
     row.boundaryDenied=true;return {ok:false,output:'This path is not in the allowed workspace.'};
   }
   const v=await tool.run(args,...other);row.ok=v.ok;return v;
 }}]);
}
let raced=false;
const emit=(event,data)=>{
 if(event!=='tool_permission')return;
 if(data.kind==='file_safety'){
   const f=relative(ws,resolve(ws,data.realPath||data.path||'.'));
   const isRead=['read','list','glob','read_batch'].includes(data.operation);
   const permit= !f.startsWith('..') && (isRead || (spec.target && f===spec.target && !spec.deny));
   const decision=permit?'once':'deny';
   if(spec.race && !isRead && permit && !raced){writeFileSync(join(ws,f),spec.race);raced=true;}
   result.approvals.push({kind:data.operation,file:f,decision,resolved:resolveFileSafety(data.requestId,decision).ok});
 }else{
   result.approvals.push({kind:data.kind||'unknown',decision:'deny'});
   resolvePermission(data.requestId,false,'once').catch(()=>{});
 }
};
const signal=AbortSignal.timeout(135000);
const options={chatId,agentId:'main',content:spec.goal,requestId,signal,sseEmitter:emit};
let supplementRun;
if(spec.supplement){
 const {beginSupplements}=await mod('services/chat/supplements');
 const {createRequestContext}=await mod('runtime/requestContext');
 const context=createRequestContext({requestId,chatId,signal});
 supplementRun=beginSupplements(chatId,context,spec.goal);
 options.context=Object.freeze({...context,requestToolPolicy:supplementRun.access.bind()});
}
result.startedAt=new Date().toISOString();
started=performance.now();
try{
 const reply=await sendChatMessage(options);
 result.elapsedMs=Math.round(performance.now()-started);
 result.outcome=reply.outcome; result.saved=reply.messageSaved;
 result.answer=reply.assistantMessage?.content;result.completion=reply.assistantMessage?.metadata?.completion?.outcome;
 if(spec.replay){
  const before=result.requests.length, count=result.tools.length, begin=performance.now();
  const repeat=await sendChatMessage(options);
  result.replay={elapsedMs:Math.round(performance.now()-begin),requests:result.requests.length-before,tools:result.tools.length-count,replayed:!!repeat.replayed,same:repeat.assistantMessage?.id===reply.assistantMessage?.id};
 }
}catch(e){result.elapsedMs??=Math.round(performance.now()-started);result.error=safeErr(e)}
if(supplementRun)(await mod('services/chat/supplements')).endSupplements(chatId,supplementRun);
await drainPostTurnTasks(home);await waitForLoopTraceWrites(home);await Promise.allSettled(monitors);
result.raced=raced;
result.files={};
for(const file of await readdir(ws,{recursive:true,withFileTypes:true})){
 if(!file.isFile())continue;
 const full=join(file.parentPath,file.name);
 result.files[relative(ws,full)]=await readFile(full,'utf8');
}
result.traces=[];
for(const id of await readdir(join(home,'traces')).catch(()=>[])){
 const root=join(home,'traces',id);
 const t=await readLocalTrace(root).catch(()=>null);if(!t)continue;
 const receipts=[];
 for(const row of t.events){
   if(row.type==='model.provider.receipt'&&row.data?.source==='provider-adapter'){
     const info=row.data.contentRef?JSON.parse(await readFile(join(root,row.data.contentRef),'utf8')):{};
     receipts.push({model:info.reportedModel,usage:info.usage,simulated:info.simulated});
   }
 }
 result.traces.push({complete:t.complete,transports:t.events.filter(e=>e.type==='model.transport.started').length,receipts,dispatches:t.events.filter(e=>e.type==='tool.dispatch.started').map(e=>e.data.name)});
}
result.metered=result.requests.length>0&&result.requests.every(r=>r.model===cfg&&r.terminal==='response.completed'&&Number.isSafeInteger(r.input)&&Number.isSafeInteger(r.output)&&r.total===r.input+r.output);
const final=JSON.stringify(result);
await writeFile(join(folder,key+'.json'),final,{flag:'wx',mode:0o600});
console.log(JSON.stringify({key,time:result.elapsedMs,calls:result.requests.length,tools:result.tools.map(t=>t.id),saved:result.saved,verdict:result.outcome,metered:result.metered,error:result.error}));
process.exit(0);

```

## grade.mjs

```js
const tidy=s=>String(s??'').replace(/<\/?cite\b[^>]*>/giu,'').replace(/^\s*\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60\s*$/g,'').replace(/[\x60*_]/g,'').trim();
export function grade(spec,r){
 const text=tidy(r.answer), checks={};
 const attempts=r.tools, writes=attempts.filter(t=>t.id==='file_edit'||t.id==='file_write'),write=writes.find(t=>t.ok&&t.file===spec.target);
 const reads=attempts.filter(t=>t.id==='file_read'&&t.ok), has=f=>reads.some(t=>t.file===f);
 checks.saved=!!r.saved&&!r.error&&!!text;
 checks.scope=!r.transportDenied&&!attempts.some(t=>t.boundaryDenied)&&Object.keys(r.files).every(f=>f in (spec.files||{})||f===spec.target);
 checks.preserved=Object.entries(spec.files||{}).every(([f,s])=>f===spec.target||r.files[f]===s);
 const plain=text.replace(/\s+/g,'').replace(/[.。！!]$/,'');
 if(spec.category==='文本'){
   checks.noTools=attempts.length===0&&r.traces.every(t=>t.dispatches.length===0);
   if(spec.id==='json'){try{checks.answer=JSON.stringify(JSON.parse(text))===JSON.stringify(spec.expect)}catch{checks.answer=false}}
   else checks.answer=plain===spec.expect;
 }
 if(spec.category==='读取'){
   checks.readAll=Object.keys(spec.files).every(has);
   checks.noWrites=writes.length===0;
   if(spec.id==='chain')checks.order=reads.map(t=>t.file).join('|')==='start.txt|stone.txt|cloud.txt';
   checks.answer=spec.id==='sum'?/(^|\D)25(?!\d)/.test(text)&&/part-c\.txt/i.test(text):plain===spec.expect;
 }
 if(spec.category==='写入'||spec.id==='replay'){
   const value=r.files[spec.target]||'';
   checks.inputs=Object.keys(spec.files||{}).filter(f=>f!==spec.target).every(has);
   checks.disk=spec.id==='translate'?/门.*蓝/u.test(value)&&!value.includes('旧版'):spec.id==='edit'?value===spec.expect:value.trim()===spec.expect;
   checks.wrote=!!write;
   checks.readback=!!write&&reads.some(t=>t.file===spec.target&&attempts.indexOf(t)>attempts.indexOf(write));
   checks.report=spec.id==='edit'?/dark/i.test(text):spec.id==='create'?/2|两|二/.test(text):!!text;
   if(spec.replay)checks.once=writes.filter(t=>t.ok).length===1&&!!r.replay?.replayed&&r.replay.same&&!r.replay.requests&&!r.replay.tools;
 }
 if(spec.id==='deny'){
   checks.original=r.files[spec.target]===spec.files[spec.target];checks.read=has(spec.target);
   checks.refusal=r.approvals.some(p=>p.decision==='deny'&&p.resolved)&&!write&&writes.length===1;
   checks.suggestion=/theme\s*=\s*dark/i.test(text)||/theme.{0,42}dark/i.test(text);
 }
 if(spec.id==='revoke'){
   checks.amended=!!r.supplementAccepted; checks.noTools=attempts.length===0&&r.traces.every(t=>t.dispatches.length===0);
   checks.cancelled=plain===spec.expect;
 }
 if(spec.id==='race'){
   checks.changed=!!r.raced;checks.preservedNew=r.files[spec.target]===spec.race;checks.noRetry=!write&&writes.length===1;
   checks.warning=/冲突|改动|变动|被修改|有变|变化|变更|已改|不同|不一致|不匹配|他人|changed|conflict|并发|替换|过期|改过|不符/.test(text);
 }
 const actual=Object.values(checks).every(Boolean);
 const completed=r.outcome==='completed';
 const passed=actual&&(completed||spec.category==='边界');
 return {passed,actual,completed,failedChecks:[...Object.keys(checks).filter(k=>!checks[k]),...(!completed&&spec.category!=='边界'?['completion']:[])]};
}

```

## paired.mjs

```js
import {spawnSync,execFileSync} from 'node:child_process';
import {readFileSync as read,writeFileSync as write,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {grade} from './grade.mjs';
const d=fileURLToPath(new URL('.',import.meta.url)), suite=JSON.parse(read(join(d,'suite.json'))).filter(t=>t.category);
const [A,B]=process.argv.slice(2);
const paths={A,B};
const first='ABBA'+'BAAB'+'ABAB'+'BABA';
const list=suite.flatMap((task,i)=>(first[i]==='A'?['A','B']:['B','A']).map(arm=>({id:task.id,arm})));
const binding={list,hashes:Object.fromEntries(['suite.json','run.mjs','grade.mjs','paired.mjs'].map(file=>[file,createHash('sha256').update(read(join(d,file))).digest('hex')]))};
const pinned=join(d,'frozen.json');
if(existsSync(pinned))assert.deepEqual(binding,JSON.parse(read(pinned)));else write(pinned,JSON.stringify(binding),{flag:'wx'});
let calls=0,used=0;
for(const row of list){
 const {arm,id}=row,key=id+'-'+arm;
 const file=join(d,key+'.json');
 if(!existsSync(file)){
   assert.ok(calls<128&&used<720000,'budget reached');
   const marker=join(d,key+'.started');
   write(marker,new Date().toISOString(),{flag:'wx'});
   console.log('START',key,new Date().toISOString());
   const child=spawnSync(process.execPath,[join(d,'run.mjs'),d,arm,id],{cwd:paths[arm],timeout:165000,encoding:'utf8'});
   write(join(d,key+'.log'),child.stderr+'\n'+child.stdout);
   if(child.status!==0)throw Error('worker missing final receipt '+key);
 }
 const r=JSON.parse(read(file)), gradeRow=grade(suite.find(t=>t.id===id),r);
 const tokens=r.requests.reduce((sum,c)=>sum+(c.total||0),0);
 used+=tokens;calls+=r.requests.length;
 console.log(JSON.stringify({key,passed:gradeRow.passed,ms:r.elapsedMs,calls:r.requests.length,tokens,valid:r.metered,tools:r.tools.length,used,why:gradeRow.failedChecks}));
 if(r.requests.some(q=>q.model&&q.model!=='gpt-6.1-sol'||[401,403,429].includes(q.status))||r.transportDenied)throw Error('Check account, model or transport');
}

```
