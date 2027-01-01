// What a window needs to show a run that it did not watch from the start.
//
// Every event of the run passes through `record`. Only the last state of each
// thing is kept (the text so far, each open question, each running tool, the
// latest scene), in the order in which it last changed, so the memory of a long
// run stays small and a window that arrives late is up to date at once.
const PROMPTS = new Set(['tool_permission', 'capability_request']);
const PROMPT_ENDS = new Set(['tool_permission_closed', 'capability_request_closed']);

export function createRunReplay() {
  const slots = new Map();
  const texts = { delta: '', reasoning: '' };
  const put = (key, event, payload) => { slots.delete(key); slots.set(key, { event, payload }); };

  function record(event, payload = {}) {
    if (event === 'delta' || event === 'reasoning') {
      if (event === 'delta' && (payload.restart || payload.draftVersion !== slots.get(event)?.payload.draftVersion)) texts.delta = '';
      texts[event] = typeof payload.text === 'string' ? payload.text : texts[event] + (payload.delta || '');
      // Without the piece itself: a voice that reads the pieces aloud must not start over.
      put(event, event, { ...payload, delta: '', text: texts[event] });
    } else if (PROMPTS.has(event)) put(`prompt:${payload.requestId}`, event, payload);
    else if (PROMPT_ENDS.has(event)) answered(payload.requestId);
    else if (event === 'tool_calls_start') {
      // The words before a tool call are replaced by the ones after it.
      texts.delta = '';
      slots.delete('delta');
      for (const call of payload.calls || []) put(`call:${call.id}`, event, { ...payload, calls: [call] });
    } else if (event === 'tool_calls_done') {
      for (const result of payload.results || []) slots.delete(`call:${result.id}`);
    } else if (event === 'command_started' || event === 'tool_output') put(`${event}:${payload.handle}`, event, payload);
    else if (event === 'command_finished') {
      slots.delete(`command_started:${payload.handle}`);
      slots.delete(`tool_output:${payload.handle}`);
    } else if (event === 'execution_event') {
      // Timings are written to the log; a window shows none of them later.
      if (payload.kind !== 'performance') put(`stage:${payload.kind}:${payload.id}`, event, payload);
    } else put(event, event, payload);
  }
  function answered(requestId) { slots.delete(`prompt:${requestId}`); }

  return { record, answered, events: () => [...slots.values()], clear: () => slots.clear() };
}
