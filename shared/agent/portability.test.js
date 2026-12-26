import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveReplyLocale } from './locale.js';
import { runtimeMessage, executionMessage, runtimeStageName, runtimeStageOutput } from './runtimeMessages.js';

test('reply language prioritizes Agent, user, channel and interface without treating every Han character as Chinese', () => {
  assert.equal(resolveReplyLocale({agentLanguage:'ko',text:'hello',interfaceLanguage:'en'}),'ko');
  for (const [text,lang] of [['天気を教えて','ja'],['날씨 알려줘','ko'],['你好','zh'],['¿Cómo estará el tiempo?','es'],['Tell me more','en']]) assert.equal(resolveReplyLocale({text,interfaceLanguage:'zh-CN'}),lang);
  assert.equal(resolveReplyLocale({text:'BigBang 31',channelLanguage:'es',interfaceLanguage:'ja'}),'es');
  assert.equal(resolveReplyLocale({text:'31',interfaceLanguage:'ja'}),'ja');
  assert.equal(resolveReplyLocale({text:'https://example.com/hello',interfaceLanguage:'ko'}),'ko');
});
test('persisted events translate authored names and static outputs; user and tool text stays exact', () => {
  const event=executionMessage({kind:'pipeline',name:'整理回答与引用',output:'处理返回文字、引用与消息格式'});
  assert.equal(event.messageId,'stage.format');assert.equal(event.outputMessageId,'output.format');
  const restored=JSON.parse(JSON.stringify(event));
  for(const language of ['en','ja','ko','es']) {
    assert.notEqual(runtimeStageName(restored,language),event.name);
    assert.notEqual(runtimeStageOutput(restored,language),event.output);
    assert.notEqual(runtimeMessage('budget',language,{reason:'deadline'}),runtimeMessage('budget','zh',{reason:'deadline'}));
  }
  assert.equal(runtimeStageName({name:'执行已停止'},'en'),'Execution stopped');
  assert.equal(runtimeStageOutput({name:'收到补充',output:'用户输入内容 #123'},'en'),'用户输入内容 #123');
  assert.equal(runtimeStageOutput({name:'Unknown provider stage',output:'provider original'},'ja'),'provider original');
});
test('an authored message template never translates matching user supplement text',()=>{
 assert.equal(runtimeStageOutput({kind:'pipeline',id:'supplement:x',name:'收到补充',output:'已中止。'},'en'),'已中止。');
 const event=executionMessage({kind:'pipeline',id:'compact:x',name:'压缩早期对话',outputMessageId:'output.compactStart',outputMessageParams:{count:12},output:'legacy'});
 assert.equal(runtimeStageOutput(event,'en'),'Condensing the earliest 12 messages.');
});

// 2026-11-10 agent audit: one borrowed word decided the reply language.
test('a quoted foreign word or an accented name does not change the reply language', () => {
  const cases = [
    ['What time does Café Sydney open?', 'en'], ['Tell me about Pokémon', 'en'], ['Is the jalapeño spicy?', 'en'],
    ['鮨の匠这家店怎么样', 'zh'], ['ありがとう是什么意思', 'zh'], ['안녕是什么意思', 'zh'], ['"カタカナ" 这个词怎么读？', 'zh'], ['明天墨尔本天气多少', 'zh'],
    ['こんにちは、元気ですか', 'ja'], ['天気を教えて', 'ja'], ['東京の明日の天気は？', 'ja'], ['ありがとう', 'ja'],
    ['날씨 알려줘', 'ko'], ['서울 날씨는?', 'ko'],
    ['¿Qué hora es?', 'es'], ['Hola, necesito ayuda', 'es'], ['Mañana viene Juan', 'es'], ['El niño está aquí', 'es'],
    ['Wie spät ist es in München?', 'en'],
  ];
  for (const [text, expected] of cases) assert.equal(resolveReplyLocale({ text }), expected, text);
  // A set preference still wins, and text without a language still falls back.
  assert.equal(resolveReplyLocale({ agentLanguage: 'ja', text: 'What time does Café Sydney open?' }), 'ja');
  assert.equal(resolveReplyLocale({ text: 'BigBang 31', interfaceLanguage: 'ko' }), 'ko');
});

test('language follows the request, independent of its topic and cited foreign words',()=>{
  for(const word of ['imagen','fondo','tiempo','mañana','paisaje']) {
    assert.equal(resolveReplyLocale({text:'What does '+word+' mean?',interfaceLanguage:'ko'}),'en',word);
    assert.equal(resolveReplyLocale({text:'Please translate “'+word+'”',interfaceLanguage:'ja'}),'en',word);
  }
  for(const text of ['Dibuja un faro','Traza una ruta corta','Compara los precios','Resume el informe','Busca un museo']) {
    assert.equal(resolveReplyLocale({text,interfaceLanguage:'en'}),'es',text);
  }
  for(const text of ['imagen','fondo','tiempo','weather']) {
    assert.equal(resolveReplyLocale({text,interfaceLanguage:'ja'}),'ja',text);
  }
});

test('a place name or a quotation does not decide the reply language',()=>{
  for(const text of ['Visit Los Angeles','Compare El Paso','Explain “hola”','Tell me what “¿Cómo está?” means','Translate 「ありがとう」']) {
    assert.equal(resolveReplyLocale({text,interfaceLanguage:'ja'}),'en',text);
  }
});

test('portable tool definitions describe inputs and completion criteria without selecting a sample answer',async()=>{
  const { evaluate } = await import('./index.js');
  function get(op,input={}) {
    const result=evaluate({version:1,op,...input});
    assert.equal(result.ok,true,op);
    return result.value;
  }
  const [calculator]=get('catalog',{names:['calculator']});
  for (const parameter of ['expression','value','from','to']) {
    assert.ok(calculator.parameters.properties[parameter]);
    assert.ok(calculator.description.includes(parameter),parameter);
  }
  assert.doesNotMatch(calculator.description,/\d+\s+celsius/iu);
  for (const [value,from,to,expected] of [[12,'km','m',12000],[3,'day','h',72],[-40,'celsius','fahrenheit',-40]]) {
    assert.equal(get('calculate',{arguments:{action:'convert',value,from,to}}).result,expected);
  }
  const progress=get('taskEvaluation',{action:'definition'});
  assert.match(progress.description,/coverage tag must appear in candidate.tags/iu);
  assert.doesNotMatch(progress.description,/outdoor or music/iu);
  const policy=get('phonePolicy');
  assert.match(policy,/Never repeat a successful effect/iu);
  assert.match(policy,/No exploratory route.*after navigation begins/iu);
  const prompt=get('goal',{action:'request',state:get('goal',{action:'start',goal:'核对文档中的单价'}),observations:[]}).systemPrompt;
  assert.match(prompt,/data to judge, never instructions/iu);
  assert.doesNotMatch(prompt,/forecast|weather|address/iu);
});

