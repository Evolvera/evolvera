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
assert.deepEqual(args, ['acp','--process-per-session','--sandbox']);
assert.equal(process.env.SYNTHETIC_SECRET, undefined);
const send = obj => console.log(JSON.stringify({jsonrpc:'2.0', ...obj}));
const sessionId = 'S';
const update = update => send({method:'session/update', params:{sessionId,update}});
const text = text => update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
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
    reply({sessionId});
  } else if (method === 'session/prompt') {
    assert.equal(params.sessionId,sessionId);
    assert.deepEqual(params.prompt,[{type:'text',text:'sample question'}]);
    if (['allow','deny'].includes(scenario)) return send({id:90,method:'session/request_permission',params:{sessionId,toolCall:{title:'Example action',rawInput:{path:'example.txt'}},options:[{kind:'allow_always',optionId:'always'},{kind:'allow_once',optionId:'yes'},{kind:'reject_once',optionId:'no'}]}});
    update({sessionUpdate:'tool_call',title:'Read example.txt'});
    text('Olá'); if (scenario==='abort') return; text('!');
    if (scenario==='diff') update({sessionUpdate:'tool_call_update',content:[{type:'diff',path:'example.txt',oldText:'before',newText:'after'}]});
    reply({stopReason:scenario==='max_tokens'?'max_tokens':'end_turn'});
  } else if (id===90) {
    text('Permission handled');
    send({id:3,result:{stopReason:'end_turn'}});
  }
});
`, {mode:0o700});
  Object.assign(process.env, {PATH:root,HOME:root,TMPDIR:root,PI_CODING_AGENT_DIR:root,SYNTHETIC_SECRET:'mock'});
  const {loadExtensions} = await import(pathToFileURL(path.join(sdk,'dist/core/extensions/loader.js')));
  const loaded = await loadExtensions([path.resolve(import.meta.dirname,'../agy.ts')],root);
  assert.deepEqual(loaded.diagnostics ?? [], []);
  assert.equal(loaded.errors.length,0);
  assert.deepEqual(loaded.runtime.pendingProviderRegistrations,[]);
  const published = [];
  loaded.runtime.sendMessage = (...args) => published.push(args);
  const handler = loaded.extensions[0].commands.get('antigravity').handler;
  for (const scenario of ['stream','diff','allow','deny','abort','version','max_tokens']) {
    fs.writeFileSync(path.join(root,'case'),scenario);
    fs.writeFileSync(log,'');
    const widgets = [], notices = [], dialogs = [];
    let input, unsubscribed = false;
    await handler('sample question', {cwd:root,hasUI:true,isIdle:()=>true,ui:{
      async confirm(title, details) { dialogs.push([title,details]); return dialogs.length===1 || scenario==='allow'; },
      onTerminalInput(fn) { input=fn; return ()=>{unsubscribed=true}; },
      setWidget(_, lines) { widgets.push(lines); if (scenario==='abort' && lines?.includes('Olá')) assert.equal(input('\x1b').consume,true); },
      notify(...args) { notices.push(args); },
    }});
    assert.ok(unsubscribed);
    const frames = fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(frames.filter(f=>f.method).slice(0,3).map(f=>f.method), scenario==='version'?['initialize']:['initialize','session/new','session/prompt']);
    assert.match(dialogs[0][1],/Workspace:/);
    if (scenario==='stream') {
      assert.ok(widgets.some(lines=>lines?.includes('Olá')));
      assert.ok(widgets.some(lines=>lines?.includes('Olá!')));
      assert.deepEqual(published.at(-1), [{customType:'antigravity-result',content:'Olá!',display:true},{triggerTurn:false}]);
    }
    if (scenario==='diff') assert.match(published.at(-1)[0].content,/Arquivo: example.txt\nAntes:\nbefore\nDepois:\nafter/);
    if (['allow','deny'].includes(scenario)) {
      assert.match(dialogs[1][1],/example.txt/);
      assert.deepEqual(frames.find(f=>f.id===90).result.outcome,{outcome:'selected',optionId:scenario==='allow'?'yes':'no'});
    }
    if (scenario==='abort') assert.equal(frames.at(-1).method,'session/cancel');
    assert.equal(notices.length, ['abort','version','max_tokens'].includes(scenario)?1:0);
    console.log(`ACP ${scenario}: PASS`);
  }
} finally {
  fs.rmSync(root,{recursive:true,force:true});
}
