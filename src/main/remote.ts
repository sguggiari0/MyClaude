// Everything the app asks of a remote machine, composed for the shell that
// machine's sshd hands us. A Linux box gives a POSIX shell; a Windows box gives
// PowerShell or cmd.exe, which share almost no syntax with it or each other.
//
// Windows work is written once as PowerShell and delivered with
// -EncodedCommand: base64 has no metacharacters, so nothing can be mangled by
// the outer shell's quoting rules. Only the commands that must run inline (the
// claude launch on a PowerShell host, the shell probes) are plain text, and
// those deliberately contain no double quotes.
import path from 'node:path';
import type { Environment, RemoteShell } from '@shared/types';
import { q, sshExec, type ExecResult } from './transport';

/** PowerShell single-quoted literal. */
export const qps = (s: string) => `'${String(s).replace(/'/g, "''")}'`;

const HEAD = 6000;
const TAIL = 1200;

// ------------------------------------------------------------------ shell detection

export async function detectShell(env: Environment): Promise<RemoteShell> {
  // Only PowerShell expands this to a bare integer. It goes first because a
  // Windows box with Git on PATH also answers `uname`.
  const ps = await sshExec(env, '$PSVersionTable.PSVersion.Major', { timeoutMs: 40_000 });
  if (/^\s*\d+\s*$/.test(ps.stdout)) return 'powershell';
  if (ps.code === null || ps.code === 255) {
    const line = ps.stderr.trim().split('\n').filter(Boolean).pop() || 'could not connect';
    throw new Error(/Could not resolve hostname/i.test(line) ? `${line} Is the VPN / Coder tunnel connected?` : line);
  }
  // cmd before POSIX: a Windows box with Git on PATH answers `uname` too, while
  // only cmd expands %ComSpec%.
  const cmd = await sshExec(env, 'echo %ComSpec%', { timeoutMs: 40_000 });
  if (/cmd\.exe/i.test(cmd.stdout)) return 'cmd';
  const posix = await sshExec(env, 'uname -s', { timeoutMs: 40_000 });
  if (posix.code === 0 && posix.stdout.trim()) return 'posix';
  throw new Error(`Could not tell which shell ${env.host} uses.`);
}

export const shellLabel = (s: RemoteShell | undefined) => (s === 'powershell' ? 'Windows, PowerShell' : s === 'cmd' ? 'Windows, cmd' : 'POSIX shell');

// ------------------------------------------------------------------ PowerShell plumbing

/** Common head of every encoded script: UTF-8 writer on the raw stdout handle. */
const PS_HEAD = String.raw`
$ProgressPreference = 'SilentlyContinue'
$u = New-Object System.Text.UTF8Encoding $false
$so = [Console]::OpenStandardOutput()
$w = New-Object System.IO.StreamWriter($so, $u)
$t = [char]9; $n = [char]10; $s = [char]31
$proj = Join-Path $HOME '.claude\projects'
`;
const PS_TAIL = '\n$w.Flush()\n';

// -OutputFormat Text keeps errors readable instead of CLIXML when stderr is a pipe.
const PS_EXE = 'powershell -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand';

const PS_UTF8 = 'try{[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding $false}catch{}';

function encoded(shell: RemoteShell, body: string): string {
  const b64 = Buffer.from(PS_HEAD + body + PS_TAIL, 'utf16le').toString('base64');
  const run = `${PS_EXE} ${b64}`;
  // Under a PowerShell login shell the outer process may decode and re-emit the
  // inner one's output, so make sure both ends agree on UTF-8.
  return shell === 'powershell' ? `${PS_UTF8}; ${run}` : run;
}

// ------------------------------------------------------------------ launch

export function posixLaunch(cwd: string, args: string[], claudeCommand?: string): string {
  const a = args.map(q).join(' ');
  const cd = `cd ${q(cwd)} || { echo "myclaude: cannot cd to ${cwd.replace(/["$`\\]/g, '')}" >&2; exit 97; }`;
  if (claudeCommand) return `${cd}; exec ${claudeCommand} ${a}`;
  // Non-interactive ssh shells often lack the PATH a login shell has.
  return [
    cd,
    `if command -v claude >/dev/null 2>&1; then exec claude ${a}; fi`,
    `for p in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" /usr/local/bin/claude "$HOME/bin/claude" "$HOME/.npm-global/bin/claude"; do if [ -x "$p" ]; then exec "$p" ${a}; fi; done`,
    `exec "\${SHELL:-/bin/bash}" -lc ${q(`exec claude ${a}`)}`,
  ].join('; ');
}

/** One line, no double quotes: it may be passed through `powershell -c "<this>"`. */
export function powershellLaunch(cwd: string, args: string[], claudeCommand?: string): string {
  const a = args.map(qps).join(' ');
  const find = claudeCommand
    ? `$c=${qps(claudeCommand)}`
    : [
        '$c=$null',
        '$g=Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1',
        'if($g){$c=$g.Source}',
        `if(-not $c){foreach($p in @((Join-Path $HOME '.local\\bin\\claude.exe'),(Join-Path $HOME '.claude\\local\\claude.exe'))){if(Test-Path -LiteralPath $p){$c=$p;break}}}`,
        `if(-not $c){[Console]::Error.WriteLine('myclaude: claude was not found on this machine');exit 127}`,
      ].join('; ');
  return [
    `$ProgressPreference='SilentlyContinue'`,
    PS_UTF8,
    '$OutputEncoding=New-Object System.Text.UTF8Encoding $false',
    `try{Set-Location -LiteralPath ${qps(cwd)} -ErrorAction Stop}catch{[Console]::Error.WriteLine(${qps('myclaude: cannot open folder ' + cwd)});exit 97}`,
    find,
    `& $c ${a}`,
    'exit $LASTEXITCODE',
  ].join('; ');
}

export function launchCommand(env: Environment, cwd: string, args: string[]): string {
  const shell = env.shell ?? 'posix';
  if (shell === 'posix') return posixLaunch(cwd, args, env.claudeCommand);
  const ps = powershellLaunch(cwd, args, env.claudeCommand);
  if (shell === 'powershell') return ps;
  return `${PS_EXE} ${Buffer.from(ps, 'utf16le').toString('base64')}`;
}

// ------------------------------------------------------------------ history

/**
 * Lists transcripts as `F<TAB>project/file<TAB>mtime-seconds<TAB>size`.
 *
 * A project's folder is named after its path with the separators turned into dashes, so on a
 * POSIX machine every one of them begins with a dash (`/home/me/x` is `-home-me-x`). Handed to
 * a command as it stands, such a path is read as options; `./` in front keeps it a path.
 */
export const POSIX_LIST = [
  'cd "$HOME/.claude/projects" 2>/dev/null || exit 0',
  'for f in */*.jsonl; do [ -f "./$f" ] || continue; s=$(stat -c "%Y\t%s" "./$f" 2>/dev/null || stat -f "%m\t%z" "./$f" 2>/dev/null) || continue; printf "F\\t%s\\t%s\\n" "$f" "$s"; done',
].join('; ');

const PS_LIST = String.raw`
if (Test-Path -LiteralPath $proj) {
  foreach ($d in [IO.Directory]::GetDirectories($proj)) {
    foreach ($f in [IO.Directory]::GetFiles($d, '*.jsonl')) {
      $i = New-Object IO.FileInfo($f)
      $w.Write('F' + $t + [IO.Path]::GetFileName($d) + '/' + $i.Name + $t + [DateTimeOffset]::new($i.LastWriteTimeUtc).ToUnixTimeSeconds() + $t + $i.Length + $n)
    }
  }
}
`;

/** Emits index slices for the transcript paths given on stdin (see history.ts). */
export const POSIX_SLICES = [
  'cd "$HOME/.claude/projects" 2>/dev/null || exit 0',
  'while IFS= read -r f; do [ -f "./$f" ] || continue',
  'printf "F\\t%s\\n" "$f"',
  `awk -v H=${HEAD} -v T=${TAIL} '${String.raw`
/^\{"type":"/ { if (match($0, /^\{"type":"(ai-title|custom-title|last-prompt|pr-link|summary)"/)) m[substr($0, 1, RLENGTH)] = substr($0, 1, 3000); next }
/^\{"parentUuid"/ { if (n < 8 && index(substr($0, 1, T), "\"type\":\"user\"")) { n++; print "U\t" substr($0, 1, H) "\037" substr($0, length($0) - T + 1) } l = $0 }
END { for (k in m) print "M\t" m[k]; if (l != "") print "L\t" substr(l, 1, T) "\037" substr(l, length(l) - T + 1) }`}' "./$f"`,
  'done',
].join('\n');

const PS_SLICES = String.raw`
$headLen = ${HEAD}; $tailLen = ${TAIL}; $ord = [StringComparison]::Ordinal
$rx = New-Object Text.RegularExpressions.Regex('^\{"type":"(ai-title|custom-title|last-prompt|pr-link|summary)"')
$names = (New-Object IO.StreamReader([Console]::OpenStandardInput(), $u)).ReadToEnd()
foreach ($f in ($names -split $n)) {
  $f = $f.Trim()
  if (-not $f) { continue }
  $p = Join-Path $proj $f
  if (-not [IO.File]::Exists($p)) { continue }
  $w.Write('F' + $t + $f + $n)
  $m = @{}; $c = 0; $l = $null
  $fs = New-Object IO.FileStream($p, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
  $sr = New-Object IO.StreamReader($fs, $u)
  while ($null -ne ($line = $sr.ReadLine())) {
    if ($line.StartsWith('{"type":"', $ord)) {
      $x = $rx.Match($line)
      if ($x.Success) { if ($line.Length -gt 3000) { $m[$x.Value] = $line.Substring(0, 3000) } else { $m[$x.Value] = $line } }
    } elseif ($line.StartsWith('{"parentUuid"', $ord)) {
      if ($c -lt 8 -and $line.Substring(0, [Math]::Min($tailLen, $line.Length)).Contains('"type":"user"')) {
        $c++
        $w.Write('U' + $t + $line.Substring(0, [Math]::Min($headLen, $line.Length)) + $s + $line.Substring([Math]::Max(0, $line.Length - $tailLen)) + $n)
      }
      $l = $line
    }
  }
  $sr.Close()
  foreach ($v in $m.Values) { $w.Write('M' + $t + $v + $n) }
  if ($l) { $w.Write('L' + $t + $l.Substring(0, [Math]::Min($tailLen, $l.Length)) + $s + $l.Substring([Math]::Max(0, $l.Length - $tailLen)) + $n) }
}
`
  .replace('${HEAD}', String(HEAD))
  .replace('${TAIL}', String(TAIL));

const psTranscript = (file: string) => String.raw`
$p = Join-Path $proj ${qps(file)}
$ord = [StringComparison]::Ordinal
$fs = New-Object IO.FileStream($p, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
$sr = New-Object IO.StreamReader($fs, $u)
while ($null -ne ($line = $sr.ReadLine())) {
  if (-not $line.StartsWith('{"parentUuid"', $ord)) { continue }
  if ($line.Substring(0, [Math]::Min(160, $line.Length)).Contains('"attachment":{')) { continue }
  $w.Write($line); $w.Write($n)
}
$sr.Close()
`;

// ------------------------------------------------------------------ operations

const sh = (env: Environment): RemoteShell => env.shell ?? 'posix';
const win = (env: Environment) => sh(env) !== 'posix';

export const remote = {
  list(env: Environment): Promise<ExecResult> {
    return sshExec(env, win(env) ? encoded(sh(env), PS_LIST) : POSIX_LIST, { timeoutMs: 60_000 });
  },

  slices(env: Environment, files: string[]): Promise<ExecResult> {
    return sshExec(env, win(env) ? encoded(sh(env), PS_SLICES) : POSIX_SLICES, { timeoutMs: 180_000, stdin: files.join('\n') + '\n' });
  },

  transcript(env: Environment, file: string): Promise<ExecResult> {
    const posix = `f="$HOME/.claude/projects/"${q(file)}; grep -a '^{"parentUuid"' "$f" | grep -a -v '^{"parentUuid":[^,]*,"isSidechain":[a-z]*,"attachment":'`;
    return sshExec(env, win(env) ? encoded(sh(env), psTranscript(file)) : posix, { timeoutMs: 240_000 });
  },

  /** First line: the resolved folder, or `E`. Then one sub-folder name per line. */
  dir(env: Environment, p: string | null): Promise<ExecResult> {
    if (!win(env)) return sshExec(env, `cd -- ${p ? q(p) : '"$HOME"'} 2>/dev/null || { echo "E"; exit 0; }; pwd; ls -1Ap 2>/dev/null | grep '/$' | sed 's|/$||' | head -n 500`, { timeoutMs: 30_000 });
    const body = String.raw`
$p = ${p ? qps(p) : '$HOME'}
try { $d = (Resolve-Path -LiteralPath $p -ErrorAction Stop).ProviderPath } catch { $w.Write('E' + $n); $w.Flush(); exit 0 }
$w.Write($d + $n)
try { foreach ($x in [IO.Directory]::GetDirectories($d)) { $w.Write([IO.Path]::GetFileName($x) + $n) } } catch {}
`;
    return sshExec(env, encoded(sh(env), body), { timeoutMs: 30_000 });
  },

  files(env: Environment, cwd: string): Promise<ExecResult> {
    if (!win(env)) return sshExec(env, `cd ${q(cwd)} && { git ls-files 2>/dev/null | grep . || find . -type f -not -path '*/.git/*' -not -path '*/node_modules/*' 2>/dev/null | sed 's|^\\./||'; } | head -n 15000`, { timeoutMs: 40_000 });
    const body = String.raw`
try { Set-Location -LiteralPath ${qps(cwd)} -ErrorAction Stop } catch { $w.Flush(); exit 0 }
$g = $null
try { $g = & git ls-files 2>$null } catch {}
if ($g) { $g | Select-Object -First 15000 | ForEach-Object { $w.Write($_ + $n) } }
else { Get-ChildItem -Recurse -File -Name -ErrorAction SilentlyContinue | Select-Object -First 15000 | ForEach-Object { $w.Write(($_ -replace '\\', '/') + $n) } }
`;
    return sshExec(env, encoded(sh(env), body), { timeoutMs: 40_000 });
  },

  readText(env: Environment, p: string, limit: number): Promise<ExecResult> {
    if (!win(env)) return sshExec(env, `head -c ${limit} -- ${q(p)}`, { timeoutMs: 60_000 });
    const body = String.raw`
$fs = New-Object IO.FileStream(${qps(p)}, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
$b = New-Object byte[] ${limit}
$k = $fs.Read($b, 0, $b.Length)
$fs.Close()
$so.Write($b, 0, $k)
`;
    return sshExec(env, encoded(sh(env), body), { timeoutMs: 60_000 });
  },

  readBase64(env: Environment, p: string): Promise<ExecResult> {
    if (!win(env)) return sshExec(env, `base64 < ${q(p)} | tr -d '\\n'`, { timeoutMs: 60_000 });
    return sshExec(env, encoded(sh(env), `$w.Write([Convert]::ToBase64String([IO.File]::ReadAllBytes(${qps(p)})))`), { timeoutMs: 60_000 });
  },

  /** Stores stdin as a file under ~/.myclaude/uploads and prints its path. */
  upload(env: Environment, id: string, name: string, data: Buffer): Promise<ExecResult> {
    if (!win(env)) {
      const dir = `.myclaude/uploads/${id}`;
      return sshExec(env, `mkdir -p "$HOME/${dir}" && cat > "$HOME/${dir}/"${q(name)} && printf %s "$HOME/${dir}/"${q(name)}`, { stdin: data, timeoutMs: 180_000 });
    }
    const body = String.raw`
$d = Join-Path $HOME ${qps('.myclaude\\uploads\\' + id)}
[IO.Directory]::CreateDirectory($d) | Out-Null
$p = Join-Path $d ${qps(name)}
$f = [IO.File]::Create($p)
[Console]::OpenStandardInput().CopyTo($f)
$f.Close()
$w.Write($p)
`;
    return sshExec(env, encoded(sh(env), body), { stdin: data, timeoutMs: 180_000 });
  },

  /** Appends stdin to a transcript (used for renames). */
  append(env: Environment, file: string, text: string): Promise<ExecResult> {
    if (!win(env)) return sshExec(env, `cat >> "$HOME/.claude/projects/"${q(file)}`, { stdin: text });
    const body = String.raw`
$f = New-Object IO.FileStream((Join-Path $proj ${qps(file)}), [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
[Console]::OpenStandardInput().CopyTo($f)
$f.Close()
`;
    return sshExec(env, encoded(sh(env), body), { stdin: text });
  },
};

/** Parent of a remote folder, in that machine's own path syntax. */
export function remoteParent(p: string): string | null {
  if (/^[A-Za-z]:[\\/]?$/.test(p) || p === '/') return null;
  if (/^[A-Za-z]:\\|^\\\\/.test(p)) return path.win32.dirname(p);
  return p.replace(/\/[^/]+\/?$/, '') || '/';
}
