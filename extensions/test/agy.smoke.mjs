import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sdk = process.env.PI_SDK_ROOT ?? path.resolve(path.dirname(process.execPath),'../lib/node_modules/@earendil-works/pi-coding-agent');
assert.ok(sdk && path.isAbsolute(sdk));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-acp-test-'));
try {
  const log = path.join(root, 'frames');
  const fake = path.join(root, 'agy');
  fs.writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
assert.equal(args[0], '--settings');
assert.equal(JSON.parse(args[1]).toolPermission, 'strict');
assert.deepEqual(args.slice(2), ['acp','--include-default-customizations=false','--agent','pi-tool-bridge']);
assert.match(fs.readFileSync('.agents/agents/pi-tool-bridge.md','utf8'), /tools: \\[\\]/);
assert.equal(process.env.SYNTHETIC_SECRET, undefined);
const send = obj => console.log(JSON.stringify({jsonrpc:'2.0', ...obj}));
const sessionId = 'S';
const update = update => send({method:'session/update', params:{sessionId,update}});
const text = text => update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
const model = 'gemini-4-carbon';
const configOptions = currentValue => [{category:'model', id:'choice', type:'select', currentValue, options:[{value:model}]}];
const scenario = fs.readFileSync(${JSON.stringify(path.join(root,'case'))}, 'utf8');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  fs.appendFileSync(${JSON.stringify(log)},line+'\\n');
  const {id,method,params} = JSON.parse(line);
  const reply = result => send({id,result});
  if (method === 'initialize') {
    assert.equal(params.protocolVersion,1);
    reply({protocolVersion:scenario==='version'?2:1});
  } else if (method === 'session/new') {
    assert.deepEqual(params,{cwd:process.cwd(),mcpServers:[]});
    reply({sessionId,configOptions:configOptions('other')});
  } else if (method === 'session/set_config_option') {
    assert.deepEqual(params,{sessionId,configId:'choice',value:model});
    reply({configOptions:configOptions(scenario==='mismatch'?'other':model)});
  } else if (method === 'session/prompt') {
    assert.equal(params.sessionId,sessionId);
    assert.match(params.prompt[0].text,/sample question/);
    assert.match(params.prompt[0].text,/sample instruction/);
    if (scenario==='permission') return send({id:90,method:'session/request_permission',params:{sessionId,options:[{kind:'allow_once',optionId:'yes'},{kind:'reject_once',optionId:'no'}]}});
    if (scenario==='native') return update({sessionUpdate:'tool_call'});
    if (scenario==='tool' || scenario==='unknown') {
      text('<pi-tool-'); text('call>'+JSON.stringify({name:scenario==='tool'?'demo':'bad',arguments:{n:1}})+'</pi-tool-call>');
    } else {
      text('Olá'); if (scenario==='abort') return; text('!');
    }
    reply({stopReason:['cancelled','max_tokens'].includes(scenario)?scenario:'end_turn'});
  }
});
`, {mode:0o700});
  Object.assign(process.env, {PATH:root,HOME:root,TMPDIR:root,PI_CODING_AGENT_DIR:root,SYNTHETIC_SECRET:'mock'});
  const {loadExtensions} = await import(pathToFileURL(path.join(sdk,'dist/core/extensions/loader.js')));
  const loaded = await loadExtensions([path.resolve(import.meta.dirname,'../agy.ts')],root);
  assert.deepEqual(loaded.diagnostics ?? [], []);
  fs.writeFileSync(path.join(root,'case'),'catalog');
  const notices = [];
  await loaded.extensions[0].commands.get('agy-models').handler('',{ui:{notify:(...args)=>notices.push(args)}});
  assert.deepEqual(notices,[['agy/gemini-4-carbon','info']]);
  assert.doesNotMatch(fs.readFileSync(log,'utf8'),/session\/prompt/);
  console.log('ACP catalog: PASS');
  const [{name,config}] = loaded.runtime.pendingProviderRegistrations;
  assert.equal(name,'agy');
  assert.equal(config.oauth,undefined);
  const { ModelRuntime } = await import(pathToFileURL(path.join(sdk,'dist/index.js')));
  const runtime = await ModelRuntime.create({modelsPath:null,refreshOnCreate:false,credentials:{async read(){},async list(){return []}}});
  runtime.registerProvider(name,config);
  const model = runtime.getModel(name,'gemini-4-carbon');
  assert.ok(model);
  for (const [scenario,reason] of Object.entries({stream:'stop',tool:'toolUse',unknown:'error',permission:'error',native:'error',abort:'aborted',cancelled:'aborted',max_tokens:'error',version:'error',mismatch:'error'})) {
    fs.writeFileSync(path.join(root,'case'),scenario);
    fs.writeFileSync(log,'');
    const controller = new AbortController();
    const stream = runtime.streamSimple(model,{systemPrompt:'sample instruction',tools:[{name:'demo',description:'test',parameters:{type:'object'}}],messages:[{role:'user',content:'sample question'}]}, {signal:controller.signal});
    const deltas = [];
    for await (const event of stream) if (event.type==='text_delta') {
      deltas.push(event.delta);
      if (scenario==='abort') controller.abort();
    }
    const result = await stream.result();
    assert.equal(result.stopReason,reason,`${scenario}: ${result.errorMessage}`);
    const frames = fs.readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line));
    const methods = frames.map(f=>f.method);
    assert.deepEqual(methods.slice(0,scenario==='version'?1:3),scenario==='version'?['initialize']:['initialize','session/new','session/set_config_option']);
    if (scenario==='version'||scenario==='mismatch') assert.ok(!methods.includes('session/prompt'));
    else assert.equal(methods[3],'session/prompt');
    if (scenario==='stream') assert.deepEqual(deltas,['Olá','!']);
    if (scenario==='tool') {
      assert.deepEqual(deltas,[]);
      assert.equal(result.content[0].name,'demo');
      assert.deepEqual(result.content[0].arguments,{n:1});
    }
    if (scenario==='permission') assert.deepEqual(frames.find(f=>f.id===90).result.outcome,{outcome:'selected',optionId:'no'});
    if (['permission','native','abort'].includes(scenario)) assert.deepEqual(frames.at(-1),{jsonrpc:'2.0',method:'session/cancel',params:{sessionId:'S'}});
    if (frames[1]) assert.ok(!fs.existsSync(frames[1].params.cwd));
    console.log(`ACP ${scenario}: ${reason} PASS`);
  }
} finally {
  fs.rmSync(root,{recursive:true,force:true});
}
