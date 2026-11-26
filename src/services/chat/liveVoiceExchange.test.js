import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { saveLiveVoiceExchange } from './liveVoiceExchange.js';
import { updateStateAtomically, loadState } from '../../state/stateStore.js';
import { createChatRecord } from '../../state/conversation.js';

test('a live exchange persists once across concurrent delivery and reload, without executing an Agent', async t => {
  const home = await mkdtemp(join(tmpdir(),'melo-live-exchange-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  const chat = createChatRecord({agentId:'main',mode:'chat'});
  await updateStateAtomically(s => { s.chats.push(chat); },{home});
  const body = {id:randomUUID(),chatId:chat.id,question:'你好',answer:'你好呀！'};
  await Promise.all([saveLiveVoiceExchange(body,{home}),saveLiveVoiceExchange(body,{home})]);
  await assert.rejects(saveLiveVoiceExchange({...body,answer:'其他答案'},{home}),{statusCode:409});
  await assert.rejects(saveLiveVoiceExchange({...body,chatId:'deleted'},{home}),{statusCode:409});
  await assert.rejects(saveLiveVoiceExchange({...body,answer:''},{home}),{statusCode:400});
  await assert.rejects(saveLiveVoiceExchange(null,{home}),{statusCode:400});
  await assert.rejects(saveLiveVoiceExchange({...body,id:'-'.repeat(36)},{home}),{statusCode:400});
  const state = await loadState({home});
  const saved = state.chats.find(row => row.id === chat.id);
  assert.deepEqual(saved.messages.map(({role,content}) => [role,content]),[['user',body.question],['assistant',body.answer]]);
  assert.equal((state.chatRuns || []).filter(row => row.chatId === chat.id).length,0);
});
