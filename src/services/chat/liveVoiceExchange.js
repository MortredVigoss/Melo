import { updateStateAtomically } from '../../state/stateStore.js';
import { generateChatTitle } from './providerErrors.js';
import { refreshChatMemorySummary } from '../../memory/chatThreadContext.js';

// A transcript with no tool or completion receipt. Persist both sides in the same
// transaction so a reload or an HTTP retry never leaves a half turn.
export async function saveLiveVoiceExchange(body, options) {
  const { chatId, id, question, answer } = body ?? {};
  if (typeof chatId !== 'string' || typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ||
      ![question,answer].every(s => typeof s === 'string' && s.trim() && s.length <= 12000)) {
    throw Object.assign(new Error('Invalid live voice exchange'), {statusCode:400});
  }
  await updateStateAtomically(state => {
    const chat = state.chats.find(item => item.id === chatId);
    if (!chat || chat.locked) throw Object.assign(new Error('Chat is unavailable'), {statusCode:409});
    const userId = 'live-user-' + id;
    const replyId = 'live-answer-' + id;
    const existing = chat.messages.find(message => message.id === userId);
    if (existing) {
      if (existing.content !== question || !chat.messages.some(row => row.id === replyId && row.content === answer)) {
        throw Object.assign(new Error('Voice turn ID already used'), {statusCode:409});
      }
      return;
    }
    const createdAt = new Date().toISOString();
    if (!chat.messages.length && (!chat.title || chat.title === 'New chat')) chat.title = generateChatTitle(question);
    chat.messages.push({id:userId,role:'user',content:question,createdAt}, {id:replyId,role:'assistant',content:answer,createdAt});
    chat.updatedAt = createdAt;
    refreshChatMemorySummary(chat);
  },options);
  return { ok:true };
}
