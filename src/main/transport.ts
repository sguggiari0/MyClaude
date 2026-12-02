// Where and how a `claude` process is launched: on this machine, or at the far
// end of an ssh pipe. The stream-json protocol is identical either way.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Environment } from '@shared/types';

/** POSIX single-quote. */
export const q = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`;

let sshOverride: string | null = null;
export function setSshPath(p: string | null) {
  sshOverride = p;
}

export function sshBin(): string {
  if (process.env.MYCLAUDE_SSH) return process.env.MYCLAUDE_SSH;
  if (sshOverride) return sshOverride;
  const win = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
  if (process.platform === 'win32' && fs.existsSync(win)) return win;
  return 'ssh';
}

/** Find the local claude executable. */
export function localClaude(env?: Environment): string {
  if (env?.claudeCommand) return env.claudeCommand;
  if (process.env.MYCLAUDE_CLAUDE) return process.env.MYCLAUDE_CLAUDE;
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const candidates = [path.join(os.homedir(), '.local', 'bin', exe), path.join(os.homedir(), '.claude', 'local', exe)];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) if (dir) candidates.push(path.join(dir, exe));
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {}
  }
  return 'claude';
}

/** Our own runtime, and any parent Claude session, must never leak into the child. */
export function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(CLAUDECODE|CLAUDE_EFFORT|CLAUDE_PID|NODE_OPTIONS|ELECTRON_RUN_AS_NODE|ELECTRON_NO_ATTACH_CONSOLE)$/.test(k)) delete env[k];
    if (/^CLAUDE_CODE_(CHILD_|MESSAGING_|SESSION_|ENTRYPOINT|EXECPATH)/.test(k)) delete env[k];
  }
  env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS = '1';
  return env;
}

function sshArgs(host: string): string[] {
  // Test hook: lets a stand-in ssh (an interpreter plus a script) take the place of the real one.
  const pre: string[] = process.env.MYCLAUDE_SSH_ARGS ? JSON.parse(process.env.MYCLAUDE_SSH_ARGS) : [];
  return [...pre, ...realSshArgs(host)];
}

function realSshArgs(host: string): string[] {
  // -T: a tty would line-edit and echo the protocol stream.
  // BatchMode: a password prompt nobody can see would hang the app.
  return ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3', host];
}

/** Start a command on an ssh host with its stdio piped to us. */
export function spawnSsh(env: Environment, command: string): ChildProcessWithoutNullStreams {
  return spawn(sshBin(), [...sshArgs(env.host!), command], { env: childEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

export function spawnLocal(env: Environment, cwd: string, args: string[]): ChildProcessWithoutNullStreams {
  return spawn(localClaude(env), args, { cwd, env: childEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run a short command on an ssh host and collect its output. Never throws. */
export function sshExec(env: Environment, script: string, opts: { timeoutMs?: number; stdin?: Buffer | string; maxBytes?: number } = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const proc = spawn(sshBin(), [...sshArgs(env.host!), script], { env: childEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let done = false;
    const finish = (r: ExecResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {}
      finish({ code: null, stdout: Buffer.concat(out).toString('utf8'), stderr: stderr || `timed out after ${opts.timeoutMs ?? 30000} ms` });
    }, opts.timeoutMs ?? 30000);
    proc.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (!opts.maxBytes || size <= opts.maxBytes) out.push(d);
    });
    proc.stderr.on('data', (d) => (stderr += d));
    proc.on('error', (e) => finish({ code: null, stdout: '', stderr: e.message }));
    proc.on('close', (code) => finish({ code, stdout: Buffer.concat(out).toString('utf8'), stderr }));
    proc.stdin.on('error', () => {});
    if (opts.stdin != null) proc.stdin.end(opts.stdin);
    else proc.stdin.end();
  });
}

/** PowerShell serialises progress and errors as CLIXML when stderr is a pipe; none of it is for people. */
export function stripClixml(s: string): string {
  return s
    .split(/\r?\n/)
    .filter((l) => !/^#< CLIXML/.test(l) && !/^<Objs /.test(l))
    .join('\n');
}

export function sshError(r: ExecResult): string {
  const line = stripClixml(r.stderr).trim().split('\n').filter(Boolean).pop() || '';
  if (/Could not resolve hostname/i.test(line)) return `${line} Is the VPN / Coder tunnel connected?`;
  return line || `ssh exited with code ${r.code}`;
}
