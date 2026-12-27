import test from 'node:test';
import assert from 'node:assert/strict';
import { fileReadTool } from './fileReadTool.js';
import { fileWriteTool } from './fileWriteTool.js';
import { fileEditTool } from './fileEditTool.js';
import { globTool } from './globTool.js';
import { compileFunctionTool } from '../functionSchema.js';
import { toolDefinitionsForProtocol } from '../toolProtocol.js';
import { requiredPromptTokens } from '../../../shared/agent/contextBudget.js';

const tools = [fileReadTool, fileWriteTool, fileEditTool, globTool];
const compile = () => tools.map(tool=>({tool,...compileFunctionTool(tool)}));

test('versioned file tools fit the pre-transaction catalog without dropping schema fields', () => {
  const compiled=compile();
  // Measured against the four definitions on master 77bd0c39. Keep this
  // comparison on the actual wire schema, including the cost of the new keys.
  const wire=toolDefinitionsForProtocol(compiled,'responses');
  assert.ok(JSON.stringify(wire).length<=3800);
  assert.ok(requiredPromptTokens({toolDefinitions:wire})-requiredPromptTokens()<=1271);
  for(const protocol of ['responses','anthropic','chat-completions']){
    for(const [i,d] of toolDefinitionsForProtocol(compiled,protocol).entries()){
      const params=d.input_schema || d.function?.parameters || d.parameters;
      assert.deepEqual(Object.keys(params.properties),Object.keys(tools[i].parametersSchema.properties));
      for(const f of tools[i].parametersSchema.required)assert.ok(params.required.includes(f));
    }
  }
});

test('strict and loose requests keep guarded edits, literal replacement and guarded creation distinct', () => {
  const [,write,edit]=compile();
  for(const strict of [true,false]){
    const parse=(tool,args)=>tool.parse(JSON.stringify(args),{strict});
    const data={path:'local/a',expected_version:'a'.repeat(64),start_line:1,end_line:3,
      append:null,old_string:null,new_string:'two lines\n',replace_all:null};
    const ok=parse(edit,data).args;
    assert.equal(ok.expected_version,data.expected_version);
    assert.equal(ok.end_line,3);
    assert.equal(parse(edit,{...data,start_line:0}).error,'INVALID_TOOL_ARGUMENTS');
    assert.equal(parse(edit,{...data,append:'yes'}).error,'INVALID_TOOL_ARGUMENTS');
    assert.equal(parse(write,{path:'p',content:'abc',expected_version:'missing'}).args.expected_version,'missing');
    assert.equal(parse(edit,{path:'p',old_string:'x',new_string:'',replace_all:false}).args.old_string,'x');
    assert.equal(parse(write,{path:'p',expected_version:'missing'}).error,'INVALID_TOOL_ARGUMENTS');
  }
});
