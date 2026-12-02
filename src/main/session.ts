// One live `claude` process, driven over the stream-json control protocol.
//
// Measured against CLI 2.1.328 (see README "Protocol notes"):
//   * --verbose and --permission-prompt-tool stdio are required
//   * nothing starts a turn until we write a user message
//   * system/init arrives once per turn, not once per session
//   * permission prompts, AskUserQuestion and ExitPlanMode all arrive as
//     `can_use_tool` control requests
//   * closing stdin means "finish the current turn and exit"
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ContextUsage, EffortLevel, Environment, EnvInfo, Frame, LiveStatus, PermissionMode, PermissionRequest } from '@shared/types';
import { autoContinueText, slimFrame } from '@shared/model';
import { AutoContinue, type AutoContinuePlan } from './autocontinue';
import { LineReader } from './lines';
import { spawnLocal, spawnSsh, stripClixml } from './transport';
import { launchCommand } from './remote';

export interface SessionOptions {
  env: Environment;
  cwd: string;
  sessionId?: string;
  resume?: string;
  fork?: boolean;
  model?: string | null;
  effort?: EffortLevel | null;
  mode: PermissionMode;
  allowBypass?: boolean;
}

const KEEPALIVE_MS = 20_000;
const FORWARD = new Set(['user', 'assistant', 'stream_event', 'result', 'system']);
const SYSTEM_FORWARD = new Set(['init', 'compact_boundary', 'local_command_output', 'informational', 'model_refusal_fallback', 'model_refusal_no_fallback']);

export class ClaudeSession extends EventEmitter {
  sessionId: string;
  readonly env: Environment;
  readonly cwd: string;
  readonly opts: SessionOptions;
  status: LiveStatus;
  /** Every non-partial frame since this process started, for re-attaching a view. */
  log: Frame[] = [];
  info: Partial<EnvInfo> = {};
  private proc!: ChildProcessWithoutNullStreams;
  private reader = new LineReader();
  private stderr = '';
  private reqN = 0;
  private waiting = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private outbox: Frame[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private keepAlive: NodeJS.Timeout | null = null;
  private lastWrite = Date.now();
  private stdinOpen = true;
  private turns = 0;
  exited = false;
  /** close() has been asked for: the process may still be finishing, but takes no more input. */
  closing = false;
  /** When a message last went in or anything came out. An idle session is closed after a while of neither. */
  lastActivity = Date.now();
  /** Follow up by itself when the gateway drops a request. The owner keeps this in step with the setting. */
  private autoContinue = true;
  private auto = new AutoContinue();
  private autoTimer: NodeJS.Timeout | null = null;
  /** The user pressed Stop during the current turn, so its failure must not be followed up. */
  private stopRequested = false;

  constructor(opts: SessionOptions) {
    super();
    this.opts = opts;
    this.env = opts.env;
    this.cwd = opts.cwd;
    this.sessionId = opts.resume && !opts.fork ? opts.resume : opts.sessionId || randomUUID();
    this.status = { sessionId: this.sessionId, state: 'starting', model: opts.model ?? null, effort: opts.effort ?? null, mode: opts.mode, pending: [], startedAt: Date.now() };
  }

  buildArgs(): string[] {
    const o = this.opts;
    const args = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages', '--forward-subagent-text', '--permission-prompt-tool', 'stdio', '--permission-mode', o.mode];
    // The CLI enforces exactly these three combinations.
    if (o.resume && o.fork) args.push('--resume', o.resume, '--fork-session', '--session-id', this.sessionId);
    else if (o.resume) args.push('--resume', o.resume);
    else args.push('--session-id', this.sessionId);
    if (o.model && o.model !== 'default') args.push('--model', o.model);
    if (o.effort) args.push('--effort', o.effort);
    if (o.allowBypass && o.mode !== 'bypassPermissions') args.push('--allow-dangerously-skip-permissions');
    return args;
  }

  async start(): Promise<void> {
    this.proc = this.env.kind === 'ssh' ? spawnSsh(this.env, launchCommand(this.env, this.cwd, this.buildArgs())) : spawnLocal(this.env, this.cwd, this.buildArgs());
    this.proc.stdout.on('data', (d: Buffer) => this.onData(d));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d: string) => {
      this.stderr = (this.stderr + d).slice(-16_384);
    });
    this.proc.stdin.on('error', () => (this.stdinOpen = false));
    this.proc.on('error', (e) => this.onExit(null, e.message));
    this.proc.on('exit', (code) => this.onExit(code));
    this.keepAlive = setInterval(() => {
      if (Date.now() - this.lastWrite >= KEEPALIVE_MS) this.write({ type: 'keep_alive' });
    }, KEEPALIVE_MS / 2);

    const init = await this.control({ subtype: 'initialize', supportedDialogKinds: [] }, this.env.kind === 'ssh' ? 60_000 : 40_000);
    this.info = { models: init.models || [], commands: init.commands || [], version: init.claude_code_version || '' };
    if (init.current_permission_mode) this.status.mode = init.current_permission_mode;
    for (const p of init.pending_permission_requests || []) this.onControlRequest(p);
    // Opus/Fable return empty thinking blocks unless a summary is asked for.
    this.control({ subtype: 'set_max_thinking_tokens', thinking_display: 'summarized' }).catch(() => {});
    try {
      const s = await this.control({ subtype: 'get_settings' }, 10_000);
      if (s?.applied) {
        this.status.model = s.applied.model ?? this.status.model;
        this.status.effort = s.applied.effort ?? this.status.effort;
        this.info.defaultModel = s.applied.model ?? null;
        this.info.defaultEffort = s.applied.effort ?? null;
      }
    } catch {}
    if (this.status.state === 'starting') this.status.state = 'idle';
    this.pushStatus();
  }

  // ---------------------------------------------------------------- wire

  private write(obj: any): boolean {
    if (!this.stdinOpen || this.exited) return false;
    this.lastWrite = Date.now();
    try {
      this.proc.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      this.stdinOpen = false;
      return false;
    }
  }

  control(request: any, timeoutMs = 30_000): Promise<any> {
    const request_id = `req_${++this.reqN}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(request_id);
        reject(new Error(this.exited ? this.failureText() : `${request.subtype} timed out`));
      }, timeoutMs);
      this.waiting.set(request_id, { resolve, reject, timer });
      if (!this.write({ type: 'control_request', request_id, request })) {
        clearTimeout(timer);
        this.waiting.delete(request_id);
        reject(new Error(this.failureText() || 'session is not running'));
      }
    });
  }

  private onData(d: Buffer) {
    for (const line of this.reader.push(d)) {
      if (line.length < 2 || line[0] !== '{') continue; // login-shell banners etc.
      let f: Frame;
      try {
        f = JSON.parse(line);
      } catch {
        continue;
      }
      try {
        this.onFrame(f);
      } catch (e) {
        console.error('frame handler failed', e);
      }
    }
  }

  private onFrame(f: Frame) {
    switch (f.type) {
      case 'keep_alive':
      case 'command_lifecycle':
        return;
      case 'control_response': {
        const r = f.response || {};
        const w = this.waiting.get(r.request_id);
        if (!w) return; // echoes of our own answers
        this.waiting.delete(r.request_id);
        clearTimeout(w.timer);
        if (r.subtype === 'success') w.resolve(r.response ?? {});
        else w.reject(new Error(r.error || 'control request failed'));
        return;
      }
      case 'control_request':
        this.onControlRequest(f);
        return;
      case 'control_cancel_request':
        this.dropPending(f.request_id);
        return;
    }
    if (f.type === 'system') {
      if (f.subtype === 'init') {
        if (f.session_id && f.session_id !== this.sessionId) {
          const from = this.sessionId;
          this.sessionId = f.session_id;
          this.status.sessionId = f.session_id;
          this.emit('rekey', from, f.session_id);
        }
        if (f.model) this.status.model = f.model;
        if (f.permissionMode) this.status.mode = f.permissionMode;
        if (f.effort) this.status.effort = f.effort;
        this.stopRequested = false; // a new turn has begun
        this.status.state = this.status.pending.length ? 'requires_action' : 'running';
        this.pushStatus();
      } else if (f.subtype === 'status') {
        if (f.permissionMode && f.permissionMode !== this.status.mode) {
          this.status.mode = f.permissionMode;
          this.pushStatus();
        }
        return;
      } else if (f.subtype === 'thinking_tokens') {
        this.status.thinkingTokens = f.estimated_tokens;
        this.pushStatus(true);
        return;
      }
      if (!SYSTEM_FORWARD.has(f.subtype || '')) return;
    }
    if (!FORWARD.has(f.type)) return;
    if (f.type === 'result') {
      this.turns++;
      this.status.costUsd = f.total_cost_usd ?? this.status.costUsd;
      this.status.thinkingTokens = undefined;
      const more = (f.queued_turn_count ?? 0) > 0;
      const plan = this.auto.onResult(f, { enabled: this.autoContinue && this.stdinOpen, stopRequested: this.stopRequested, queued: more });
      if (plan) this.scheduleAutoContinue(plan);
      // Waiting to follow up counts as running: the session is not done, and Stop must stay available.
      this.status.state = this.status.pending.length ? 'requires_action' : more || plan ? 'running' : 'idle';
      this.pushStatus();
      this.emit('turn', f);
    } else if (f.type === 'assistant' || f.type === 'stream_event') {
      if (this.status.thinkingTokens !== undefined && f.type === 'assistant') this.status.thinkingTokens = undefined;
      if (f.type === 'assistant' && !f.parent_tool_use_id) this.auto.onAssistant(f);
    }
    this.forward(f);
  }

  private forward(f: Frame) {
    this.lastActivity = Date.now();
    if (f.type !== 'stream_event') {
      // Kept for as long as the process lives and copied to the window: not the place for whole-file snapshots.
      f = slimFrame(f);
      this.log.push(f);
    }
    this.outbox.push(f);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 25);
  }

  // ---------------------------------------------------------------- automatic follow-up

  /** Turning it off also calls off a follow-up that is waiting to go out. */
  setAutoContinue(on: boolean) {
    this.autoContinue = on;
    if (!on && this.cancelAutoContinue() && !this.exited) {
      this.status.state = this.status.pending.length ? 'requires_action' : 'idle';
      this.pushStatus();
    }
  }

  private scheduleAutoContinue(plan: AutoContinuePlan) {
    this.status.retry = { attempt: plan.attempt, of: plan.of, reason: plan.reason };
    this.autoTimer = setTimeout(() => {
      this.autoTimer = null;
      this.status.retry = undefined;
      const uuid = randomUUID();
      const content = autoContinueText(plan.reason, plan.attempt, plan.of);
      if (!this.writeUser(content, uuid)) {
        if (!this.exited) {
          this.status.state = 'idle';
          this.pushStatus();
        }
        return;
      }
      // Shown at once, like a typed message; the CLI's replay carries the same uuid and is de-duplicated.
      this.forward({ type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null, timestamp: new Date().toISOString() });
    }, plan.delayMs);
  }

  /** True when a follow-up was waiting to be sent. */
  private cancelAutoContinue(): boolean {
    if (!this.autoTimer) return false;
    clearTimeout(this.autoTimer);
    this.autoTimer = null;
    this.status.retry = undefined;
    return true;
  }

  private flush() {
    this.flushTimer = null;
    if (!this.outbox.length) return;
    const frames = this.outbox;
    this.outbox = [];
    this.emit('frames', frames);
  }

  private statusTimer: NodeJS.Timeout | null = null;
  private pushStatus(throttle = false) {
    if (throttle) {
      if (!this.statusTimer)
        this.statusTimer = setTimeout(() => {
          this.statusTimer = null;
          this.emit('status', { ...this.status, pending: [...this.status.pending] });
        }, 250);
      return;
    }
    this.emit('status', { ...this.status, pending: [...this.status.pending] });
  }

  // ---------------------------------------------------------------- permissions

  private onControlRequest(f: Frame) {
    const req = f.request || {};
    const requestId = f.request_id;
    if (!requestId) return;
    if (req.subtype !== 'can_use_tool') {
      // Dialog kinds and elicitations are not declared, so they must not be answered.
      if (req.subtype !== 'request_user_dialog' && req.subtype !== 'elicitation') {
        this.write({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: `unsupported request: ${req.subtype}` } });
      }
      return;
    }
    if (this.status.pending.some((p) => p.requestId === requestId)) return;
    const p: PermissionRequest = {
      requestId,
      toolName: req.tool_name,
      toolUseId: req.tool_use_id,
      input: req.input ?? {},
      title: req.title,
      description: req.description,
      decisionReason: typeof req.decision_reason === 'string' ? req.decision_reason.replace(/\x1b\[[0-9;]*m/g, '') : undefined,
      suggestions: req.suppress_always_allow_rule ? [] : req.permission_suggestions || [],
      blockedPath: req.blocked_path,
    };
    this.status.pending.push(p);
    this.status.state = 'requires_action';
    this.pushStatus();
    this.emit('permission', p);
  }

  private dropPending(requestId: string) {
    const i = this.status.pending.findIndex((p) => p.requestId === requestId);
    if (i < 0) return;
    this.status.pending.splice(i, 1);
    if (this.status.state === 'requires_action' && !this.status.pending.length) this.status.state = 'running';
    this.pushStatus();
  }

  answer(requestId: string, response: any) {
    if (!this.status.pending.some((p) => p.requestId === requestId)) throw new Error('That request is no longer pending.');
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    this.dropPending(requestId);
  }

  // ---------------------------------------------------------------- actions

  sendUser(content: any, uuid: string = randomUUID()): string {
    // The user's own message takes the place of a follow-up that was about to go out.
    this.cancelAutoContinue();
    if (!this.writeUser(content, uuid)) throw new Error(this.failureText() || 'session is not running');
    this.auto.onUserPrompt();
    return uuid;
  }

  private writeUser(content: any, uuid: string): boolean {
    if (!this.write({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid })) return false;
    this.lastActivity = Date.now();
    this.status.state = this.status.pending.length ? 'requires_action' : 'running';
    this.pushStatus();
    return true;
  }

  async interrupt() {
    this.stopRequested = true;
    if (this.cancelAutoContinue()) {
      // No turn is running; Stop only called off the follow-up.
      this.status.state = this.status.pending.length ? 'requires_action' : 'idle';
      this.pushStatus();
      return;
    }
    // Unanswered prompts would otherwise stay parked behind the abort.
    for (const p of [...this.status.pending]) {
      this.write({ type: 'control_response', response: { subtype: 'success', request_id: p.requestId, response: { behavior: 'deny', message: 'Interrupted by the user.', interrupt: true } } });
      this.dropPending(p.requestId);
    }
    await this.control({ subtype: 'interrupt', cancel_queued: true }, 15_000).catch(() => {});
  }

  async setMode(mode: PermissionMode) {
    const r = await this.control({ subtype: 'set_permission_mode', mode });
    this.status.mode = r?.mode ?? mode;
    this.pushStatus();
  }

  async setModel(model: string) {
    const r = await this.control({ subtype: 'set_model', model });
    this.status.model = r?.model ?? model;
    this.pushStatus();
  }

  async setEffort(effort: EffortLevel) {
    await this.control({ subtype: 'apply_flag_settings', settings: { effortLevel: effort } });
    this.status.effort = effort;
    this.pushStatus();
  }

  async rename(title: string) {
    await this.control({ subtype: 'rename_session', title, source: 'host' });
  }

  async contextUsage(): Promise<ContextUsage | null> {
    try {
      const r = await this.control({ subtype: 'get_context_usage', detail: 'summary' }, 20_000);
      return { totalTokens: r.totalTokens, maxTokens: r.maxTokens, percentage: r.percentage, model: r.model, categories: (r.categories || []).map((c: any) => ({ name: c.name, tokens: c.tokens, kind: c.kind })), memoryFiles: r.memoryFiles, mcpTools: r.mcpTools };
    } catch {
      return null;
    }
  }

  get busy() {
    return this.status.state === 'running' || this.status.state === 'requires_action';
  }

  failureText(): string {
    const lines = stripClixml(this.stderr)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !/^Claude Code ignored the certificate/.test(l) && !/^Warning: Permanently added/.test(l));
    // A PowerShell error ends in "+ CategoryInfo / + FullyQualifiedErrorId" trailers; the message is the part before them.
    const useful = lines.filter((l) => !/^\+ /.test(l) && !/^At line:\d+/.test(l) && !/^~+$/.test(l));
    return (useful.length ? useful : lines).slice(-3).join('\n');
  }

  private onExit(code: number | null, spawnError?: string) {
    if (this.exited) return;
    this.exited = true;
    this.stdinOpen = false;
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.cancelAutoContinue();
    this.flush();
    const text = spawnError || this.failureText();
    for (const [, w] of this.waiting) {
      clearTimeout(w.timer);
      w.reject(new Error(text || `claude exited (code ${code})`));
    }
    this.waiting.clear();
    const failed = !!spawnError || (code !== 0 && code !== null) || (this.turns === 0 && this.status.state === 'starting');
    this.status.state = 'exited';
    this.status.pending = [];
    this.status.error = failed ? text || `claude exited with code ${code}` : undefined;
    this.pushStatus();
    this.emit('exit', code);
  }

  /** Graceful: closing stdin lets the CLI finish and exit; then make sure. Resolves once the process is gone. */
  async close(force = false): Promise<void> {
    if (this.exited) return;
    this.closing = true;
    this.cancelAutoContinue();
    this.stdinOpen = false;
    try {
      this.proc.stdin.end();
    } catch {}
    if (!force && (await this.exitedWithin(3000))) return;
    try {
      this.proc.kill();
    } catch {}
    // Whoever asked may be about to move the transcript, or start this session again.
    await this.exitedWithin(2000);
  }

  private exitedWithin(ms: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const gone = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.off('exit', gone);
        resolve(false);
      }, ms);
      this.once('exit', gone);
    });
  }
}
