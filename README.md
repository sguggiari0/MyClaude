# MyClaude

A standalone Windows desktop app for Claude Code on machines where Claude is only
available through the CLI. It drives the real `claude` binary — on this computer or
on a remote host over ssh — and gives it a desktop interface: session history,
streaming formatted replies, tool activity, permission prompts, questions, plan
approval, attachments, and a details panel.

It never talks to a model API itself. Authentication, gateway routing, managed
policy, hooks and sandboxing are whatever `claude` already does when you run it in a
terminal.

![A session waiting for permission to run a command](docs/permission.png)

This is a personal project. It is not made, endorsed or supported by Anthropic, and
it needs Claude Code installed and signed in on the machine it drives.

## Get it

**Download.** Take `MyClaude-win32-x64.zip` from the
[latest release](https://github.com/sguggiari0/MyClaude/releases/latest), unzip it
anywhere and run `MyClaude.exe`. The build is not code-signed, so Windows SmartScreen
may ask before it runs the first time.

**Or build it.** With Node 22 or later:

```
npm install
npm run package
release\MyClaude-win32-x64\MyClaude.exe
```

Right-click the running app's taskbar icon → **Pin to taskbar** to keep it handy.
The folder is self-contained and can be moved anywhere.

## What it does

**Starting a session.** On the home screen pick the environment, the folder, the
permission mode, and the model and effort, then type. `+` attaches files; images can
also be pasted or dropped. `/` lists slash commands and skills, `@` completes file
paths in the session's folder.

**History.** The sidebar lists every Claude Code session on each environment —
including ones started in a terminal or VS Code — grouped by date, folder, branch or
environment. Click one to read it; type to resume it. Sessions started elsewhere show
up when the window comes back to the front. Search (Ctrl+K) matches titles, first
prompts, folders, branches and (for local sessions) message text; ↑/↓ and Enter pick a
result. An environment that cannot be reached is flagged at the top of the list.
Sessions can be renamed (written to the
transcript, so `claude --resume` shows the same name), forked, archived, or deleted
to the Recycle Bin.

**Conversation view.** Markdown with highlighted code, copy buttons, tables and
links; collapsible thinking; one row per tool call that expands to the command and
output, a line-numbered diff, the file read, or a subagent's activity; images inline.

Only what you typed is drawn as your message. Other things that reach Claude in
the user role get a labelled row instead: a subagent's report (*Subagent report ·
name*, opening to the report), a finished background task, a channel or scheduled
run, and the app's own follow-ups (below).

**When Claude needs you.** Permission requests show exactly what will run or change,
with *Allow once*, the CLI's own "always allow" suggestion, or *Deny* with a note.
`AskUserQuestion` becomes a choice card. Plan mode ends in a plan you approve, send
back, or approve with auto-accepted edits. The sidebar marks sessions waiting on you.
While the window is in the background, a session that needs you or has finished
flashes the taskbar button and shows a notification; clicking it opens the session
(Customize has the switch).

**While it runs.** Model, effort and permission mode can be changed mid-session.
Stop interrupts the turn and keeps the session. Messages sent while Claude is busy
are queued.

**Dropped requests.** When a turn ends with `API Error: 499 Client Closed Request`
(the gateway gave up on a long request; the CLI does not retry it), the app sends a
follow-up by itself after 3 s, then 20 s, then 60 s, and gives up after three in a
row without a reply (thinking alone does not count as one), or after ten follow-ups
to the same prompt however much got through in between. The follow-up tells Claude
it was sent automatically and shows as a notice. Stop, a message of your own, or
turning the switch off in Customize calls it off.

**Details panel.** *Progress* shows the to-do list, *Outputs* the files created or
edited (click to preview), *Context* the context-window breakdown reported by the
CLI, cost, tools used and files read.

Shortcuts: Ctrl+N new, Ctrl+K search, Ctrl+, settings, Alt+←/→ back/forward,
Enter send, Shift+Enter newline, Esc stop.

## Environments

*Local* runs the `claude.exe` found in `%USERPROFILE%\.local\bin` or on `PATH`.

A remote environment is added under **Customize → Add SSH environment**: give it a
name and the host exactly as you type it after `ssh` (for example
`my-workspace.coder`). **Test** connects and starts Claude there. Requirements:

- `ssh <host>` works without a password prompt (the app uses `BatchMode`, because a
  prompt nobody can see would hang it);
- any login shell works: POSIX (bash, zsh, sh), PowerShell or cmd.exe. The app
  detects which one the host gives it on first contact and shows it on **Test**;
- Claude Code is installed there. It is looked for on `PATH`, in the usual install
  locations, then through a login shell; "Claude command" overrides that.

Remote history is read with small scripts in the host's own shell (`stat`/`awk`/`grep`
on POSIX, PowerShell on Windows), so nothing needs installing on the host. Opened transcripts are cached under the app's data folder.
Files attached to a remote session are uploaded to `~/.myclaude/uploads` on the host.

## Verification status

| Area | How it was checked |
|---|---|
| Local sessions, permissions, questions, plan approval, interrupt, attachments, slash/@ menus, model/effort/mode switching, rename, resume after restart, fork | `tests/live.mjs`, `tests/live2.mjs`: 34 checks through the real UI against the real CLI |
| History index and transcript loading | Real transcripts on this machine, up to 23 MB |
| Remote index, transcript fetch, folder browser, file reads and uploads, live remote session | `tests/remote.mjs` and `tests/remote-shells.test.ts` through a stand-in `ssh` that hands the app's exact remote commands to Git Bash, Windows PowerShell or cmd.exe; all three agree with local parsing on every session |
| Subagent reports, task notifications, automatic follow-up after a 499 (two attempts, Stop, the setting), and the same rows reloaded | `tests/automated.mjs`: 23 checks through the real UI against a stand-in CLI (`tests/fake-claude.mjs`) that replays message texts taken from real transcripts. **Not yet seen against the real CLI's live stream**; the frame fields relied on are the ones the Agent SDK documents (`origin`, `isSynthetic`) |
| Permission prompt round trip, background notifications, two sends waking one process, Bypass guard, reload, search, odd-shaped tool input, remote images, window position, refresh on focus | `tests/ui.mjs`: 36 checks through the real UI against the stand-in CLI and transcripts written for the test |
| Stream decoding across chunk boundaries, frame slimming, search, file listing, remote-transcript cache, notification wording | `tests/main.test.ts`, `tests/unit.test.ts` |
| POSIX remotes whose project folders begin with a dash (all of them, on Linux/macOS) | `tests/remote-shells.test.ts`, with the stand-in given a home folder of its own |
| Packaged `MyClaude.exe` | Smoke test against the packaged binary |
| **A real ssh host** | **Not tested from the build session** (the devspace hostname does not resolve there). The first real attempt showed the devspace's login shell is PowerShell, which is what the Windows support was then built and simulated for. Use Customize → Test first. |

The stand-in uses GNU tools; a host with only BusyBox or BSD userland is untested.

## Known limits

- Subagent activity shows live; in reopened history only the Agent call's prompt and
  result are shown.
- Remote sessions can be archived (hidden) but not deleted from the app.
- "Bypass" permission mode is off until enabled in Customize, and then only for
  sessions started afterwards.
- A session idle for 30 minutes has its process closed; the next message resumes it.
- Sessions started by this app are titled by their first prompt (the CLI only
  generates AI titles in interactive mode).
- Before a past session has a process, the model picker shows what the next message
  will start it with (the CLI's default unless you pick one), not the model its
  earlier replies came from; that one is in the details panel.
- An image on the web that a reply refers to is shown as a link, not loaded: fetching
  it would tell its server whatever is in the address.
- "Open terminal here" has not been tried on a real desktop from the build session.

## Development

Node is not installed system-wide; a portable copy lives in `.tools\node`.

```
set PATH=%CD%\.tools\node;%PATH%
npm run dev          hot-reloading development build
npm run build        production build into out\
npm run package      build + release\MyClaude-win32-x64
npm test             unit tests (offline)
npm run test:e2e     UI tests against real history + stand-in ssh (no model calls)
node tests/ui.mjs    } the two of those that never start the real claude
node tests/automated.mjs
npm run test:live    full live tests (a few cents on Haiku)
```

The live tests create sessions in a `probe-cwd` folder; they appear in the sidebar
and can be deleted from there.

```
src/shared/model.ts     frames -> renderable items (shared by history and live)
src/main/session.ts     one claude process and the control protocol
src/main/autocontinue.ts  when to follow up after a dropped request
src/main/lines.ts       a child's output, a line at a time
src/main/files.ts       files offered after @
src/main/attention.ts   what a notification says
src/main/transport.ts   local spawn / ssh spawn
src/main/remote.ts      every remote operation, per remote shell (POSIX / PowerShell / cmd)
src/main/history.ts     session index and transcript loading, local and remote
src/main/index.ts       window, session management, IPC
src/renderer/           React UI
```

## Protocol notes

Measured against Claude Code 2.1.328 on this machine.

- Launch: `--print --input-format stream-json --output-format stream-json --verbose
  --include-partial-messages --replay-user-messages --forward-subagent-text
  --permission-prompt-tool stdio`. New session: `--session-id`; resume: `--resume`;
  fork: `--resume X --fork-session --session-id Y`.
- Permission prompts, `AskUserQuestion` and `ExitPlanMode` all arrive as
  `can_use_tool` control requests. Questions are answered with
  `updatedInput.answers`; a plan is approved with a `setMode` permission update.
- `initialize` returns the model catalogue and slash commands; `get_settings` the
  applied model and effort.
- Opus and Fable return empty thinking blocks unless
  `set_max_thinking_tokens {thinking_display: "summarized"}` is sent.
- Effort changes mid-session go through `apply_flag_settings {effortLevel}`.
- Bypass mode can only be switched to if the process was launched with
  `--allow-dangerously-skip-permissions`.
- The CLI echoes the host's own control responses back; unknown ids are ignored.
- Managed hooks add roughly 4 s to every tool call and to the end of each turn, so a
  reply is shown as finished when its text stops, not when `result` arrives.
- Frame uuids equal transcript record uuids, which is what makes de-duplication
  between an echoed message and its replay exact.
- A rename appends `custom-title` and `agent-name` records to the transcript.
- A user-role frame is not always the user. The stream marks the others with
  `origin` (`peer`, `task-notification`, `channel`, …) and `isSynthetic`; the
  transcript marks them with `origin` and `isMeta`, which the stream does not have.
- A subagent's report arrives as a `peer` message whose `senderTaskId` is the
  `agentId` in its Agent call's `tool_use_result`.
- A failed API request is a synthetic assistant message (`error` set, model
  `<synthetic>`, text `API Error: <status> …`) followed by `result`.
