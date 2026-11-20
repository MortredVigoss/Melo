// Loopback only. No microphone, accounts or external service.
const { WebSocketServer } = require('ws');
const { readFileSync } = require('node:fs');
const { once } = require('node:events');
const stats = { sessions: 0, audio: 0, earlyAudio: 0, bad: 0, authenticatedProbes: 0 };
const report = (_, res) => res.end(JSON.stringify(stats));
const server = process.argv[2]
  ? require('node:https').createServer({cert:readFileSync(process.argv[2]),key:readFileSync(process.argv[3])},report)
  : require('node:http').createServer(report);
const wss = new WebSocketServer({ server });
wss.on('connection',(ws,req) => {
  const [kind, scenario] = req.url.slice(1).split('/');
  const live = kind === 'openAI';
  const send = obj => ws.send(JSON.stringify(obj));
  let ready = false, answered = false;
  ws.on('message',raw => {
    const event = JSON.parse(raw);
    if (event.type === (live ? 'session.start' : 'session.create')) {
      if (scenario === 'ui-probe') {
        const valid = live && req.headers.authorization === 'Bearer fixture-voice-key' &&
          event.session.model === 'gpt-live-1.1' && event.session.delegation?.type === 'client';
        if (valid) stats.authenticatedProbes++;
        else stats.bad++;
        send({type:valid ? 'session.started' : 'error'});
        return;
      }
      if (event.session.model !== 'configured-model' || (live
        ? req.headers.authorization !== 'Bearer fixture' || event.session.delegation.type !== 'client' || event.session.delegation.responses
        : req.headers['x-api-key'] !== 'fixture' || event.session.tools[0]?.name !== 'handoff_to_melo')) stats.bad++;
      stats.sessions++;
      setTimeout(() => { if (ws.readyState === 1) { ready = true; send({ type: live ? 'session.started' : 'session.created' }); } },25);
      return;
    }
    if (live && event.type === 'session.close') {
      if (scenario === 'late-delegate') send({type:'session.delegation.created',delegation:{id:'d2',target:'client'}});
      send({type:'session.closed'});
      return;
    }
    if (!ready) stats.earlyAudio++;
    if (event.type !== (live ? 'session.input_audio.append' : 'input_audio_buffer.append')) stats.bad++;
    if (Buffer.from(event.audio || '', 'base64').length !== 640) stats.bad++;
    stats.audio++;
    if (answered) return;
    answered = true;
    if (scenario === 'error') { send({type:'error'}); return; }
    if (scenario === 'hold') return;
    const bytes = Buffer.alloc(640,0x25).toString('base64');
    send({type:live ? 'session.output_audio.delta' : 'response.output_audio.delta',delta:bytes});
    send({type:live ? 'session.output_transcript.delta' : 'response.output_text.delta',delta:scenario === 'claim' ? 'I have sent the email.' : 'Hello!'});
    if (scenario === 'delegate') {
      const event = live ? {type:'session.delegation.created',delegation:{id:'d1',target:'client'}} : {type:'response.function_call_arguments.done',name:'handoff_to_melo',call_id:'d1',arguments:'{}'};
      send(event); send(event);
    } else if (!live) send({type:'response.done',response:{status:'completed'}});
  });
});
server.listen(0,'127.0.0.1', async () => {
  console.log(server.address().port);
  await once(process.stdin,'end');
  for (const ws of wss.clients) ws.terminate();
  server.close();
});
process.stdin.resume();
