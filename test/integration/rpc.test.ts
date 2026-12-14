/** Real Pi RPC, isolated credentials and a loopback-only mock provider. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once, EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import extension from '../../pi-extension/subagents/index.ts';

test('RPC worker streams, steers, settles, resumes and stops without a terminal', { timeout: 45000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-worker-'));
  const prev = process.env;
  process.env = { PATH: prev.PATH, HOME: dir, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: dir, NO_PROXY: '127.0.0.1', TMUX: 'invalid' };
  const events = new EventEmitter();
  const requests: any[] = [];
  let release!: () => void;
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const payload = JSON.parse(data);
    requests.push(payload);
    if (JSON.stringify(payload.messages.at(-1)).includes('FAILED_REQUEST')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({error:{message:'Test failure', type:'invalid_request_error'}})); return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta: any, finish_reason: string | null = null) => res.write('data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1770000000, model: 'test', choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    const current = JSON.stringify(payload.messages.at(-1));
    if (current.includes('ASK_ME') || current.includes('SCHEMA')) {
      const ask = current.includes('ASK_ME');
      const name = ask ? 'ask_question' : 'structured_output';
      const args = ask ? {question: 'Which scope?'} : {answer: 'recorded'};
      const tool = payload.tools.some(t => t.function.name === name) ? name : 'codemode';
      const input = tool === name ? args : { code: 'return await tools.' + name + '(' + JSON.stringify(args) + ')' };
      chunk({role:'assistant', tool_calls:[{index:0,id:'call1',type:'function',function:{name:tool,arguments:JSON.stringify(input)}}]});
      chunk({}, 'tool_calls'); res.end('data: [DONE]\n\n'); return;
    }
    chunk({ role: 'assistant', content: 'stream_' });
    if (JSON.stringify(payload.messages.at(-1)).includes('BLOCK')) await new Promise<void>(resolve => { release = resolve; });
    chunk({ content: 'OK' }); chunk({}, 'stop'); res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    for (const f of events.listeners('session_shutdown')) await f({ reason: 'quit' }, ctx);
    release?.(); server.closeAllConnections(); server.close(); process.env = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, 'models.json'), JSON.stringify({providers:{localtest:{api:'openai-completions',apiKey:'dummy',
    baseUrl:'http://127.0.0.1:' + (server.address() as any).port + '/v1', models:[{id:'test', reasoning:true, contextWindow:100000, maxTokens:3000}]}}}));
  mkdirSync(join(dir, 'extensions'));
  writeFileSync(join(dir, 'extensions', 'approval.ts'), [
    'export default pi => pi.on("input", async (e,ctx) => {',
    ' if (!e.text.includes("APPROVAL")) return;',
    ' if (process.env.TMUX || process.env.TMUX_PANE) throw new Error("Inherited terminal");',
    ' const allowed = await ctx.ui.confirm("Approval?", "Allow this test?");',
    ' return {action:"transform", text: allowed ? "APPROVED" : "DENIED"};',
    '});',
  ].join('\n'));
  const tools = new Map(); const commands = new Map(); const results: any[] = [];
  const ctx = { cwd: dir, model: { provider: 'localtest', id: 'test' }, sessionManager: {
    getSessionFile: () => join(dir,'parent.jsonl'), getSessionId: () => 'parent', getSessionDir: () => dir,
  }, ui: { notify: (msg:string) => assert.fail(msg) } };
  let feed: any;
  events.on('workspace:ready', f => feed = f);
  extension({ events: { on: (k, f) => { events.on(k, f); return () => events.off(k,f); }, emit: events.emit.bind(events) },
    on: events.on.bind(events), getThinkingLevel: () => 'medium', registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(k,v) { commands.set(k,v); }, registerShortcut(){}, registerMessageRenderer(){},
    sendMessage(m) { results.push(m); events.emit('change'); },
  } as any);
  events.emit('session_start', {}, ctx);
  feed.subscribe(() => events.emit('change'));
  const row = () => feed.snapshot().rows.at(-1);
  const until = async (predicate: () => boolean | Promise<boolean>) => {
    const signal = AbortSignal.timeout(12000);
    while (!await predicate()) {
      if (row()?.state === 'failed') assert.fail(JSON.stringify(row()));
      await once(events, 'change', {signal});
    }
  };
  const pending: number[] = [];
  const unsubscribe = feed.subscribe(() => pending.push(feed.snapshot().pending));
  await commands.get('subagent').handler('worker BLOCK', ctx);
  unsubscribe();
  assert.equal(pending[0], 1, 'one launch must not count both the reservation and its result');
  const first = row().id;
  await until(async () => (await feed.history(first)).some(l => l.text === 'stream_'));
  await feed.send(first, 'Steer this');
  await tools.get('subagent_message').execute('m', {name:'worker', message:'Then finish', deliverAs:'followUp'}, undefined, undefined, ctx);
  release();
  await until(() => results.length === 1);
  assert.equal(row().state, 'done');
  assert.equal(requests.length, 3);
  assert.match(results[0].content, /stream_OK/);
  await feed.send(first, 'BLOCK');
  const second = row().id;
  assert.notEqual(second, first);
  await assert.rejects(feed.interrupt(first), /Stale/);
  await until(async () => (await feed.history(second)).at(-1)?.text === 'stream_');
  await feed.interrupt(second);
  await until(() => results.length === 2);
  assert.equal(row().state, 'interrupted');
  assert.equal(results.at(-1).details.state, 'interrupted');
  assert.match(results.at(-1).content, /resume: true/);
  assert.equal((await feed.history(second)).at(-1).text, 'interrupted');
  release();
  await assert.rejects(feed.send(second, 'late'), /resume/);
  await feed.send(second, 'new task', true);
  await until(() => results.length === 3);
  assert.equal(row().state, 'done');
  assert.equal(feed.snapshot().pending, 0);
  assert.ok((await feed.history(row().id)).some(l => l.text === 'Steer this'));
  await commands.get('subagent').handler('worker ASK_ME', ctx);
  await until(() => results.length === 4);
  assert.equal(results.at(-1).customType, 'subagent_question');
  assert.equal(row().state, 'waiting');
  await feed.send(row().id, 'Scope one');
  await until(() => results.length === 5);
  assert.equal(row().state, 'done');
  const workflow = tools.get('workflow');
  const script = `
    export const meta = { name: "rpc", description: "Test RPC" };
    return await pipeline(["first", "second"],
      item => agent("DRAFT " + item, { readOnly: true }),
      (draft, item) => agent("SCHEMA " + item + ": " + draft, {
        readOnly: true,
        schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
      }),
    );
  `;
  const started = await workflow.execute('workflow', {action:'start',script}, undefined, undefined, ctx);
  assert.ok(started.details.runId, JSON.stringify(started));
  assert.ok(feed.snapshot().pending);
  await until(() => results.length === 6);
  assert.equal(results.at(-1).customType,'workflow_result');
  assert.match(results.at(-1).content, /recorded/);
  for (const item of ['first', 'second']) {
    const step = requests.find(p => JSON.stringify(p.messages.at(-1)).includes('SCHEMA ' + item + ': stream_OK'));
    assert.ok(step, 'missing stage input ' + item);
    assert.ok(!step.tools.some(t => ['bash', 'edit', 'write', 'subagent', 'workflow'].includes(t.function.name)));
  }
  assert.equal(feed.snapshot().rows.filter(r => r.workflow && r.state === 'done' && r.readOnly).length, 4);
  assert.equal(row().readOnly, true);
  assert.equal(feed.snapshot().pending,0);
  await assert.rejects(feed.send(row().id,'late'),/read-only/);
  await commands.get('subagent').handler('worker APPROVAL', ctx);
  await until(() => row().question);
  const question = row().question;
  assert.equal(question.method,'confirm');
  await assert.rejects(feed.respond(row().id,'stale',true), /Expired/);
  await feed.respond(row().id,question.id,true);
  await assert.rejects(feed.respond(row().id,question.id,true), /Expired/);
  await until(() => results.length === 7);
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)),/APPROVED/);
  await feed.send(row().id,'FAILED_REQUEST');
  await until(() => results.length === 8 || row().state === 'failed');
  assert.equal(row().state, 'failed');
  assert.equal(results.at(-1).details.state, 'failed');
  assert.equal(feed.snapshot().pending, 0);
  assert.doesNotMatch(results.at(-1).content, /stream_OK/);
  assert.equal(results.length,8);
});
