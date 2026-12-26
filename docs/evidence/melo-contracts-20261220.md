# Melo 规则验证试验记录

2026-12-20 · 见[设计稿](../melo-contracts-design-20261220.md)。在仓库根目录运行，主线 `704d01f3`，Node 22.22.2，Darwin arm64。只用合成输入。两个独立检出只读对照，均未合入本次主线。代码段用于复现观测，业务判定单列，命令退出成功不代表满足全部拟议契约。 下面的命令按当时版本编写。第 2、3 节需要本地另有 `084f17be` 的干净检出和对应依赖，先将 `MELO_COMPARE_ROOT` 指向该检出的根目录。没有该检出时只能查看结果。

## 1. 现有基础

```sh
npm run check:agent-core
node --test --test-reporter=spec shared/agent/turnLifecycle.test.js shared/agent/turnAccess.test.js shared/agent/usageBudget.test.js shared/agent/taskReplay.test.js shared/agent/budgetBridge.test.js shared/agent/deliveryBudget.test.js src/runtime/turnEffects.test.js src/services/task/operationLedger.regression.test.js
```

52 个模块与打包产物一致。所列 8 个测试文件共 53 项通过，0 失败、0 跳过。包含上一轮部分相同用例，结果不累加。未跑全仓、浏览器、原生端或真实提供商。前次权限穷举见[九个限制位的独立对照](../rattle-melo-20261220.md#本机核验与复现)。

## 2. 桌面请求，含用户补充、落盘与重放

用两份检出各自的 [imageTurn 回归夹具](../../src/services/chat/imageTurn.regression.test.js)，经 `sendChatMessage` 请求本机 HTTP 服务。第一张或第二张已到达、响应前注入补充。R、B、G 表示接收端与合成红、蓝、绿图逐字节相同。两版 7 组请求均完成观测，有补充的均被接受，全部重放新增请求为 0。下表为收到的原图顺序，保存回执中的完成数均与序列长度一致。

| 情形 | 预期 | 主线 704d01f3 | 独立分支 084f17be |
|---|---|---|---|
| 2 张，无补充 | RB | RB | RB |
| 第 1 张时保持逐张 | RB | RB | RB |
| 第 1 张时改为合并 | R | **RB** | R |
| 第 1 张时停用工具 | R | R | R |
| 第 2 张时改为合并 | RB | **RBG** | RB |
| 第 2 张时保持逐张 | RBG | RBG | RBG |
| 第 2 张时停用工具 | RB | RB | RB |

主线两项不符仍返回 `completed / IMAGE_SAVED`。独立分支两项均为 `partial / IMAGE_PERMISSION_REVOKED`，停止派发符合预期，但机器原因尚未区分计划变化与禁止工具。只验证请求字节、消息回执和重放，未验界面、真实账单、文件重启核验。首轮沙箱拒绝监听回环地址，放行本机监听后重跑上表。需要两个已有检出及各自依赖。

```sh
: "${MELO_COMPARE_ROOT:?请先指定历史对照检出的根目录}"
python3 - <<'PY'
import os, tempfile, subprocess, pathlib
probe = """
const {beginSupplements,addSupplement,endSupplements}=await import('./supplements.js');
const green=await png('#00ff00');
for (const [id,change,at,nImages] of [
 ['base',null,1,2],['same','仍然逐张处理',1,2],
 ['regroup','改为合并处理',1,2],['stop','不要再使用工具',1,2],
 ['late-regroup','改为合并处理',2,3],['late-same','仍然逐张处理',2,3],
 ['late-stop','不要再使用工具',2,3]]) {
  test(id,async t=>{
    const requestId='probe-'+id,content='逐张调亮这些照片';
    let ack=null;
    const f=await fixture(t,n=>{
      if(n===at && change)ack=!!addSupplement('chat',change,{home:f.home,requestId,supplementId:'s1'});
      return {bytes:blue};
    });
    const options={content,imageTask:null,attachments:[red,blue,green].slice(0,nImages).map((b,i)=>({id:'color'+i,kind:'image',url:dataUrl(b)}))};
    const run=beginSupplements('chat',f.context(requestId),content);
    t.after(()=>endSupplements('chat',run));
    const result=await f.send(requestId,options);
    const count=f.requests.length;
    const saved=(await f.state()).chats[0].messages.find(row=>row.id===result.assistantMessage?.id);
    const replay=await f.send(requestId,options);
    const received=f.requests.map(r=>(r.images||[]).map(img=>img.equals(red)?'R':img.equals(blue)?'B':img.equals(green)?'G':'other').join(''));
    console.log('WIRE',JSON.stringify({id,ack,count,received,outcome:result.outcome,saved:saved?.metadata?.completion?.completedSteps,reason:saved?.metadata?.completion?.reason,replayed:replay.replayed,replayAdded:f.requests.length-count}));
    if(change)assert.ok(ack);
    assert.equal(f.requests.length,count);
    assert.equal(replay.replayed,true);
  });
}
"""
for name,root in [('704d01f3',os.getcwd()),('084f17be',os.environ['MELO_COMPARE_ROOT'])]:
    folder=pathlib.Path(root)
    assert subprocess.check_output(['git','rev-parse','HEAD'],cwd=folder,text=True).startswith(name)
    subprocess.run(['git','diff','--quiet','HEAD','--','src','shared/agent'],cwd=folder,check=True)
    path=folder/'src/services/chat/imageTurn.regression.test.js'
    harness=path.read_text().split("test('follow-up edit uses")[0]
    assert 'return {home,workspace,requests,context,scope,state,scene,send' in harness and len(harness)<5000
    with tempfile.TemporaryDirectory(prefix='melo-contract-probe-') as d:
        env=dict(PATH=os.environ['PATH'],HOME=d,TMPDIR=d,MELO_HOME=d+'/home',MELO_TEST_MODE='1',MELO_DREAMING_ENABLED='0',MELO_MOCK_RESPONSE='fixture reply',MELO_CODEX_DISABLE_CLI_FALLBACK='1')
        print(name,flush=True)
        run=subprocess.run(['node','--input-type=module','-'],input=harness+probe,cwd=path.parent,env=env,text=True,timeout=45,capture_output=True)
        print('\n'.join(x for x in run.stdout.splitlines() if 'WIRE' in x or 'fail' in x or 'pass' in x))
        if run.returncode:
            print(run.stdout[:1300],run.stderr[:1300])
            raise SystemExit(run.returncode)
PY
```

## 3. 连接器审批状态

对两版各跑三次独立临时目录。替换当前测试进程的 `fetch`，不访问外部服务。经过创建审批、执行、读取保存状态、调用启动恢复函数、再次执行同一审批。每组 POST 模拟函数总共进入一次。没有重启进程，也没有证明远端已经执行操作。

| 返回方式 | 主线 704d01f3 | 独立分支 084f17be | 再次执行 |
|---|---|---|---|
| 正常 JSON | approved | approved | 两版均重放 |
| POST 模拟函数抛出断连错误 | rejected | uncertain | 两版均拒绝再次执行 |
| HTTP 200 但正文截断 | rejected | uncertain | 两版均拒绝再次执行 |

主线 [审批面板](../../desktop-ui/app.js)把 `rejected` 显示为已关闭，`uncertain` 显示为结果待核对。显示文字来自静态核对。

```sh
: "${MELO_COMPARE_ROOT:?请先指定历史对照检出的根目录}"
python3 - <<'PY'
import os, tempfile, subprocess
probe="""
import {createApproval,executeApproval} from './src/services/approval/approvalMutations.js'
import {loadState,updateStateAtomically} from './src/state/stateStore.js'
import {recoverApprovalRuns} from './src/domain/approval/approvalService.js'
let posts=0;
globalThis.fetch=async (url,opt)=>{
 if(opt.method!=='POST'||!String(url).startsWith('http://127.0.0.1:52473/')) throw Error('Unexpected request');
 posts++;
 if(process.env.SCENARIO==='dropped') throw new TypeError('synthetic lost response');
 if(process.env.SCENARIO==='truncated') return new Response('{"out',{status:200});
 return Response.json({output:'Once'});
};
await updateStateAtomically(s=>{
 s.settings.enabledConnectorIds=['probe'];
 s.externalConnectors=[{id:'probe',name:'Fixture',endpoint:'http://127.0.0.1:52473',manifest:{tools:[{name:'write'}]}}];
 s.approvals=[];
});
await createApproval({kind:'external-tool',projectId:null,payload:{connectorId:'probe',toolName:'write'}});
const id=(await loadState()).approvals[0].id;
const invoke=async()=>{try{return (await executeApproval(id)).replayed?'replayed':'done'}catch(e){return e.code||e.name}};
const first=await invoke(),status=(await loadState()).approvals[0].status;
await updateStateAtomically(recoverApprovalRuns);
const again=await invoke();
console.log(JSON.stringify({scenario:process.env.SCENARIO,first,status,again,after:(await loadState()).approvals[0].status,posts}));
"""
for name,root in [('704d01f3',os.getcwd()),('084f17be',os.environ['MELO_COMPARE_ROOT'])]:
 if not subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).startswith(name):
  raise SystemExit('Expected checkout '+name)
 print(subprocess.check_output(['git','rev-parse','--short=8','HEAD'],cwd=root,text=True).strip(),flush=True)
 for scenario in ['normal','dropped','truncated']:
  with tempfile.TemporaryDirectory(prefix='melo-local-approvals-') as d:
   env=dict(PATH=os.environ['PATH'],HOME=d,TMPDIR=d,MELO_HOME=d+'/home',SCENARIO=scenario,MELO_TEST_MODE='1',MELO_DREAMING_ENABLED='0',MELO_MOCK_RESPONSE='fixture reply',MELO_CODEX_DISABLE_CLI_FALLBACK='1')
   run=subprocess.run(['node','--input-type=module','-'],input=probe,cwd=root,env=env,text=True,capture_output=True,timeout=18)
   print(run.stdout if run.returncode==0 else run.stderr[-900:],flush=True)
PY
```

## 4. 状态机与两种预算

主线对 JS 源码和打包 JS 各走 4,096 条长度为 6 的序列，包含提交、取消、失败和重启。每步都核对首次终态生效，之后保持该状态。两者均符合要求。此处的重启是事件枚举，未模拟真实崩溃和数据库恢复。

两种 JS 入口都保持同一条 `usageBudget` 已结算记录不变。运行预算则有如下差异。下表只列 `budget` 操作中的模型次数、输入计数及预留。

| 路径 | 已用输入 | 仍预留输入 | 模型调用计数 |
|---|---:|---:|---:|
| A 预留 100、B 预留 200，A 首次结算 60 | 60 | 200 | 1 |
| 从上一行再次提交 A | 120 | 100 | 2 |
| 从第一行正常提交 B，实际 120 | 180 | 0 | 2 |

```sh
node --input-type=module <<'JS'
import {evaluate} from './shared/agent/index.js';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const ctx=vm.createContext({});
vm.runInContext(readFileSync('shared/agent/dist/agent-core.js','utf8'),ctx);
const events=['commit','cancel','fail','restart'];
const expected=['completed','cancelled','failed','interrupted'];
for (const [name,invoke] of [['source',evaluate],['bundle',input=>JSON.parse(ctx.MeloAgent.evaluate(JSON.stringify(input)))]]) {
  const call=(op,fields)=>{
    const r=invoke({version:1,op,...fields});
    assert.ok(r.ok, r.error?.message);
    return r.value;
  };
  for(let n=0;n<4**6;n++){
    let status='running';
    for(let i=0;i<6;i++){
      const event=events[(n >> (2*i)) & 3];
      const r=call('turnLifecycle',{action:'transition',status,event});
      assert.equal(r.status,expected[n&3]);
      assert.equal(r.decision,i===0?'finish':'ignore');
      status=r.status;
    }
  }
  const bill=(action,state)=>call('usageBudget',{action,state,connection:'test',id:'one',now:1000,status:'completed',quantities:{input:60}});
  const paid=bill('settle',bill('reserve'));
  assert.deepEqual(bill('settle',paid),paid);
  const op=(action,budget,options,usage)=>call('budget',{action,budget,options,usage,now:1000});
  const start=op('create',null,{maxInputTokens:1000});
  const a=op('admitModel',start,{inputTokens:100});
  const b=op('admitModel',a.budget,{inputTokens:200});
  assert.ok(a.allowed&&b.allowed);
  const settle=(state,claim,inputTokens)=>op('settleModel',state,{claim},{inputTokens});
  const once=settle(b.budget,a.claim,60);
  const twice=settle(once,a.claim,60);
  const normal=settle(once,b.claim,120);
  const show=x=>[x.used.inputTokens,x.pendingInput,x.used.providerCalls];
  console.log(name,JSON.stringify({sequences:4096,usageStable:true,afterA:show(once),afterReplayA:show(twice),afterAB:show(normal)}));
}
JS
```

下面用独立集合记录尚未结算和已结算的请求。两笔各预留并结算一次，6 种合法顺序均符合。额外注入 A 或 B 的重复结算，各 10 种顺序均偏离拟议的幂等条件。当前调用方已有单次结算保护。重放属于故障注入，未在实际宿主复现重复结算或重复扣费。

```sh
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {evaluate} from './shared/agent/index.js';
const call = (action,budget,options,usage) => {
  const r=evaluate({version:1,op:'budget',now:1000,action,budget,options,usage});
  assert.ok(r.ok);
  return r.value;
};
const quote={A:100,B:200},actual={A:60,B:120};
function* orders(left,history=[]){
  if(!left.length){yield history;return}
  for (const e of new Set(left)) {
    if(e.endsWith('-')&&!history.includes(e[0]+'+'))continue;
    const next=left.slice();
    next.splice(next.indexOf(e),1);
    yield* orders(next,[...history,e]);
  }
}
for(const extra of [[],['A-'],['B-']]){
  let tested=0,failed=0;
  for(const steps of orders(['A+','B+','A-','B-',...extra])){
    tested++;
    let state=call('create',null,{maxInputTokens:1000});
    const claims={}, active=new Set(),done=new Set();
    for(const step of steps){
      const id=step[0];
      if(step.endsWith('+')){
        const r=call('admitModel',state,{inputTokens:quote[id]});
        assert.ok(r.allowed);
        claims[id]=r.claim;state=r.budget;active.add(id);
      }else{
        state=call('settleModel',state,{claim:claims[id]},{inputTokens:actual[id]});
        active.delete(id);done.add(id);
      }
      const sum=(set,table)=>[...set].reduce((n,k)=>n+table[k],0);
      if((state.pendingInput||0)!==sum(active,quote)||state.used.inputTokens!==sum(done,actual)||state.used.providerCalls!==done.size){
        failed++;
        break;
      }
    }
  }
  console.log({extra,tested,failed});
}
JS
```

## 5. 自我改进的判定

把同样的合成对照交给主线和独立检出 `31817010` 的 `assessComparisons`。三组旧败新胜和三组旧胜新败，主线均标为 `acceptance-incomplete`，独立版分别是 `repair-observed` 和 `regression`。三道都完成的题，开销分别是 1→2、100→120、110→10。主线按两组中位数得到 90% 改善，独立版逐题计算后的中位节省率为 −20%，结论 `no-demonstrated-improvement`。这说明评判器对合成输入的行为，不能推出真实开发能力提升。

在 `704d01f3` 和 `31817010` 各自的检出根目录分别运行以下同一段命令，记录结果后再比较。

```sh
node --input-type=module <<'JS'
import {assessComparisons} from './src/development/iteration.js';
const pair=(a,b,x=100,y=70)=>({control:{accepted:a,tokens:x},candidate:{accepted:b,tokens:y}});
const repeat=v=>[v,v,v];
for(const rows of [repeat(pair(false,true)),repeat(pair(true,false)),[pair(true,true,1,2),pair(true,true,100,120),pair(true,true,110,10)]]){
 const {decision,improvement,promotable}=assessComparisons(rows,'tokens');
 console.log({decision,improvement,promotable});
}
JS
```
