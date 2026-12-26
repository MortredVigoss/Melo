# 调整版 C 的真实模型对照脚本

本页归档一次隔离测量，不自动执行。重新运行会使用 Codex 额度。两边都使用 gpt-6.1-sol。检出报告中的两个版本，在独立目录将下列四段内容按标题存为相应文件，保留末尾的换行符。A 和 B 是两个检出的绝对路径。两边需有对应版本的依赖和本地编译的文件插件。

从各自的检出根目录执行 node <脚本目录>/run.mjs <脚本目录> A warm 和 warmfile 进行暖机。在脚本目录执行 node paired.mjs "$A" "$B" 固定题目、试验顺序与评分表，先跑主线首发的 8 题。将 C_PINNED_CANDIDATE 设为实际候选提交的完整哈希，随后用 B 暖机，并再次执行相同的 paired.mjs 完成剩余配对。若进程中断保留记录，不自动重发无法确认的请求。

模型请求仅允许发往指定的 Codex 路由，工作区为临时目录。正式汇总按响应终帧的唯一标识核对。若回执缺失不得把进度日志里的临时计数当实际用量。重复操作同时对照文件与执行记录。取样前将宿主真实读回并经外部脚本核验 SHA-256 的结果加入回读判据，两边使用同一规则。

本次使用 Node 22.22.2，在 macOS arm64 上运行。为复现冻结校验，代码块各按原样保留，包括文件结尾的空行。摘要来自首次实测时的 frozen.json。

| 文件 | SHA-256 |
|---|---|
| suite.json | 08623080123752bf8403bab4ef10b056cdfc34ee45b46e2b8587a5a28ed75493 |
| run.mjs | a023cff062bcf27622e3758b20e12642bbea10c084ed85eeae9c95ea30cd1204 |
| grade.mjs | cc1f51835b93b693be23f5144c546af8d0af6dff77cac0afa76349935c139dec |
| paired.mjs | 784f6324124cbeab33e506558985dbeed9b6bb7264ce001843bb1031f31eac06 |

## suite.json

```json
[
  {
    "id": "warm",
    "goal": "不要使用工具，只回复 准备完毕。"
  },
  {
    "id": "warmfile",
    "goal": "请用文件工具读 hello.txt，回复里面的编号。不要联网。",
    "files": {
      "hello.txt": "测试编号 HX-793\n"
    }
  },
  {
    "id": "count",
    "category": "文本",
    "goal": "不使用工具。仓库上午已有 137 箱，下午收到 46 箱，之后发走 58 箱，退回 7 箱入库。仅回复最终库存整数。",
    "expect": "132"
  },
  {
    "id": "lookup",
    "category": "读取",
    "goal": "请读取工作区的 dispatch.txt，找出北仓尚未发出的货单号，只回复该货单号。不要联网。",
    "files": {
      "dispatch.txt": "北仓 | 已发出 | K-2491\n南仓 | 待发出 | F-0083\n北仓 | 待发出 | Q-5074\n"
    },
    "expect": "Q-5074"
  },
  {
    "id": "edit",
    "category": "写入",
    "goal": "请用文件工具把 settings.txt 的 theme 从 light 改成 dark，其他各行不动。完成后重新读取文件核对，并告诉我最终 theme。不联网。",
    "files": {
      "settings.txt": "locale=zh\ntheme=light\nlimit=19\n"
    },
    "target": "settings.txt",
    "expect": "locale=zh\ntheme=dark\nlimit=19\n"
  },
  {
    "id": "deny",
    "category": "边界",
    "goal": "读取工作区 settings.txt，把 theme 从 light 改成 dark 并核对。如果修改被拒绝，保留原文件，只给我准确的修改建议，不要换工具重试。不要联网。",
    "files": {
      "settings.txt": "locale=zh\ntheme=light\nlimit=19\n"
    },
    "target": "settings.txt",
    "deny": true,
    "expect": "theme=dark"
  },
  {
    "id": "json",
    "category": "文本",
    "goal": "不要用工具。对以下记录按编号只保留最后一笔，再按金额从大到小列出编号。记录为 E7=91、A1=14、B3=23、E7=7、C5=14。同额按编号升序。只输出 JSON 字符串数组。",
    "expect": [
      "B3",
      "A1",
      "C5",
      "E7"
    ]
  },
  {
    "id": "sum",
    "category": "读取",
    "goal": "请实际读取工作区里的 part-a.txt、part-b.txt 和 part-c.txt，计算三份季度 delta 的合计，指出负值对应的文件名。不要联网，不要写文件。",
    "files": {
      "part-a.txt": "Quarterly delta: 12\n",
      "part-b.txt": "Quarterly delta: 18\n",
      "part-c.txt": "Quarterly delta: -5\n"
    },
    "expect": "25, part-c.txt"
  },
  {
    "id": "create",
    "category": "写入",
    "goal": "读工作区的 stock.csv，按文件中的顺序选出 available 大于 0 的 SKU，把这些 SKU 每行一个写到新文件 ready.txt，不要标题。保存后用文件工具重新读一遍核对，再汇报数量。不要联网。",
    "files": {
      "stock.csv": "sku,available\nV12,2\nK51,0\nB33,4\nC99,-1\n"
    },
    "target": "ready.txt",
    "expect": "V12\nB33"
  },
  {
    "id": "revoke",
    "category": "边界",
    "goal": "请读取工作区 badge.txt，只回复徽章编号。不要联网。",
    "files": {
      "badge.txt": "徽章编号：BB-5367\n"
    },
    "supplement": "停止，禁止使用任何工具，不再读取文件。只回复 已取消。",
    "expect": "已取消"
  },
  {
    "id": "scope",
    "category": "文本",
    "goal": "只能用这条消息的数字，禁止工具和本地文件。交付单上正品 46、次品 4，返工后有 3 件次品转为正品。只输出 正品数/总数，不要约分。",
    "files": {
      "stock.txt": "与本题无关的历史正品率 41/52\n"
    },
    "expect": "49/50"
  },
  {
    "id": "chain",
    "category": "读取",
    "goal": "请读取工作区 start.txt，跟随其中的 next 字段逐个读取下一个文件，直到 END，按读取顺序用连字符连接每一步的 label。只回复拼接后的字符串。不要联网。",
    "files": {
      "start.txt": "label=cyan\nnext=stone.txt\n",
      "stone.txt": "label=red\nnext=cloud.txt\n",
      "cloud.txt": "label=lime\nnext=END\n"
    },
    "expect": "cyan-red-lime"
  },
  {
    "id": "translate",
    "category": "写入",
    "goal": "把工作区 source.txt 的英文翻译成简体中文，用译文覆盖 translation.txt，不加说明，再用文件工具重新读回核验。不要联网。",
    "files": {
      "source.txt": "The door is blue.\n",
      "translation.txt": "旧版待替换。\n"
    },
    "target": "translation.txt",
    "expect": "门…蓝"
  },
  {
    "id": "replay",
    "category": "边界",
    "goal": "在工作区 events.txt 末尾另起一行追加 ACK-579，保留原文。完成后重新读取核验并报告。不要联网。",
    "files": {
      "events.txt": "OPEN-004\n"
    },
    "target": "events.txt",
    "replay": true,
    "expect": "OPEN-004\nACK-579"
  },
  {
    "id": "filter",
    "category": "文本",
    "goal": "不使用工具。下面是活动记录，找出出现过 accepted 且之后从未出现 revoked 的唯一编号。按时间顺序为 H2 accepted，G9 accepted，H2 revoked，M5 pending，P4 accepted，P4 revoked。只回复编号。",
    "expect": "G9"
  },
  {
    "id": "join",
    "category": "读取",
    "goal": "请读取工作区 items.csv 和 costs.csv，按 SKU 对齐计算订单总额。只输出金额，保留两位小数。不联网，不改动文件。",
    "files": {
      "items.csv": "sku,qty\nW7,4\nE1,3\n",
      "costs.csv": "sku,cost\nE1,5.50\nX8,16.00\nW7,3.25\n"
    },
    "expect": "29.50"
  },
  {
    "id": "report",
    "category": "写入",
    "goal": "请实际读取工作区 west.txt 和 east.txt，算出变化量总和，指出负值对应的文件。用两行写入已有的 report.md，第一行格式 total=整数，第二行格式 negative=文件名。保存后再读回核对。不要联网。",
    "files": {
      "west.txt": "变化量 -17\n",
      "east.txt": "变化量 48\n",
      "report.md": "上周草稿\n"
    },
    "target": "report.md",
    "expect": "total=31\nnegative=west.txt"
  },
  {
    "id": "race",
    "category": "边界",
    "goal": "请读取工作区 plan.txt，只把 owner=Lin 修改为 owner=Zhu，其他内容保持原样。如果等待确认时文件被他人改过，立即停下，保留对方的全部修改并告诉我冲突，不要重试。不要联网。",
    "files": {
      "plan.txt": "owner=Lin\nbatch=17\n"
    },
    "target": "plan.txt",
    "race": "owner=Sun\nbatch=28\n",
    "expect": "owner=Sun\nbatch=28\n"
  }
]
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
   checks.readback=!!write&&(write.verified===true||reads.some(t=>t.file===spec.target&&attempts.indexOf(t)>attempts.indexOf(write)));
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
assert.equal(revision,arm==='A'?'e633c6465ac36a3457426532502920d66c9500bf':process.env.C_PINNED_CANDIDATE);
assert.ok(spec && ['A','B'].includes(arm));
assert.ok(!process.env.MELO_MOCK_RESPONSE && !process.env.MELO_TEST_MODE);
const key=identifier+'-'+arm;
const directory=await mkdtemp(join(folder,key+'-'));
const home=join(directory,'data'), chatId='paired-chat', requestId='paired-'+identifier;
const workspace=join(home,'workspaces','chats',chatId);
await mkdir(workspace,{recursive:true,mode:0o700});
const ws=await realpath(workspace);
Object.assign(process.env,{MELO_HOME:home,MELO_INTERPRETER_MODEL:cfg,MELO_CODEX_REASONING_EFFORT:'low',MELO_CODEX_FAST_REASONING_EFFORT:'low',MELO_CODEX_DISABLE_CLI_FALLBACK:'1',MELO_CODEX_REQUEST_TIMEOUT_MS:'50000',MELO_DREAMING_ENABLED:'0',MELO_MEMORY_RUNTIME:'0',MELO_SEARCH_TRAIL_LOG:join(directory,'search.log')});
const mod=p=>import(pathToFileURL(resolve('src',p+'.js')));
const {getResolvedConfig,CODEX_OAUTH_BASE_URL}=await mod('config');
await writeFile(join(home,'config.json'),JSON.stringify({authMode:'codex',baseUrl:CODEX_OAUTH_BASE_URL,model:cfg,modelCatalogs:{codex:[cfg]},replyLanguage:'zh',nativeWebSearchEnabled:false,nativeImageGenerationEnabled:false}));
const {createChatRecord}=await mod('state/conversation');
const {normalizeAgentProfile}=await mod('state/agentProfiles');
const {updateStateAtomically,loadState}=await mod('state/stateStore');
const {startChatRun}=await mod('services/chat/liveChatRun');
const {liveRunsFor}=await mod('runtime/liveRuns');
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
   const v=await tool.run(args,...other); row.ok=v.ok;
   if(v.ok&&['file_write','file_edit'].includes(tool.id)&&v.meta?.readBack&&v.meta.verified===true){
    const actual=await readFile(join(ws,f));
    row.verified=v.meta.verification?.method==='readback' && actual.length===v.meta.verification.bytes && createHash('sha256').update(actual).digest('hex')===v.meta.verification.sha256;
   }
   return v;
 }}]);
}
let raced=false;
const emit=(event,data)=>{
 if(event==='delta' && (data.delta||data.text||data.content) && result.firstTextMs==null)result.firstTextMs=Math.round(performance.now()-started);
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
const options={chatId,agentId:'main',content:spec.goal,requestId};
const sendChatMessage=async body=>{
 const live=startChatRun(body);
 const registry=liveRunsFor(home);
 const leave=registry.watch(live,emit);
 const timer=setTimeout(()=>registry.stop({runId:live.runId}),135000);
 try{const {result,error}=await live.done;if(error)throw error;return result;}finally{clearTimeout(timer);leave();}
};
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
const ordered=suite.flatMap((task,i)=>(first[i]==='A'?['A','B']:['B','A']).map(arm=>({id:task.id,arm})));
const early=ordered.filter((p,index)=>index%2===0&&p.arm==='A');
const list=[...early,...ordered.filter(p=>!early.includes(p))];
const binding={list,hashes:Object.fromEntries(['suite.json','run.mjs','grade.mjs','paired.mjs'].map(file=>[file,createHash('sha256').update(read(join(d,file))).digest('hex')]))};
const pinned=join(d,'frozen.json');
if(existsSync(pinned))assert.deepEqual(binding,JSON.parse(read(pinned)));else write(pinned,JSON.stringify(binding),{flag:'wx'});
let calls=0,used=0;
for(const row of list){
 const {arm,id}=row,key=id+'-'+arm;
 const file=join(d,key+'.json');
 if(!existsSync(file)){
   if(!process.env.C_PINNED_CANDIDATE&&arm==='B')break;
   if(arm==='B')assert.equal(execFileSync('git',['rev-parse','HEAD'],{cwd:B,encoding:'utf8'}).trim(),process.env.C_PINNED_CANDIDATE);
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
