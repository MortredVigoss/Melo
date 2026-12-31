import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildWorkspaceSnapshot } from '../workspace/workspaceSnapshot.js';
import { runChatAgentExecutionGraph } from './chatExecutionRunner.js';

test('an editor selection or automatic preview is not a model input grant', async t => {
  const home = await mkdtemp(join(tmpdir(), 'melo-boundary-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const secret = randomUUID(), file = randomUUID()+'.md', output = randomUUID();
  const chat = {id:'c', title:'notes', mode:'chat',projectId:null,agentId:'main',
    workspacePath:join(home,'workspaces','chats','c'), messages:[]};
  await mkdir(chat.workspacePath,{recursive:true});
  await writeFile(join(chat.workspacePath,file),secret);
  const state={chats:[chat],tasks:[],projects:[],approvals:[],artifacts:[],externalConnectors:[],projectAgentOverrides:{},
    agentProfiles:{main:{id:'main',tools:[],channels:{}}},settings:{promptHistory:[]},commandRuns:[{chatId:'c',label:'prior',output}]};
  for(const selection of [null,file]){
    state.settings.selectedFilePath=selection;
    const preview=await buildWorkspaceSnapshot(state,null,{chat,home});
    assert.equal(preview.selectedFile.content,secret);
    const execution=await buildWorkspaceSnapshot(state,null,{chat,home, purpose:'turn'});
    assert.equal(execution.rootPath,preview.rootPath);
    assert.deepEqual([execution.entries,execution.selectedFile,execution.filePaths,execution.commandRuns],[[],null,[],[]]);
    for(const workspace of [preview,execution]) {
      const question=randomUUID();
      chat.messages=[{id:randomUUID(),role:'user',content:question}];
      const seen=[];
      await runChatAgentExecutionGraph({config:{authMode:'unset',model:'fixture',systemPrompt:'Answer accurately.'},
        home,state,chat,workspace,connectors:[],skills:[],latestUserMessage:question,agentId:'main',
        _dependencies:{getEmbedding:async()=>null,createReply:async request=>{
          seen.push(JSON.stringify([request.systemPrompt,request.messages]));
          return 'Received.';
        }}});
      assert.ok(seen.length>0);
      for(const text of seen) {
        assert.ok(text.includes(question));
        for (const privateData of [file,secret,output]) assert.equal(text.includes(privateData),false);
      }
    }
  }
});
