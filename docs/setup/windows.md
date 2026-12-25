# TokenGauge setup on Windows (PowerShell)

This guide is for **local Windows VS Code**: Claude Code, Node.js, the writer
script, the snapshot file, and the TokenGauge extension host all run in the
same local Windows environment. PowerShell is the shell used throughout.

**Evidence note for this guide.** This setup was smoke-tested with local Windows VS Code,
local Claude Code, and the canonical Node writer through PowerShell and Git Bash.
The writer and inspection commands below were also exercised at CLI level in
Windows PowerShell 5.1 with Windows Node on NTFS (file mode, directory mode,
paths with spaces, drive-letter paths with both backslashes and forward slashes,
replacement of existing snapshots, and malformed-input rejection). If the cockpit
does not pick up a snapshot you verified on disk, use the troubleshooting section
and Cockpit Diagnostics.

## Prerequisites

- Claude Code running as a CLI in this same Windows environment (if `claude`
  does not start in PowerShell, fix Claude Code first).
- Node.js installed on Windows (`node --version` must work in PowerShell).
  TokenGauge does not install Node or Claude Code.
- VS Code with TokenGauge installed, running as a local window (not a
  Remote/WSL window — for WSL, use the [Remote WSL guide](wsl.md)).

## 1. Create the writer

> **Fastest route:** run **TokenGauge: Set Up Claude statusLine** from the VS Code
> Command Palette (`Ctrl+Shift+P`, or `Cmd+Shift+P` on macOS) instead. It writes
> the same writer file, checks its syntax with VS Code's built-in Node runtime,
> and stores the snapshot path for this machine
> (`tokenGauge.claude.statuslineSnapshotPathPerMachine`, in your User settings),
> leaving you only the `statusLine` line to add to your own Claude settings. A
> Workspace or Folder value can still take precedence, so check Settings or
> Diagnostics if the card stays empty. Run it from a VS Code window attached to
> Windows (a local window, not Remote), so the file lands on that side. The steps
> below are the manual equivalent.

The writer body is the same on every platform, so it is published once, in the
`## WSL, Linux, macOS, or Git Bash` block of
[The Claude statusLine writer](../claude-statusline-writer.md). That single block
is the tested source of the writer body; this guide does not carry a second copy
of it.

To create the writer by hand on Windows, copy only the writer body from that
block, from the first `import` line
through the `// TOKENGAUGE_STATUSLINE_WRITER_END` line. Then follow the
`## PowerShell` section of the same page, which saves what you copied to
`$HOME\.tokengauge\claude\claude-statusline-writer.mjs`, validates it with
`node --check $writer`, and prints the absolute path with
`(Resolve-Path $writer).Path`.

## 2. Wire Claude Code's statusLine command

Merge a `statusLine` object into your Windows `~/.claude/settings.json`
(that is, `C:\Users\YOUR_USER\.claude\settings.json`), using the absolute
writer path printed by `Resolve-Path`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"C:/Users/YOUR_USER/.tokengauge/claude/claude-statusline-writer.mjs\" --file \"C:/Users/YOUR_USER/.tokengauge/claude/statusline-snapshot.json\""
  }
}
```

Windows path notes, all exercised at CLI level during setup validation:

- Quote both paths, as the setup command does. Claude Code may run the command
  through Git Bash on Windows, and there unquoted backslash paths are mangled.
  Quoted forward-slash paths work there and in PowerShell, and need no JSON
  escaping, so the examples use them.
- A target path containing spaces works when the whole command path is quoted.
  Prefer space-free locations such as `C:/Users/YOUR_USER/.tokengauge/...` so
  the `statusLine.command` string stays simple.
- The writer replaces an existing snapshot atomically (same-directory
  temporary file plus rename) and leaves no temporary files behind. File
  permissions are applied best-effort: the strict `0o600`/`0o700` modes are a
  POSIX feature, and Windows ACLs are not modified by the writer — this is
  designed behavior, not a POSIX permission guarantee.

## 3. Point TokenGauge at the snapshot

Set `tokenGauge.claude.statuslineSnapshotPathPerMachine` in your User settings
(or `tokenGauge.claude.statuslineSnapshotPath`, whose User value WSL windows also
apply) to the snapshot **output** path, for example
`C:/Users/YOUR_USER/.tokengauge/claude/statusline-snapshot.json` — the JSON
the writer produces, not the writer script itself.

## Directory mode (multiple Claude sessions)

For several concurrent Claude Code sessions, use one snapshot per session:
pass `--dir` instead of `--file` and point TokenGauge at the directory:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"C:/Users/YOUR_USER/.tokengauge/claude/claude-statusline-writer.mjs\" --dir \"C:/Users/YOUR_USER/.tokengauge/claude/statusline-snapshots\""
  }
}
```

Then set `tokenGauge.claude.statuslineSnapshotPathPerMachine` to
`C:/Users/YOUR_USER/.tokengauge/claude/statusline-snapshots`.

TokenGauge reads only that exact directory, non-recursively. It treats files
rewritten within about 90 seconds as active and never deletes snapshot files. The writer derives each filename from hashed
identifiers, so no raw session or workspace value appears in the filename.
Directory mode is poll-only — updates appear on the next poll (at most about
15 seconds), while single-file mode also watches the exact configured file.

### When a snapshot scan is incomplete

TokenGauge checks up to 4,096 directory entries, including unrelated names.
It checks file metadata for up to 1,026 matching names, eight at a time.
Only regular files with the writer's hash-based names qualify. The directory
itself may be a link. TokenGauge skips linked entries and compares the opened
file's identity with the earlier check. These checks cannot guarantee that a
file stays unchanged while another program writes to it.

Files modified within the last 90 seconds count as active, including files
dated up to 5 seconds ahead. Check the system clock if files appear further
ahead. TokenGauge reads up to 32 active snapshots, newest first, breaking ties
by filename. A torn or unreadable active file still counts toward session
presence. With multiple active writers, session details stay hidden and
the oldest contributing sample limits freshness.

Run **TokenGauge: Run Source Doctor** for the reason. A limit stops the new
reading. TokenGauge never merges an arbitrary subset or deletes snapshot files.
A previous reading may remain visible as last known.

| Source Doctor finding | What to do |
|---|---|
| Too many directory entries | Choose a dedicated snapshot directory and point both the writer and TokenGauge to it. |
| Too many matching snapshots | Move inactive snapshots elsewhere. |
| Too many active writers | Close unused sessions and wait 90 seconds. |
| Metadata scan incomplete | Check permissions. If listing and metadata checks take 500 ms or more, try a smaller directory on the local filesystem. |
| Directory unreadable or active snapshots unusable | Check the path and read permissions in this window. Run Claude Code again with the documented writer. |
| Snapshot exceeds 64 KiB | Check the writer output and regenerate the snapshot. The limit applies in both modes. |

## 4. Verify

Check what Claude Code will run. In PowerShell, single-quoted `node -e`
programs containing double quotes do **not** survive PowerShell 5.1 argument
quoting, so use this form (outer double quotes, single quotes inside the
JavaScript), which was executed and verified during setup validation:

```powershell
node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).statusLine?.command ?? ''" "$HOME\.claude\settings.json"
```

It prints the configured `statusLine.command` only — a structural inspection
that never dumps the rest of your settings. After the next Claude Code
response, confirm the snapshot file (or a hash-named file in the snapshot
directory) exists and has a recent modification time.

## Troubleshooting

- The writer's failure output is content-free by design: on malformed or
  leaky input it exits nonzero with `TokenGauge statusline writer error: ...`
  and never echoes the payload. Do not "debug" by printing the raw statusLine
  payload — it can contain workspace details; inspect the **snapshot** file
  instead, which carries only allowlisted fields and hashed identifiers.
- If the snapshot exists but the Claude card shows no gauge, run
  **TokenGauge: Cockpit Diagnostics**. `statusline_snapshot_missing_rate_limits`
  means Claude Code did not include 5h/weekly `rate_limits` fields in that
  sample (common outside Pro/Max CLI sessions) — not a path problem.
- If nothing is written at all, re-run the README verification steps
  (`node --check` on the writer, then the inspection command above) and make
  sure Claude Code runs in this same Windows environment.

## Shell and platform notes

- The shell that runs `statusLine.command` decides the quoting rules, which is
  why both paths are quoted above.
- This guide is PowerShell-first. Git Bash on Windows can also run the same
  canonical Node writer and was smoke-tested with local Windows Claude Code.
  It still uses the Windows filesystem and does not add POSIX file permissions
  or Unix filesystem semantics to Windows.
- macOS is not covered by this guide and has not been verified for this guide.
