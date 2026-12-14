import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolve } from 'node:path';

export const MODEL_EFFORT_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/;

export interface Question {
  id: string;
  method: 'select' | 'input' | 'confirm' | 'editor';
  title: string;
  options?: string[];
  message?: string;
}
export interface Row {
  id: string;
  name: string;
  task: string;
  state: 'starting' | 'running' | 'waiting' | 'finishing' | 'done' | 'failed' | 'interrupted';
  model?: string;
  detail?: string;
  startedAt: number;
  question?: Question;
  workflow?: boolean;
  readOnly?: boolean;
}
export interface Line { kind: 'user' | 'assistant' | 'tool' | 'error'; text: string }
export interface Outcome { summary: string; error?: string; interrupted?: boolean }

function body(message: any): string {
  const parts = message?.content;
  return typeof parts === 'string' ? parts : Array.isArray(parts)
    ? parts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('') : '';
}

// Never stringify protocol objects: thinking, tool arguments and provider metadata are private.
export function visible(message: any): Line[] {
  const lines: Line[] = [];
  const text = body(message);
  if (message?.role === 'assistant') {
    if (text) lines.push({ kind: 'assistant', text });
    if (Array.isArray(message.content)) for (const p of message.content) {
      if (p?.type === 'toolCall') lines.push({ kind: 'tool', text: String(p.name) });
    }
    if (message.stopReason === 'error') lines.push({ kind: 'error', text: message.errorMessage || 'Provider error' });
  } else if (message?.role === 'user' && text) lines.push({ kind: 'user', text });
  else if (message?.role === 'toolResult') lines.push({ kind: message.isError ? 'error' : 'tool', text: text.slice(0, 4096) });
  else if (message?.role === 'custom' && message.display && text) lines.push({ kind: 'user', text });
  return lines;
}

type Pending = { type: string; resolve(data: any): void; reject(err: Error): void; timer?: NodeJS.Timeout };

/** One owned process per launch. Only close resolves completion, never a command acknowledgement. */
export class RpcWorker {
  private child: ChildProcessWithoutNullStreams;
  private hooks: { change(): void; ask(text: string): void };
  private row: Row;
  private pending = new Map<string, Pending>();
  private serial = 0;
  private output = '';
  private writes = Promise.resolve();
  private inputs = 0;
  private accepted = 0;
  private settled = false;
  private awaiting = false;
  private children = false;
  private last?: { text: string; reason: string; error?: string };
  private dialogs = new Map<string, { question: Question; timer?: NodeJS.Timeout }>();
  private closing?: Outcome;
  private timer?: NodeJS.Timeout;
  private resolve!: (value: Outcome) => void;
  readonly completion = new Promise<Outcome>(resolve => { this.resolve = resolve; });
  private lines: Line[] = [];
  private streaming = '';

  constructor(row: Row, args: string[], cwd: string, env: NodeJS.ProcessEnv, hooks: RpcWorker['hooks']) {
    this.row = row;
    this.hooks = hooks;
    const child = this.child = spawn('pi', ['--mode', 'rpc', ...args], { cwd, env, stdio: 'pipe', detached: process.platform !== 'win32' });
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      try {
        const records = (this.output + chunk).split('\n');
        this.output = records.pop()!;
        for (const record of records) if (record.trim()) this.event(JSON.parse(record));
      } catch { this.fail('Invalid Pi RPC event'); }
    });
    child.on('error', e => this.fail(e.message));
    child.stdin.on('error', e => this.fail(e.message));
    child.stdout.on('error', e => this.fail(e.message));
    child.stdout.on('end', () => { if (!this.closing) this.fail('Pi RPC ended before settlement'); });
    // Descendants may keep the pipes open after Pi exits. Start the same
    // bounded cleanup as EOF, but still wait for close before delivery.
    const exitFailure = (code: number | null, signal: NodeJS.Signals | null) =>
      'Pi RPC exited without a clean settlement (' + (signal ?? code) + ')';
    child.once('exit', (code, signal) => {
      if (!this.closing) this.fail(exitFailure(code, signal));
    });
    child.once('close', (code, signal) => {
      clearTimeout(this.timer);
      this.rejectPending();
      const failure = exitFailure(code, signal);
      this.resolve(this.closing && (this.closing.error || code === 0) ? this.closing : { summary: failure, error: failure });
    });
  }

  history(): Line[] {
    const lines = this.lines.map(line => ({ ...line }));
    if (this.streaming) lines.push({ kind: 'assistant', text: this.streaming });
    return lines;
  }

  private write(record: object) {
    // Wait for the write callback before handing the next record to the stream.
    const write = this.writes.then(() => new Promise<void>((ok, reject) => {
      this.child.stdin.write(JSON.stringify(record) + '\n', error => error ? reject(error) : ok());
    }));
    this.writes = write.catch(error => this.fail(error.message));
    return write;
  }

  // Pi can request input during startup or prompt preflight, before it
  // acknowledges the command. Only the dialog's own timeout applies then.
  private deadline(type: string) {
    if (this.dialogs.size) return;
    return setTimeout(() => this.fail('Pi RPC timed out: ' + type), 90000);
  }

  private command(type: string, fields = {}) {
    const id = String(++this.serial);
    return new Promise<any>((resolve, reject) => {
      this.pending.set(id, { type, resolve, reject, timer: this.deadline(type) });
      void this.write({ type, id, ...fields });
    });
  }

  async start(file: string, sessionId: string, text: string) {
    const state = await this.command('get_state');
    if (state.sessionId !== sessionId || !state.sessionFile || resolve(state.sessionFile) !== resolve(file)) {
      throw new Error('Pi RPC session identity mismatch');
    }
    if (this.closing) throw new Error('Launch cancelled');
    if (state.model?.id) {
      const actual = [state.model.provider, state.model.id].filter(Boolean).join('/');
      const expected = this.row.model?.replace(MODEL_EFFORT_SUFFIX, '');
      if (expected?.includes('/') && expected !== actual && expected !== state.model.id) {
        throw new Error('Pi resolved ' + expected + ' to a different model: ' + actual);
      }
      this.row.model = actual;
    }
    await this.send(text);
  }

  async send(text: string, streamingBehavior: 'steer' | 'followUp' = 'steer') {
    if (this.closing) throw new Error('Launch is finishing; retry after completion');
    if (!text.trim()) throw new Error('A nonempty message is required');
    // Atomic enqueue-or-start: a separate isStreaming check followed by steer can
    // queue an orphan message if the current run settles between commands.
    this.inputs++;
    this.accepted++;
    try {
      const message = text.trimStart().startsWith('/') ? 'Instruction:\n' + text : text;
      const data = await this.command('prompt', { message, streamingBehavior });
      if (!['queued', 'started'].includes(data?.disposition)) throw new Error('Pi handled the prompt without starting work');
      this.refresh();
    } catch (error) {
      this.accepted--;
      throw error;
    } finally {
      this.inputs--;
      this.check();
    }
  }

  private event(e: any) {
    if (this.closing) return;
    if (e.type === 'response') {
      const pending = this.pending.get(e.id);
      if (!pending || pending.type !== e.command) return this.fail('Unexpected Pi RPC response');
      clearTimeout(pending.timer);
      this.pending.delete(e.id);
      if (e.success) pending.resolve(e.data);
      else pending.reject(new Error(e.error || 'Pi rejected ' + e.command));
      return;
    }
    switch (e.type) {
      case 'extension_ui_request': return this.ui(e);
      case 'agent_start': this.settled = false; this.last = undefined; this.refresh(); break;
      case 'message_update': {
        const delta = e.assistantMessageEvent;
        if (delta?.type !== 'text_delta') return;
        this.streaming += delta.delta;
        this.hooks.change();
        break;
      }
      case 'message_end': {
        const m = e.message;
        this.lines.push(...visible(m));
        if (this.lines.length > 500) this.lines.splice(0, this.lines.length - 500);
        if (m.role === 'user') {
          this.accepted = Math.max(0, this.accepted - 1);
          this.settled = false;
          this.last = undefined;
        }
        if (m.role === 'assistant') {
          this.streaming = '';
          this.last = { text: body(m), reason: m.stopReason, error: m.errorMessage };
        }
        this.hooks.change();
        break;
      }
      case 'tool_execution_start': this.refresh(e.toolName); break;
      case 'tool_execution_end': this.refresh(); break;
      case 'agent_settled':
        if (e.aborted) return this.fail('Worker aborted');
        this.settled = true;
        this.check();
        break;
    }
  }

  private ui(e: any) {
    if (e.method === 'setStatus' && e.statusKey === 'subagent:ask') {
      this.awaiting = Boolean(e.statusText);
      this.refresh();
      if (this.awaiting) this.hooks.ask(e.statusText);
      return;
    }
    if (e.method === 'setStatus' && e.statusKey === 'subagent:children') {
      this.children = e.statusText === 'waiting';
      this.refresh();
      return;
    }
    if (['notify','setStatus','setWidget','setTitle','set_editor_text'].includes(e.method)) return;
    if (!['select','input','confirm','editor'].includes(e.method) || typeof e.id !== 'string') return this.fail('Unsupported Pi UI request');
    const question = { id: e.id, title: e.title, method: e.method, options: e.options, message: e.message ?? e.placeholder ?? e.prefill };
    const timer = e.timeout > 0 ? setTimeout(() => {
      if (this.dialogs.delete(e.id)) this.refresh();
    }, e.timeout) : undefined;
    this.dialogs.set(e.id, { question, timer });
    this.refresh();
  }

  async respond(id: string, value: string | boolean | null) {
    const dialog = this.dialogs.get(id);
    if (!dialog || this.closing) throw new Error('Expired worker question');
    const q = dialog.question;
    if (value !== null && (q.method === 'confirm' ? typeof value !== 'boolean' :
      typeof value !== 'string' || (q.method === 'select' && !q.options?.includes(value)))) throw new Error('Invalid worker answer');
    clearTimeout(dialog.timer);
    this.dialogs.delete(id);
    const answer = value === null ? { cancelled: true } : q.method === 'confirm' ? { confirmed: value } : { value };
    const sent = this.write({ type: 'extension_ui_response', id, ...answer });
    this.refresh();
    await sent;
  }

  private refresh(detail?: string) {
    if (this.closing) return;
    if (Boolean(this.row.question) !== Boolean(this.dialogs.size)) {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.timer = this.deadline(p.type);
      }
    }
    this.row.question = this.dialogs.values().next().value?.question;
    const wait = this.row.question ? 'Waiting for user' : this.awaiting ? 'Waiting for parent' : this.children && this.settled ? 'Waiting for children' : undefined;
    this.row.state = wait ? 'waiting' : 'running';
    this.row.detail = wait || detail;
    this.hooks.change();
  }

  private check() {
    if (this.closing || !this.settled || this.inputs) return;
    if (this.last?.reason === 'error' || this.last?.reason === 'aborted') return this.fail(this.last.error || this.last.reason);
    if (this.awaiting || this.children) return this.refresh();
    if (this.accepted > 0) {
      // A concurrent accepted prompt may already be starting another run. If
      // Pi instead dropped queued input, never report the preceding answer.
      this.settled = false;
      void this.command('get_state').then(state => {
        if (this.accepted && !this.inputs && !state.isStreaming && !state.isCompacting) this.fail('Accepted input did not run');
      }).catch(error => this.fail(error.message));
      return;
    }
    if (!this.last || this.last.reason !== 'stop') return this.fail('No successful final assistant message (' + (this.last?.reason ?? 'missing') + ')');
    this.close({ summary: this.last.text });
  }

  private rejectPending() {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(this.closing?.error ?? 'Worker closed')); }
    this.pending.clear();
  }

  interrupt() { this.close({ summary: 'Subagent interrupted; session preserved for deliberate resume.', error: 'interrupted', interrupted: true }); }
  fail(error: string) { this.close({ summary: error, error }); }

  private close(outcome: Outcome) {
    if (this.closing) return;
    this.closing = outcome;
    this.row.state = 'finishing';
    this.row.detail = outcome.error;
    this.row.question = undefined;
    this.rejectPending();
    for (const [id, dialog] of this.dialogs) {
      clearTimeout(dialog.timer);
      void this.write({ type: 'extension_ui_response', id, cancelled: true });
    }
    this.dialogs.clear();
    if (outcome.error && this.child.stdin.writable) void this.write({ type: 'abort', id: 'abort' });
    void this.writes.then(() => this.child.stdin.end());
    this.timer = setTimeout(() => {
      const { pid, exitCode, signalCode } = this.child;
      if (pid && exitCode === null && signalCode === null) {
        try {
          if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL');
          else this.child.kill('SIGKILL');
        } catch { /* already gone */ }
      }
      this.child.stdout.destroy();
      this.child.stderr.destroy();
    }, 5000);
    this.hooks.change();
  }
}
