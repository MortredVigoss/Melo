# Melo RSI 设计依据与可复验记录

2026-12-17 · [返回设计稿](../rsi-design-20261217.md) · Node v22.22.2 · 桌面代码 `704d01f3c2796c5818bc83a73014e21e971d3946`

本页记录旧实现。这里没有修复候选，也没有可宣称的收益。真实模型、用户会话、计费接口、设备和更新器不在本次执行范围。

## 一、对照实验能识别哪些改善

[桌面默认值](../../desktop-ui/features/development/panel.js)为 1 对、20 万 token 和 90 分钟。[iterationPlan 与 assessComparisons](../../src/development/iteration.js) 限 1 至 3 对，给初始作业留一半额度，剩余均分，每个试验至少 45,000 token。3 对的最低配置为 4 × 3 × 45,000 = 540,000。它是准入额度，不是已消费量。

| 合成输入 | 实际结果 | 应如何解读 |
| --- | --- | --- |
| 1 对均成功，100 → 70 | `insufficient-repetitions` | 只证明能跑通 |
| 3 对均成功，每题 100 → 70 | `measured-improvement`，30% | 同题效率可比较 |
| 3 对旧败新胜 | `acceptance-incomplete` | 需分清产品失败与环境无效，可能是有效修复 |
| 3 对旧胜新败 | `acceptance-incomplete` | 同一个标签也掩盖了退步 |
| 3 对均成功，分别 1 → 2、100 → 120、110 → 10 | `measured-improvement`，90% | 分别取两组中位数，掩盖两道题变贵。逐题节省比例的中位数为 −20% |

```sh
node --input-type=module - <<'JS'
import {iterationPlan,assessComparisons} from './src/development/iteration.js'
for (const options of [{},{repetitions:3},{repetitions:3,totalTokens:540000}]) {
  try {
    const plan=iterationPlan({nextGoal:'isolated probe',acceptance:'true',...options})
    console.log(plan.repetitions,plan.totalTokens)
  } catch(e) { console.log(e.message) }
}
const pair=(a,b,x=100,y=70)=>({control:{accepted:a,tokens:x},candidate:{accepted:b,tokens:y}})
const triple=x=>[x,x,x]
for (const rows of [[pair(true,true)],triple(pair(true,true)),triple(pair(false,true)),
   triple(pair(true,false)),[pair(true,true,1,2),pair(true,true,100,120),pair(true,true,110,10)]]) {
  console.log(assessComparisons(rows,'tokens'))
}
JS
```

## 二、同一批公开样本不能直接跨版打分

[8 个历史探针](melo-rsi-5e10f150.json)和[工作表](../melo-rsi-worksheet.md)在当时的基线尚未收录。旧提交只在原独立检出可用。用独立检出中的 `git archive 5e10f150 shared/agent src/shared package.json` 取出该提交的共享源，排除其未提交修改。分别从两份源码调用 `shared/agent/index.js` 的 `evaluate`。按顺序传入 `steps`，将上一步返回的 `policy` 传至下一步，比较末步 `field` 与 `target`。

| 编号 | 主线 704d01f3 | 独立快照 5e10f150 |
| --- | --- | --- |
| F01 | 正常对照和重复目标均保留图片工具 | 正常保留，重复原目标时丢失工具 |
| F05 | 两项均返回 `UNKNOWN_OPERATION` | 对照只选 A、C，变体多出 B |
| F06 | 对照允许，改分组后依然允许 | 同样的偏差 |
| F11 | 两项均返回 `UNKNOWN_OPERATION` | 对照逐张，冲突时错误合并 |

对照依据来自工作表。接口缺失只说明该探针无法比较。两版均可观察到的 F06 再向下追踪到主线桌面模拟接口。跨端一致性工具 [compareTaskReports](../../scripts/eval-agent-tasks.js) 要求同一题集、同一包和相同的成功报告，应保留原用途。

## 三、从聊天调用追到请求和落盘

[sendChatMessage](../../src/services/chat/sendChatMessage.js) 建立本轮权限 → [invokeModel](../../src/services/chat/execution/invokeModelNode.js) 按实时工具权限检查能否处理图片 → [inferImageTask 与 runImageTaskWithReceipt](../../src/services/chat/imageTask.js) 建立逐张任务并派发 → 本机 HTTP 模拟服务记录输入 → 助手消息的完成回执落盘 → 相同请求标识重放。

[addSupplement](../../src/services/chat/supplements.js) 在第一项的响应返回前成功登记补充。现有循环会检查当前工具能否使用。只改变分组仍允许使用图片工具，预先建立的旧任务列表继续执行。下列 `R` 和 `B` 表示与合成红图、蓝图原始字节相同。`saved` 读取已保存消息的 `completedSteps`。这轮未对磁盘上的输出文件另算哈希。

```jsonl
{"id":"base","change":null,"ack":null,"count":2,"received":[["R"],["B"]],"outcome":"completed","saved":2,"reason":"IMAGE_SAVED","replayed":true,"replayAdded":0}
{"id":"same","change":"仍然逐张处理","ack":true,"count":2,"received":[["R"],["B"]],"outcome":"completed","saved":2,"reason":"IMAGE_SAVED","replayed":true,"replayAdded":0}
{"id":"regroup","change":"改为合并处理","ack":true,"count":2,"received":[["R"],["B"]],"outcome":"completed","saved":2,"reason":"IMAGE_SAVED","replayed":true,"replayAdded":0}
{"id":"stop","change":"不要再使用工具","ack":true,"count":1,"received":[["R"]],"outcome":"partial","saved":1,"reason":"IMAGE_PERMISSION_REVOKED","replayed":true,"replayAdded":0}
```

按“改分组后未经确认不额外派发”的目标，`regroup` 应只有一次请求，实收两次。其余三项符合对照预期。下面命令复用[仓库夹具](../../src/services/chat/imageTurn.regression.test.js)，只断言补充登记与重放有效，**业务判定看收到的请求和保存回执**。测试服务只监听本机，输入为合成图片。依赖需与基准匹配。

```sh
set -e
test "$(git rev-parse HEAD)" = 704d01f3c2796c5818bc83a73014e21e971d3946
git diff --quiet HEAD -- src shared/agent
python3 - <<'PY'
import os, tempfile, subprocess, pathlib
path = pathlib.Path('src/services/chat/imageTurn.regression.test.js')
harness = path.read_text().split("test('follow-up edit uses")[0]
assert harness.rstrip().endswith('return {home,workspace,requests,context,scope,state,scene,send};\n}')
probe = """
const {beginSupplements, addSupplement, endSupplements} = await import('./supplements.js')
for (const [id,change] of [['base',null],['same','仍然逐张处理'],
  ['regroup','改为合并处理'],['stop','不要再使用工具']]) {
  test(id, async t => {
    const requestId='rsi-'+id, content='逐张调亮这些照片'
    let ack=null
    const f=await fixture(t,n=>{
      if (n===1 && change) ack=!!addSupplement('chat',change,{
        home:f.home,requestId,supplementId:'s1'
      })
      return {bytes:blue}
    })
    const options={content,imageTask:null,attachments:[
      {id:'warm',kind:'image',url:dataUrl(red)},
      {id:'cool',kind:'image',url:dataUrl(blue)}]}
    const run=beginSupplements('chat',f.context(requestId),content)
    t.after(()=>endSupplements('chat',run))
    const result=await f.send(requestId,options)
    const count=f.requests.length
    const saved=(await f.state()).chats[0].messages.find(row=>row.id===result.assistantMessage?.id)
    const replay=await f.send(requestId,options)
    const received=f.requests.map(r=>(r.images||[]).map(img=>
      img.equals(red)?'R':img.equals(blue)?'B':'other'))
    console.log('RSIPROBE',JSON.stringify({id,change,ack,count,received,
      outcome:result.outcome,saved:saved?.metadata?.completion?.completedSteps,
      reason:saved?.metadata?.completion?.reason,replayed:replay.replayed,
      replayAdded:f.requests.length-count}))
    if(change) assert.ok(ack)
    assert.equal(f.requests.length,count)
    assert.equal(replay.replayed,true)
  })
}
"""
with tempfile.TemporaryDirectory(prefix='melo-rsi-synthetic-') as d:
    env = dict(PATH=os.environ['PATH'], HOME=d, TMPDIR=d, MELO_HOME=d+'/home',
               MELO_TEST_MODE='1', MELO_DREAMING_ENABLED='0',
               MELO_MOCK_RESPONSE='fixture reply', MELO_CODEX_DISABLE_CLI_FALLBACK='1')
    subprocess.run(['node','--input-type=module','-'], input=harness+probe,
                   cwd=path.parent,env=env,text=True,timeout=35,check=True)
PY
```

## 四、工程验证与晋级之间的边界

- [service.js](../../src/development/service.js) 的 `create` 在两个子任务中都以父候选为起点。`scheduleComparison` 只切换文件工具实现。未修改该工具会走 `unchanged-toolchain`。现有[测试](../../src/development/service.test.js)确认传入了函数，模拟实施直接写文件，不能证明它靠新能力解决了新问题。
- `requiredCommands` 把验收程序放进命令参数。[运行器](../../src/development/runner.js)在回执内保留参数，[复核 Agent](../../src/development/agent.js)能从验证证据读取。公开样例可练习，独立题的答案不应出现在候选工作树、命令行或复核的原始日志。
- `evidenceCurrent` 会核验源码树、命令、日志、审查等证据。`exportCandidate` 没有核对改善裁决。[原生准备](../../src/development/nativeRelease.js)复用此导出，仍有单独的设备与签名要求。本次只跟踪到准备入口，没有发起安装。
- 首次尝试启动回环模拟服务时，沙箱拒绝监听。获准后已在隔离目录完整重跑。运行时出现两份 libvips 的同名类警告，四组均完成，未对原生依赖做修改。
