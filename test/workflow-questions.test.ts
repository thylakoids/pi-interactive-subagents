import { it } from 'node:test';
import assert from 'node:assert/strict';
import childExtension from '../pi-extension/subagents/subagent-done.ts';

it('question waits across delegated notifications and releases only on input or matched failure', async t => {
  const before = process.env.PI_SUBAGENT_SESSION;
  process.env.PI_SUBAGENT_SESSION = '/not-used';
  t.after(() => { if (before === undefined) delete process.env.PI_SUBAGENT_SESSION; else process.env.PI_SUBAGENT_SESSION = before; });
  const hooks = new Map(); let tool: any;
  const sent: unknown[] = [];
  const ctx = {ui:{setStatus: (key: string, text: string) => sent.push([key,text])}};
  childExtension({on(k,f) {hooks.set(k,f);}, registerTool(t) {tool=t;}} as any);
  const call = (toolName: string, toolCallId = 'ask') => hooks.get('tool_call')({toolName,toolCallId},ctx);
  call('ask_question');
  assert.equal(call('subagent')?.block,true);
  await tool.execute('ask',{question:'Which scope?'}, undefined,undefined,ctx);
  hooks.get('agent_start')?.({},ctx);
  assert.equal(call('bash')?.block,true);
  assert.deepEqual(sent,[['subagent:ask','Which scope?']]);
  const reply = hooks.get('input')({text:'Scope A'},ctx);
  assert.match(reply?.text ?? '', /^Scope A/);
  assert.match(reply.text,/subagent.*bash.*NOT executed/s);
  assert.equal(call('read'),undefined);
  assert.deepEqual(sent.at(-1),['subagent:ask',undefined]);
  call('ask_question','next');
  const fail = (toolCallId:string) => hooks.get('tool_result')({toolName:'ask_question',toolCallId,isError:true},ctx);
  fail('ask'); assert.equal(call('write')?.block,true);
  fail('next'); assert.equal(call('read'),undefined);
});
