// What a client without a page sees of a run.
import { LOCAL_API_TOKEN_HEADER } from '../../web/localApiAuth.js';

export const until = async (what, check) => {
  for (const end = Date.now() + 15_000; Date.now() < end;) { const value = await check(); if (value) return value; await new Promise(done => setTimeout(done, 25)); }
  throw new Error(`Timed out: ${what}`);
};

/** A window: it reads the events of a run until it closes. */
export function openWindow(melo, path, body) {
  const controller = new AbortController(), events = [];
  const headers = { 'content-type': 'application/json', [LOCAL_API_TOKEN_HEADER]: melo.token };
  const ended = (async () => {
    const response = await fetch(melo.base + path, { method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}), signal: controller.signal });
    if (!response.ok) { events.push({ event: `http ${response.status}`, payload: await response.json() }); return; }
    let buffer = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(end + 2)) {
        const event = /^event: (.*)$/m.exec(buffer.slice(0, end)), data = /^data: (.*)$/m.exec(buffer.slice(0, end));
        if (event) events.push({ event: event[1], payload: JSON.parse(data[1]) });
      }
    }
  })().catch(error => { if (!controller.signal.aborted) throw error; });
  const find = name => events.findLast(row => row.event === name)?.payload;
  return { events, ended, find, see: (name, test = () => true) => until(name, () => { const payload = find(name); return payload && test(payload) && payload; }), close: async () => { controller.abort(); await ended; } };
}
