// Loopback only. No microphone, accounts or external service.
const { WebSocketServer } = require('ws');
const { readFileSync } = require('node:fs');
const { once } = require('node:events');
const stats = { sessions: 0, audio: 0, earlyAudio: 0, bad: 0, authenticatedProbes: 0, bulletins: 0 };
const report = (_, res) => res.end(JSON.stringify(stats));
const server = process.argv[2]
  ? require('node:https').createServer({cert:readFileSync(process.argv[2]),key:readFileSync(process.argv[3])},report)
  : require('node:http').createServer(report);
const wss = new WebSocketServer({ server });
wss.on('connection',(ws,req) => {
  const requestURL = new URL(req.url, 'http://localhost');
  const [kind, scenario] = requestURL.pathname.slice(1).split('/');
  const live = kind === 'openAI';
  const send = obj => ws.send(JSON.stringify(obj));
  if (kind === 'future' || kind === 'gemini') {
    stats.extensibleSessions = (stats.extensibleSessions || 0) + 1;
    let ready = false;
    ws.on('close', () => { stats.extensibleClosed = (stats.extensibleClosed || 0) + 1; });
    ws.on('message', raw => {
      const e = JSON.parse(raw);
      if (e.hello || e.setup) {
        const valid = kind === 'future'
          ? e.hello.engine === 'unlisted-model-2030' && req.headers['x-custom-token'] === 'fixture' && req.headers['x-app-id'] === 'melo-fixture'
          : e.setup.model === 'models/unlisted-model-2030' && requestURL.searchParams.get('key') === 'fixture' && e.setup.generationConfig.responseModalities[0] === 'AUDIO';
        if (!valid) { stats.bad++; ws.close(); return; }
        if (scenario === 'wait') return;
        ready = true; send(kind === 'future' ? {status:{phase:'connected'}} : {setupComplete:{}});
      } else if (e.packet || e.realtimeInput?.audio) {
        stats.extensibleFrames = (stats.extensibleFrames || 0) + 1;
        if (!ready || Buffer.from(e.packet?.data || e.realtimeInput.audio.data, 'base64').length !== (kind === 'future' ? 960 : 640)) stats.bad++;
        const data = Buffer.alloc(1280, 0x25).toString('base64');
        send(kind === 'future' ? {payload:{chunks:[{pcm:data},{pcm:data}],text:'hello'}} : {
          serverContent:{modelTurn:{parts:[{inlineData:{data,mimeType:'audio/pcm;rate=24000'}},{inlineData:{data,mimeType:'audio/pcm;rate=24000'}}]},outputTranscription:{text:'hello'}}
        });
      } else if (e.pause || e.realtimeInput?.audioStreamEnd) {
        stats.extensibleMuted = (stats.extensibleMuted || 0) + 1;
      } else if (e.resume) { stats.extensibleUnmuted = (stats.extensibleUnmuted || 0) + 1; }
      else stats.bad++;
    });
    return;
  }
  if (scenario?.startsWith('stream')) {
    stats.directSessions = (stats.directSessions || 0) + 1;
    let open = false, frames = 0;
    ws.on('close', () => { stats.directClosed = (stats.directClosed || 0) + 1; });
    ws.on('message', raw => {
      const event = JSON.parse(raw);
      if (event.type === (live ? 'session.start' : 'session.create')) {
        if ((live ? req.headers.authorization !== 'Bearer fixture' : req.headers['x-api-key'] !== 'fixture') || event.session.model !== 'configured-model') stats.bad++;
        if (!live && event.session.tools.length !== 0) stats.bad++;
        if (scenario === 'stream-timeout') return;
        setTimeout(() => { if (ws.readyState === 1) { open = true; send({type: live ? 'session.started' : 'session.created'}); } }, 25);
      } else if (event.type === (live ? 'session.input_audio.append' : 'input_audio_buffer.append')) {
        if (!open) stats.earlyAudio++;
        frames++;
        stats.directFrames = (stats.directFrames || 0) + 1;
        if (scenario === 'stream-error') {
          send({type: 'error', error: {code: 'fixture_error'}});
          send({type: live ? 'session.output_audio.delta' : 'response.output_audio.delta', delta: Buffer.alloc(640).toString('base64')});
          return;
        }
        if (scenario === 'stream-invalid') {
          send({type: live ? 'session.output_audio.delta' : 'response.output_audio.delta', delta: 'invalid audio'});
          return;
        }
        if ([1, 3].includes(frames)) {
          send({type:live ? 'session.input_transcript.delta' : 'conversation.item.input_audio_transcription.delta',delta:'hello'});
          send({type:live ? 'session.output_audio.delta' : 'response.output_audio.delta',delta:Buffer.alloc(640, 0x25).toString('base64')});
          // Deliberately never send response.done or session.closed. Playback must already work.
        }
      } else if (["session.input_audio.mute", "input_audio_mute.commit"].includes(event.type)) {
        stats.directMuted = (stats.directMuted || 0) + 1;
      } else if (["session.input_audio.unmute", "input_audio_unmute.commit"].includes(event.type)) {
        stats.directUnmuted = (stats.directUnmuted || 0) + 1;
      } else stats.bad++;
    });
    return;
  }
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
    if (event.type === (live ? 'session.commentary.append' : 'speech_text_buffer.commit')) {
      const words = live ? event.content : event.text;
      if (!ready || !words || (live && event.delegation_id !== null)) stats.bad++;
      stats.bulletins++;
      answered = true;
      const delta = Buffer.alloc(640,0x25).toString('base64');
      send({type:live ? 'session.output_audio.delta' : 'response.output_audio.delta',delta});
      if (scenario === 'weather-hold') return;
      if (scenario === 'weatherveto') {
        send({type:live ? 'session.delegation.created' : 'response.function_call_arguments.done'});
        return;
      }
      if (live || scenario === 'wrongweather') send({type:live ? 'session.output_transcript.delta' : 'response.output_text.delta',delta:scenario === 'wrongweather' ? 'It is 400 degrees!' : words});
      if (!live && scenario === 'weather-late-veto') send({type:'response.function_call_arguments.done'});
      if (!live) send({type:'response.output_audio.done'});
      return;
    }
    if (live && event.type === 'session.close') {
      if (scenario === 'late-delegate' || scenario === 'weather-late-veto') send({type:'session.delegation.created',delegation:{id:'d2',target:'client'}});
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
    if (scenario === 'response-canceled') { send({type:'response.canceled'}); return; }
    if (scenario === 'hold') return;
    const bytes = Buffer.alloc(640,0x25).toString('base64');
    send({type:live ? 'session.output_audio.delta' : 'response.output_audio.delta',delta:bytes});
    send({type:live ? 'session.output_transcript.delta' : 'response.output_text.delta',delta:scenario === 'claim' ? 'I have sent the email.' : 'Hello!'});
    if (scenario === 'delegate' || scenario === 'originalveto') {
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
