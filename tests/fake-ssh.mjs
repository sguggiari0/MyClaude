// Stand-in for ssh used by tests. Mirrors ssh's contract: the last argument is
// the command, handed to the "remote" login shell; stdin/stdout pass through.
// The host name picks which kind of machine to imitate:
//   fake-host  POSIX shell (Git Bash)
//   fake-ps    Windows whose sshd default shell is PowerShell
//   fake-cmd   Windows whose sshd default shell is cmd.exe
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const script = args[args.length - 1];
const host = args[args.length - 2];
if (host === 'unreachable-host') {
  console.error('ssh: Could not resolve hostname unreachable-host: No such host is known.');
  process.exit(255);
}
let p;
if (host === 'fake-ps') p = spawn('powershell.exe', ['-NoProfile', '-Command', script], { stdio: 'inherit' });
else if (host === 'fake-cmd') p = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', script], { stdio: 'inherit' });
else p = spawn(process.env.FAKE_SSH_BASH || 'C:/Program Files/Git/bin/bash.exe', ['-c', script], { stdio: 'inherit' });
p.on('error', (e) => {
  console.error('fake-ssh: ' + e.message);
  process.exit(255);
});
p.on('exit', (c) => process.exit(c ?? 1));
