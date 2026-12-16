import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveReplyLocale } from './locale.js';
import { runtimeMessage, executionMessage, runtimeStageName, runtimeStageOutput } from './runtimeMessages.js';
import { multilingualImageAction } from './imageLanguage.js';
import { inferImageTask } from '../../src/services/chat/imageTask.js';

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
test('Japanese, Korean and Spanish image actions reach the actual image workflow; discussions do not spend quota', () => {
  const input=[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,YQ=='}}]}];
  for(const text of ['猫を描いて','고양이를 그려줘','Dibuja un gato']) assert.equal(inferImageTask(text,[],null)?.action,'generate',text);
  for(const text of ['写真の背景を変えて','사진 배경을 바꿔','Cambia el fondo de la foto']) assert.equal(inferImageTask(text,input,null)?.action,'edit',text);
  for(const text of ['画像を生成しないで','이미지를 생성하지 마','No dibuja una imagen','Cómo crear una imagen','「猫を描いて」とは何ですか']) { assert.equal(multilingualImageAction(text,true),null);assert.equal(inferImageTask(text,input,null),null,text); }
  assert.equal(inferImageTask('猫を描いて',[],{action:'analyze'}).action,'analyze');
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

test('the portable image predicates distinguish discussion, constraints and an explicit follow-up', async () => {
  const {evaluateJSON} = await import('./index.js');
  const read=(op,text)=>JSON.parse(evaluateJSON(JSON.stringify({version:1,op,text}))).value;
  for (const text of ['你为什么换了背景？','不要换背景，只说怎么处理','What prompt should I use to replace the background?']) {
    assert.equal(read('imageDiscussion',text),true);
  }
  for (const text of ['不要换背景，把人物调亮','你为什么换了背景？请把这张图的背景改回白色。','能帮我把背景换成红色吗？']) {
    assert.equal(read('imageDiscussion',text),false);
  }
  const positive=read('affirmativeImageText','请分别调整这两张图的亮度，别改脸。');
  assert.match(positive,/分别调整/u);
  assert.doesNotMatch(positive,/改脸/u);
});

test('Spanish creation follows the requested medium or drawing command across subjects',()=>{
  for(const subject of ['un faro entre las olas','una brújula antigua','dos bailarines','un gato']) {
    for(const text of ['Dibuja '+subject,'Por favor, pinta '+subject,'Crea una ilustración de '+subject]) {
      assert.equal(multilingualImageAction(text),'generate',text);
      assert.equal(inferImageTask(text,[],null)?.action,'generate',text);
    }
    for(const text of ['Crea una historia sobre '+subject,'Genera una descripción de '+subject,
      'No dibuja '+subject,'Explica cómo se dibuja '+subject,'Traduce “Dibuja '+subject+'”',
      '«Dibuja '+subject+'»','Dibuja '+subject+' en ASCII']) {
      assert.notEqual(multilingualImageAction(text),'generate',text);
      assert.notEqual(inferImageTask(text,[],null)?.action,'generate',text);
    }
  }
  for(const text of ['Crea una historia sobre una imagen','Genera un texto para un póster',
    'Genera un prompt para una foto','Cómo crear una ilustración','Quiero saber si dibuja una imagen']) {
    assert.notEqual(multilingualImageAction(text),'generate',text);
    assert.notEqual(inferImageTask(text,[],null)?.action,'generate',text);
  }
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

test('quoted language, place names and image output constraints remain separate',()=>{
  for(const text of ['Visit Los Angeles','Compare El Paso','Explain “hola”','Tell me what “¿Cómo está?” means','Translate 「ありがとう」']) {
    assert.equal(resolveReplyLocale({text,interfaceLanguage:'ja'}),'en',text);
  }
  for(const text of ['Dibújame una torre','Genera un póster con texto','Crea imágenes de pájaros']) {
    assert.equal(multilingualImageAction(text),'generate',text);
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
  const prompts=['核对文档中的单价','查找本地区可用的活动'].map(goal=>{
    const state=get('goal',{action:'start',goal});
    return get('goal',{action:'request',state,observations:[]}).systemPrompt;
  });
  for(const prompt of prompts){
    assert.match(prompt,/never recreate the denied effect/iu);
    assert.match(prompt,/successful observation IDs/iu);
    assert.doesNotMatch(prompt,/forecast beyond|fabricate a forecast|look up an address/iu);
  }
});

test('an operation in a document or data medium never starts automatic image work', () => {
  const input = [{role:'user', content:[{type:'image_url', image_url:{url:'data:image/png;base64,YQ=='}}]}];
  for (const text of [
    'Pinta la celda A1 de rojo en Excel', 'Dibuja una tabla en Markdown',
    'Pinta los encabezados de la hoja de cálculo', 'Dibuja un triángulo en SVG',
    'Dibuja una cuadrícula con Python', 'Cambia el color de una columna de la tabla',
    'Draw a table in Markdown', 'Paint the selected cells blue', '请画一张 Markdown 表格',
    '表をMarkdownで描いて', '마크다운으로 표를 그려줘',
  ]) {
    for (const messages of [[], input]) {
      assert.equal(['generate','edit'].includes(multilingualImageAction(text, !!messages.length)), false, text);
      assert.equal(['generate','edit'].includes(inferImageTask(text, messages, null)?.action), false, text);
    }
  }
  for (const text of ['Genera una ilustración de una tabla de madera', 'Dibuja una imagen de celdas de una prisión', 'Dibuja una bicicleta junto al río', 'Pinta un mural con letras']) {
    assert.equal(inferImageTask(text, [], null)?.action, 'generate', text);
  }
});
