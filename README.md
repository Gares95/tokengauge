# TokenGauge

> **A privacy-first, native-first cockpit for AI coding tool status inside VS Code.**
> TokenGauge shows provider-reported usage, limits, reset windows, availability,
> and cost when local tools expose those signals. Every metric is tracked with
> source and accuracy metadata, surfaced in plain language, and missing or stale
> data is shown plainly.

**Status: publicly available through the Visual Studio Marketplace and GitHub
Releases.** TokenGauge is early-stage, actively maintained, and Apache-2.0
licensed.

![TokenGauge — a native multi-agent gauge cockpit for AI coding tool status in VS Code](docs/images/tokengauge-hero.png)

TokenGauge is a VS Code extension for developers who use AI coding tools such as
Claude Code and Codex. It reads native provider status from local tool surfaces,
tracks each metric's source and accuracy, and reports unavailable, unknown,
stale, degraded, or disabled states without scraping logs, prompts, completions,
or transcripts.

### Why TokenGauge

- **Honest by construction.** Every number is tracked with an accuracy label.
  Current v1 emits `proxy_reported` (native-reported) or `unknown`; see
  [ACCURACY.md](ACCURACY.md) for the full declared taxonomy. Cards surface the
  label as plain-language provenance by default, and Cockpit Diagnostics exposes
  the raw labels. Missing cost reads `cost unknown`, never a believable `$0.00`.
- **Native-first.** The cockpit reads current limit state from native agent
  surfaces. It does **not** need your conversation logs to work, and reads none
  by default.
- **Privacy-first.** Local-only. No developer-controlled telemetry, no default
  outbound network calls, no prompts/completions/source/secrets ever read or
  stored.
- **No credentials, no network.** TokenGauge never reads your Claude or Codex
  credentials and makes no outbound network calls of its own. Every number comes
  from a surface your tools already expose locally, which is why the Claude card
  needs a short one-time setup. See
  [Why this needs setup](#why-this-needs-setup).
- **Multi-agent.** Claude Code and Codex native cockpit cards today; an adapter
  contract lets more sources be added without core changes.
- **Clear limits.** Track per-agent 5h and weekly windows, reset timing, and
  context where exposed, with each gauge's risk state shown via text + color
  (not color alone).

![The TokenGauge cockpit showing live Claude Code and Codex gauge cards with 5-hour and weekly windows](docs/images/cockpit-overview.png)

## Contents

**What it is**

- [Features](#features)
- [What TokenGauge does not do](#what-tokengauge-does-not-do)

**Is it right for you**

- [Will this work for my setup?](#will-this-work-for-my-setup)
- [Requirements and supported setups](#requirements-and-supported-setups)

**Getting started**

- [Installation](#installation)
- [Quick start](#quick-start)
- [Claude Code setup](#claude-code-setup)
- [The Claude statusLine writer](docs/claude-statusline-writer.md)

**Using it**

- [Configuration](#configuration)
- [Commands](#commands)
- [Status bar, badges, and timing](#status-bar-badges-and-timing)

**What the numbers mean**

- [Sources](#sources)
- [What the Claude card reflects (and what it does not)](#what-the-claude-card-reflects-and-what-it-does-not)
- [Accuracy labels](#accuracy-labels)
- [Privacy model](#privacy-model)

**Help**

- [Troubleshooting](#troubleshooting)
- [Remote, WSL, Dev Containers, and SSH](#remote-wsl-dev-containers-and-ssh)
- [Multiple windows and multiple Claude sessions](#multiple-windows-and-multiple-claude-sessions)
- [Claude statusLine integration: safety and revert notes](#claude-statusline-integration-safety-and-revert-notes)
- [Known limitations](#known-limitations)

**Project**

- [Contributing](#contributing)
- [License](#license)

## Features

TokenGauge is, first and foremost, a **native multi-agent gauge cockpit**. It reads the
limit and usage state your agents already expose locally, presents it as per-agent gauge
cards, and tracks every number's source and accuracy. It reads local native surfaces
and is native-first: it does not scan your conversation logs by default.

- **Native multi-agent cockpit.** Claude Code and Codex appear as first-class gauge cards
  with plain-language provenance and freshness badges.
- **Claude native snapshots.** The cockpit reads a **passive local statusLine snapshot**
  that your own Claude statusLine script writes (an opt-in native bridge), plus
  per-model cost and model information from the local `stats-cache.json` cache.
- **Codex native app-server probe.** When you explicitly opt in, TokenGauge asks the
  local `codex app-server` for account-level rate-limit windows as reported by that
  app-server. TokenGauge recognizes short and weekly windows independently,
  displays whichever recognized windows are available, and promotes Weekly to the
  primary meter when the short window is absent. The probe is off by default;
  nothing is spawned while it is off or while the Codex card is hidden.
- **Per-agent limit gauges.** Shows 5h, weekly, reset timing, risk state, and context only
  where the native source exposes it. Missing context reads unavailable rather than being
  fabricated.
- **No conversation-log scanning.** TokenGauge is native-only: no log reads, no log-root
  resolution, no watchers, no log-derived token calculation. The cockpit works without
  your transcripts.
- **Tracks every metric** with its source, freshness, privacy posture, and accuracy label
  (see [ACCURACY.md](ACCURACY.md)). Cards surface this as plain-language provenance
  ("Reported by Claude Code; not an official billing total") by default, and the
  status bar hover keeps it even if you hide the card footer; the raw labels live in
  **TokenGauge: Cockpit Diagnostics**.
  Missing cost reads `cost unknown`, never a believable `$0.00`.
- **Keeps all data local.** There is **no developer-controlled telemetry** and no default
  outbound network activity.

## What TokenGauge does not do

- It does **not** read prompts, completions, source code, file contents,
  terminal output, tool arguments or results, arbitrary environment variables,
  secrets, OAuth tokens, cookies, raw transcripts, or git remote URLs.
- It does **not** attach to or inspect the internal state of the official Claude
  Code or Codex VS Code extensions. It only reads the local native surfaces
  described under [Sources](#sources).
- For the opt-in Codex probe, it may inspect a small allowlisted set of process
  environment metadata (such as `HOME`, `SHELL`, `PATH`, `XDG_*`,
  locale/user variables like `LANG`, `USER`, `TERM`, `TMPDIR`, plus
  `CODEX_HOME`, `NVM_DIR`, `NVM_BIN`, and their Windows equivalents) for two
  purposes: locating your local `codex` executable, and passing a bounded
  environment to the spawned `codex` process so your own tool can find its own
  config and credentials. If `codex` is not on the extension host's `PATH`,
  TokenGauge may run your own shell non-interactively to resolve it.
  Login-capable shells such as Bash or Zsh use
  `$SHELL -lc 'command -v codex'`; `sh` and `dash` use `-c` instead. Raw
  environment values and resolved executable paths are not shown in
  UI/diagnostics and are not persisted as usage data.
- It does **not** read your provider credential stores, such as
  `~/.claude/.credentials.json`, `~/.codex/auth.json`, or the equivalent OS
  keychain entries, and it never refreshes or rewrites a credential.
- It does **not** call a provider API on your behalf. TokenGauge itself makes no
  network request at all; the only process that ever contacts a provider is your
  own `codex` executable, when you explicitly enable the Codex probe, using its
  own existing login.
- It does **not** intercept HTTPS traffic from other extensions or the system
  (no MITM).
- It does **not** auto-install tooling or make network calls to obtain it.
- It does **not** send any telemetry to the TokenGauge authors.
- It does **not** guess. When a native source does not report a value, the field
  reads unknown/unavailable rather than a believable-looking number, and missing
  cost is shown as `cost unknown`, never `$0.00`.

## Will this work for my setup?

| Setup | TokenGauge behavior |
|-------|---------------------|
| Claude Code CLI with statusLine | Supported when your statusLine writer produces the documented snapshot. |
| Claude Code VS Code graphical panel only | Not read directly. Panel usage may count toward account limits, but TokenGauge updates only when a CLI statusLine snapshot is written. |
| Codex CLI/app-server | Experimental, opt-in, and limited to recognized short and weekly account-window responses. |
| Codex API-key or unrecognized bucket shapes | May be unavailable or unsupported; TokenGauge does not guess or show Codex cost. |
| Terminal text or inline status lines | Not scraped for either provider. |
| Multiple Codex sessions | Not session-tracked; the Codex card shows account-level rate-limit windows reported by the local app-server. |

## Requirements and supported setups

**What you need**

- VS Code 1.95 or newer, local or remote (WSL, Remote-SSH, Dev Containers; see
  the Remote section below).
- For the Claude card: Claude Code running as a **CLI** in a terminal (any
  terminal, including the VS Code integrated terminal), plus a small statusLine
  writer script. The primary setup below uses a Node.js writer so it does not
  need `jq`, `sha256sum`, `chmod`, or a shell-script shebang.
- For the Codex card: the Codex CLI installed and signed in on the same side as
  TokenGauge, plus the explicit probe opt-in. Codex support is experimental and
  limited to the short and weekly app-server usage-window shapes this TokenGauge
  version recognizes.

**Terminal vs. VS Code extension sessions**

- **Claude Code:** the Claude card is fed by Claude Code's statusLine feature,
  which runs in CLI terminal sessions. Sessions run through the Claude Code
  VS Code extension's graphical panel do not run statusLine commands, so they
  never refresh the snapshot. Panel usage still counts toward the same account
  5h/weekly limits, and it shows up in TokenGauge as soon as any CLI session
  reports a fresh sample. TokenGauge never reads the panel's internal state.
- **Codex:** the opt-in probe asks your local `codex app-server` for
  account-level rate-limit windows as reported by that local app-server. It does
  not attach to or inspect an active Codex terminal or IDE chat session, and it
  is not a Codex API billing or cost meter.

**Plans and API accounts**

- Claude Code reports the 5h/weekly `rate_limits` statusLine fields only for
  Claude.ai subscription (Pro/Max) sessions, and only after the session's first
  response. API-key, Console, or third-party-provider usage may never produce
  those fields; the Claude card then shows an honest waiting/incomplete state.
  That is expected behavior, not a fault.
- Different subscription tiers only change how fast the same percentages move.
  TokenGauge displays exactly the provider-reported percentages; it never knows
  or guesses a plan's absolute quota.
- Codex support is experimental and opt-in. TokenGauge asks the local
  `codex app-server` for account rate-limit information. Codex may report a
  short usage window, a weekly usage window, or both; TokenGauge displays the
  recognized windows, promotes Weekly to the primary meter when the short window
  is absent, and does not fabricate omitted values. If your Codex version, plan,
  login mode, API-key setup, or app-server response reports neither recognized
  window, TokenGauge shows Codex as unavailable or unsupported instead of
  guessing.

TokenGauge visualizes limits. It never enforces them, blocks requests, or sends alerts.

## Installation

Install TokenGauge from the Visual Studio Marketplace:

TokenGauge on the Visual Studio Marketplace:
<https://marketplace.visualstudio.com/items?itemName=gares-extensions.tokengauge-vscode>

From a terminal:

```bash
code --install-extension gares-extensions.tokengauge-vscode
```

Or open the Extensions view in Visual Studio Code and search for:

```text
@id:gares-extensions.tokengauge-vscode
```

Verified VSIX artifacts and checksums are also available through the GitHub Release page:
<https://github.com/Gares95/tokengauge/releases>.

To install a verified VSIX manually:

1. Download the packaged `.vsix` and matching checksum from the release page.
2. Verify the checksum, for example `shasum -a 256 tokengauge-vscode-<version>.vsix`.
3. In VS Code, run **Extensions: Install from VSIX...** and select the local file.

TokenGauge's permanent Visual Studio Marketplace extension identity is
`gares-extensions.tokengauge-vscode`. Open VSX is a separate distribution channel.
Availability there is unconfirmed. Compatible editors need the VS Code
`^1.95.0` API and a Node extension host. Check the editor build and registry
before installing. A compatible API version alone does not establish support.
See [SECURITY.md](SECURITY.md) for the release process.

**Documentation note.** The packaged VSIX ships this README, the CHANGELOG, the
LICENSE, and THIRD_PARTY_NOTICES.md. Linked documents such as [PRIVACY.md](PRIVACY.md),
[ACCURACY.md](ACCURACY.md), [SECURITY.md](SECURITY.md), and
[CONTRIBUTING.md](CONTRIBUTING.md) are not packaged: when the VSIX is built,
`vsce` rewrites these relative links into absolute GitHub URLs on the
repository's default branch (`blob/HEAD/...`), so the installed Extension
Details page opens them on GitHub — no manual link conversion or extra
packaging step is needed. The flip side is that a packaged link shows whatever
the default branch contains when you view it, so a release must be packaged
only from a commit whose linked documents exist on (and match) the public
default branch, or use merge or tag-pin delivery for that release. A
packaged-link closure check verifies every packaged README/CHANGELOG link
target exists in the repository tree.

## Quick start

After installing, TokenGauge activates automatically; no reload is needed. You
get a **TokenGauge icon in the Activity Bar** (the cockpit view lives there) and
a `TG:` status bar item that opens the cockpit on click. The cockpit opens with
setup, unavailable, or incomplete states by default. Live usage-window gauges require
a configured Claude statusLine snapshot and/or the explicit Codex probe opt-in.
The local Claude `stats-cache.json` cache (per-model cost and model info) is
read only when the Claude card is visible, as described under [Sources](#sources).

1. After installing TokenGauge, open the Command Palette (`Ctrl+Shift+P`, or
   `Cmd+Shift+P` on macOS) and run **TokenGauge: Open Cockpit**.
2. Run **TokenGauge: Configure Cockpit** and choose **Claude settings** or
   **Codex settings**. Configure Cockpit groups provider setup and card
   visibility together, opens filtered Settings pages, and never changes a value
   for you.
3. If a card is unavailable, stale, blocked, or incomplete, run
   **TokenGauge: Run Source Doctor** for a readonly local setup-health report
   with sanitized next actions.
4. For Claude Code, run **TokenGauge: Set Up Claude statusLine**. It writes the
   statusLine writer for you, checks its syntax, points this machine's
   `tokenGauge.claude.statuslineSnapshotPathPerMachine` at the snapshot, and
   shows you the one line to add to your own Claude settings. See
   **[Claude Code setup](#claude-code-setup)** for that step and for the manual
   route, including a per-session snapshot directory (recommended when you run
   several Claude sessions) instead of a single snapshot file.
5. For Codex, leave `tokenGauge.providers.codex.nativeStatusProbe` off unless
   you explicitly opt in. You can turn it on from Configure Cockpit or Settings;
   TokenGauge does not ask for API keys or provider secrets. When the probe is
   enabled and the Codex card is visible, TokenGauge performs a fresh check when
   it activates. Turning the probe off clears displayed Codex status and stops
   future probes without changing your setting for you. A probe already in
   progress is cancelled, and TokenGauge asks the process it started for that
   probe to end: on Linux and macOS that process leads its own process group,
   and TokenGauge sends the whole group a termination signal while that process
   is still running; on Windows TokenGauge asks only that process to end, not
   processes it started. A termination request does not by itself guarantee that
   every process has ended. If the process TokenGauge started exits on its own
   first, TokenGauge sends no further termination signal, so a process it left
   behind (for example a native process started by a launcher that has already
   exited) may keep running; on Linux and macOS the cleanup is then reported as
   unconfirmed if that process is still in the group about 2 seconds later.
   Cockpit Diagnostics and the Source Doctor report the latest probe's cleanup
   as pending while they wait, as confirmed only after seeing that process exit
   (on Linux and macOS, also that its process group is empty), and as
   unconfirmed when they cannot see this within about 2 seconds; an earlier
   probe's unconfirmed cleanup is counted under Recorded diagnostics in Cockpit
   Diagnostics. Confirmed does not cover a helper that left the process group, a
   process that a launcher started on Windows, or the login shell TokenGauge may
   run briefly to find the Codex CLI: cancelling asks that shell to end, but not
   anything its startup files started, and its cleanup is not reported. Closing
   the connection to a process that keeps running does not necessarily end it.
   Cancellation cannot stop a helper that detaches into its own session, no
   cleanup runs if the editor's extension host crashes, and a request already
   sent to the provider may still complete there.
   Closing the cockpit view does not cancel a probe; turning the probe off,
   hiding the Codex card or changing another cockpit setting does.

TokenGauge shows honest unavailable, stale, disabled, and degraded states while
native status is missing or waiting for fresh data. It does not parse logs,
prompts, completions, transcripts, or terminal output, does not synthesize usage
estimates, sends no telemetry, and makes no default outbound network calls.

Provider cards are display-only preferences:

- `tokenGauge.display.cards.claude.visible` (default `true`)
- `tokenGauge.display.cards.codex.visible` (default `true`)

Hidden cards are omitted from the cockpit and status bar summaries. Hiding the
Claude card stops Claude statusLine and `stats-cache.json` reads. Hiding the
Codex card stops Codex app-server probes, even if
`tokenGauge.providers.codex.nativeStatusProbe` remains enabled. If both cards
are hidden, the cockpit shows **No cards visible** with configuration links.

## Claude Code setup

Prefer a platform walkthrough? See the
[Windows (PowerShell) setup guide](docs/setup/windows.md) or the
[Remote WSL setup guide](docs/setup/wsl.md) — this section remains the
canonical writer source either way.

TokenGauge's Claude card reads a small **snapshot file** that a short **writer
script** produces. You write that script once, tell Claude Code to run it, and
tell TokenGauge where to read its output. TokenGauge never edits your Claude
config, never runs this Claude writer script itself, and reads no conversation
logs.

The statusLine feature runs in Claude Code **CLI terminal sessions**; sessions
in the Claude Code VS Code extension's graphical panel do not run it (see
[Requirements and supported setups](#requirements-and-supported-setups)).

### Why this needs setup

Claude Code reports your 5-hour and weekly limits to exactly one local surface:
the statusLine command. Those percentages are not in your conversation logs, not
in any other documented hook, and not in any other file on disk. A tool that only
reads local files cannot show them.

There is another way to obtain them, and TokenGauge deliberately does not take
it: reading the OAuth token Claude Code stores on your machine and querying
Anthropic with it. Those credentials are yours, Anthropic's Consumer Terms
reserve automated access for API keys, and the account that would carry the risk
is yours rather than ours. TokenGauge asks for a few minutes of setup instead of
your credentials.

The setup also buys more than parity:

- **Fresher numbers.** The writer runs whenever Claude Code updates its status
  line, which includes every assistant response, so your gauges reflect your most
  recent turn rather than the last time a background poll happened to run.
- **A usage readout in your terminal.** Because the writer runs inside Claude
  Code, your status line shows your account windows (`32% 5h · 12% wk`) right
  where you are working, not only in the VS Code sidebar. See
  [What your Claude status line will show](#what-your-claude-status-line-will-show).

### Set it up with one command

Open the Command Palette with `Ctrl+Shift+P` (`Cmd+Shift+P` on macOS) and run
**TokenGauge: Set Up Claude statusLine**. It does the error-prone parts for you:

- Writes the writer script to `~/.tokengauge/claude/claude-statusline-writer.mjs`,
  byte-for-byte the same writer documented below, so there is no shell quoting or
  here-doc to get wrong.
- Checks the writer's syntax with VS Code's built-in Node runtime and tells you
  if that fails. Claude Code runs the writer with the `node` its own shell finds,
  so make sure `node --version` works where you run Claude Code.
- Sets `tokenGauge.claude.statuslineSnapshotPathPerMachine` in this machine's
  settings: your User settings in a local window, or that remote's settings in a
  WSL, Remote-SSH or Dev Container window. It never changes
  `tokenGauge.claude.statuslineSnapshotPath`. If the card stays empty, check the
  Settings tabs and Cockpit Diagnostics.
- Opens a short report containing the exact `statusLine` line to add.

It then leaves you one step, on purpose:

> TokenGauge does not edit `~/.claude/settings.json`. The command shows you the
> `statusLine` entry; you add it yourself. See
> [Why this needs setup](#why-this-needs-setup) for why that boundary exists, and
> [Claude statusLine integration: safety and revert notes](#claude-statusline-integration-safety-and-revert-notes)
> for how to undo it.

**If you already have a status line you want to keep**, adding this entry replaces
it. Keep a copy of `~/.claude/settings.json` first, and see
[What your Claude status line will show](#what-your-claude-status-line-will-show)
for a wrapper that runs the writer and then prints your own line as well.

**Using both Windows and WSL?** Each environment has its own Claude Code, writer
and snapshot. Run the setup command once in a local window and once in a WSL
window: each stores its path for its own machine, so neither overwrites the
other. Upgrading alone leaves your existing setup in place. VS Code also
applies your shared User setting in remote windows unless Remote or Workspace
settings override it.

**Which snapshot path applies:** the most specific settings level wins, in the
order Folder, then Workspace, then User or Remote. At each level, TokenGauge
uses the shared `tokenGauge.claude.statuslineSnapshotPath` only if the
per-machine value is empty or unset. To go back to the shared value, clear
`tokenGauge.claude.statuslineSnapshotPathPerMachine` in this machine's settings.
TokenGauge never removes or migrates either value automatically.

The rest of this section is the manual route. You do not need it if the command
worked, but it documents exactly what the command wrote, which is worth reading
before you run a script from an extension on your machine.

### How it fits together

There are **two separate paths**, and it helps to keep them straight:

1. **Writer script path**: the Node writer script *Claude Code* runs.
2. **Snapshot output path**: the JSON file (or directory) *TokenGauge* reads.

They are not the same file. Claude Code runs the writer script; the writer script
writes the snapshot; TokenGauge reads the snapshot. In sequence:

```
Claude Code statusLine event
  → Claude Code runs your writer script           (via statusLine.command)
  → Claude Code sends status JSON to it on stdin
  → the script writes the snapshot JSON           (and may print a line back for Claude's own status bar)
  → TokenGauge reads the snapshot at the path selected by the settings above
```

So Claude Code is what *runs* the script on every statusLine refresh, and
TokenGauge only ever *reads* the snapshot the script leaves behind.

### The two paths at a glance

| Path (example) | Set in | Who uses it | What it is |
|----------------|--------|-------------|------------|
| `~/.tokengauge/claude/claude-statusline-writer.mjs` | Claude Code `statusLine.command` | Claude Code **runs** it with `node` | the writer script Claude Code executes on each statusLine event |
| `~/.tokengauge/claude/statusline-snapshot.json` | TokenGauge `tokenGauge.claude.statuslineSnapshotPathPerMachine` | TokenGauge **reads** it | the JSON the script writes (*single-file mode*) |
| `~/.tokengauge/claude/statusline-snapshots/` | TokenGauge `tokenGauge.claude.statuslineSnapshotPathPerMachine` | TokenGauge **reads** it | a folder holding one snapshot per Claude session (*directory mode*) |

The main setup below uses those default paths so every command is
copy-paste-safe. Advanced users can choose other paths, but then both Claude
Code and TokenGauge settings must be updated to match. For statusLine data,
TokenGauge reads only the one path you configure; it does not scan `.claude`
roots or parse logs. Independently of that path it also reads one fixed local
file, `~/.claude/stats-cache.json` (Claude Code's own usage cache, read for
per-model cost and model info; see [Sources](#sources)).

### 1. Create the writer script

**TokenGauge: Set Up Claude statusLine** does this for you — see
[Set it up with one command](#set-it-up-with-one-command) above.

To create the writer by hand instead, or to read the script before letting an
extension write it to your machine, see
**[The Claude statusLine writer](docs/claude-statusline-writer.md)**. That page
carries the writer in full, for every shell, and is held byte-identical to the
canonical source.

### What your Claude status line will show

Claude Code renders the **first stdout line** of `statusLine.command` as your
entire status line, so once you point `statusLine.command` at this writer, that
line is the only thing occupying that space. The writer spends it on the usage
numbers Claude Code just handed it:

```
32% 5h · 12% wk
```

Both windows are **account-level**, so this line reads the same in every
concurrent session and window. Session-local values (the model, the context
window, cost) are deliberately left out: printing one beside account-level
percentages would suggest the percentages belong to that one session. Those
values are still written to the snapshot and still shown on the TokenGauge cards.

A window Claude Code did not report is omitted rather than shown as `0%`, so you
may see only one window:

```
32% 5h
```

Claude Code reports `rate_limits` only for Claude.ai subscription (Pro/Max)
sessions, and only after the session's first response. Until then, or on an
API-key/Console session, the line reads:

```
no limit fields yet
```

That is honest rather than a fault, and it still confirms the writer ran. If the
writer fails it prints nothing to stdout, writes a short reason to stderr, and
exits non-zero.

**Keeping your own status line.** Claude Code runs one `statusLine.command`, so
the writer replaces whatever you had. To keep your own line as well, point
`statusLine.command` at a small wrapper that feeds the writer and then prints
whatever you want. This example is a Bash script:

```bash
input=$(cat)
printf '%s' "$input" | node ~/.tokengauge/claude/claude-statusline-writer.mjs \
  --file ~/.tokengauge/claude/statusline-snapshot.json >/dev/null
printf 'my own status line\n'
```

TokenGauge reads the snapshot either way; only stdout changes. To revert to your
previous status line entirely, see
[Claude statusLine integration: safety and revert notes](#claude-statusline-integration-safety-and-revert-notes).

### 2. Wire it up

Two settings must point at different files:

> **Important:** do not run bare `/statusline` for this setup. Claude Code may
> treat that as a request to generate a generic shell-prompt status line and
> replace your current `statusLine.command`. A generated prompt-style status line
> will not write the TokenGauge snapshot. For TokenGauge, set
> `statusLine.command` manually in `~/.claude/settings.json` as shown below, or
> use Claude Code's statusLine UI only if you explicitly point it at the
> TokenGauge writer script.

1. **Set TokenGauge to read the JSON snapshot.**
   Run **TokenGauge: Configure Cockpit** and choose **Claude settings**, or
   edit VS Code's `settings.json`.
   Set `tokenGauge.claude.statuslineSnapshotPathPerMachine` to the script's
   **output file**. This is the setting **Set Up Claude statusLine** writes.

   WSL, Linux, macOS, or Git Bash:
   ```jsonc
   {
     "tokenGauge.claude.statuslineSnapshotPathPerMachine": "~/.tokengauge/claude/statusline-snapshot.json"
   }
   ```

   Local Windows:
   ```jsonc
   {
     "tokenGauge.claude.statuslineSnapshotPathPerMachine": "C:/Users/YOUR_USER/.tokengauge/claude/statusline-snapshot.json"
   }
   ```

   Do not set this TokenGauge setting to the writer file. Claude Code runs the
   writer. TokenGauge reads the JSON snapshot the writer creates.
   The Claude card's **Configure snapshot path** button shows both the shared
   and per-machine settings. Neither the button nor the Configure command
   changes your settings. Use the User tab in a local window or the Remote tab
   in a WSL, Remote-SSH, or Dev Container window. If either path is set at the
   Workspace or Folder level, change it there.

   If TokenGauge says the snapshot is missing, check that the JSON file exists:
   ```bash
   ls -l ~/.tokengauge/claude/statusline-snapshot.json
   ```
2. **Edit Claude Code's settings file**: add or update this top-level block in
   `~/.claude/settings.json`. Merge it into the existing JSON object; do not
   delete unrelated settings. Use the absolute writer path printed by `realpath`
   or `Resolve-Path`.

   WSL, Linux, macOS, or Git Bash:
   ```json
   {
     "statusLine": {
       "type": "command",
       "command": "node /home/YOUR_USER/.tokengauge/claude/claude-statusline-writer.mjs --file /home/YOUR_USER/.tokengauge/claude/statusline-snapshot.json"
     }
   }
   ```

   Local Windows:
   ```json
   {
     "statusLine": {
       "type": "command",
       "command": "node \"C:/Users/YOUR_USER/.tokengauge/claude/claude-statusline-writer.mjs\" --file \"C:/Users/YOUR_USER/.tokengauge/claude/statusline-snapshot.json\""
     }
   }
   ```

**Verify** what Claude Code will run:

```bash
node -e 'const fs=require("node:fs"); const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); console.log(s.statusLine?.command ?? "")' ~/.claude/settings.json
```

In PowerShell, you can also inspect `~/.claude/settings.json` directly in your
editor. The important part is that `statusLine.command` starts with `node ` and
uses the absolute path to `claude-statusline-writer.mjs`, followed by either
`--file` and the snapshot JSON path or `--dir` and the snapshot directory.

**Advanced.** If you move the writer or its output, update the paths in Claude
Code's `statusLine.command`. Point `tokenGauge.claude.statuslineSnapshotPathPerMachine`
at the new output file or directory.

On its next status refresh, Claude Code runs the script and the script writes the
snapshot. Once Claude Code reports fresh rate-limit fields, TokenGauge's Claude
card can go Live; until then it shows an honest waiting or unavailable state. The
writer emits only the bounded fields TokenGauge reads, and the strict snapshot
schema rejects malformed or leaky output instead of reading it into the cockpit.

### Do I need one writer script or several?

**One.** Claude Code runs the single script named in `statusLine.command`. If you
end up with several writer scripts on disk, treat the extras as
alternatives, backups, or experiments. Only the one you point `statusLine.command`
at actually runs, so configure just that one. You would only want a *wrapper*
script if you deliberately want one statusLine command to do several things at
once (for example, print your own status text **and** write the TokenGauge
snapshot); then point `statusLine.command` at the wrapper and have it call the
others.

### Single-file vs. directory mode

Both modes are supported; the difference only matters when you run **several
Claude Code sessions at once**. Start with single-file mode; it is the simplest.

- **Single-file mode works** and is **not broken**. It is the simplest setup and
  the right choice for **one active statusLine writer**. Because a single file is
  **last-writer-wins**, sessions sharing it overwrite each other, yet the
  account-level 5h and weekly gauges can still look correct, since those numbers
  are account-wide. If your single-file setup shows the right numbers, leave it.
- The limitation: from one shared file TokenGauge **cannot** reliably prove that a
  second, idle-but-open session still exists. Once its write is overwritten, the
  file only shows the latest writer.
- **Directory mode writes one file per session** and is the recommended choice
  when you run several Claude Code sessions at once: TokenGauge keeps reliable
  multi-session presence and clearer diagnostics because it counts active
  per-session files instead of inferring from interleaved writes. Point
  `tokenGauge.claude.statuslineSnapshotPathPerMachine` at a directory such as
  `~/.tokengauge/claude/statusline-snapshots/` instead of a file, and pass the
  same directory to the Node writer:
  ```json
  {
    "statusLine": {
      "type": "command",
      "command": "node /home/YOUR_USER/.tokengauge/claude/claude-statusline-writer.mjs --dir /home/YOUR_USER/.tokengauge/claude/statusline-snapshots"
    }
  }
  ```
  TokenGauge reads only that exact directory, non-recursively. It checks all
  eligible names within the limits below and never deletes snapshot files.
  One timing difference: single-file mode also watches the exact configured
  file for instant pickup, while directory mode is poll-only — updates appear
  on the next poll (at most about 15 seconds).
- **You do not need to migrate** a working single-file setup unless you want
  better multi-session presence. Neither mode changes what the account-level
  gauges report.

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

## Configuration

All settings live under the `tokenGauge.*` namespace and are editable in native VS Code
Settings (or via **TokenGauge: Configure Cockpit**). The cockpit opens with
setup, unavailable, or incomplete states by default. Live usage-window gauges require
a configured Claude statusLine snapshot and/or the explicit Codex probe opt-in.

**Native cockpit:**

- `tokenGauge.claude.statuslineSnapshotPath`: where the cockpit reads the
  passive Claude statusLine snapshot you choose to write (the opt-in native
  bridge).
- `tokenGauge.claude.statuslineSnapshotPathPerMachine`: the same path, kept
  separately for each machine; **Set Up Claude statusLine** writes this one. See
  [Set it up with one command](#set-it-up-with-one-command) for which value
  applies.
- `tokenGauge.providers.codex.nativeStatusProbe` (default `false`): the
  **explicit opt-in** for the local Codex native app-server probe. Off by
  default; nothing is spawned while off. When on and the Codex card is visible,
  TokenGauge resolves the local `codex` executable through sanitized local
  resolvers and never displays the raw path. Hiding the Codex card stops probes
  without changing this setting.
- `tokenGauge.display.cards.claude.visible` and
  `tokenGauge.display.cards.codex.visible` (default `true`): display-only card
  visibility. Hidden providers are omitted from the cockpit and status bar.
  Hiding Claude stops Claude statusLine and stats-cache reads. Hiding Codex stops
  Codex probes even if the native probe opt-in remains enabled.
- `tokenGauge.display.showTechnicalDetails` defaults to `false`. Enable it to
  see context remaining and provider-reported cost when available. Depending on
  the card state you may see an explanation for missing data or a setup prompt.
  When writers collide, the warning title stays visible and the session-specific
  explanations appear under **Details** with this setting enabled. The footer has
  its own setting. For source and accuracy labels, use **TokenGauge: Cockpit
  Diagnostics**.
- `tokenGauge.display.showProvenanceFooter` (default `true`): shows the
  informational footer at the bottom of each provider card ("Reported by …" and
  what TokenGauge reads). Set it to `false` to hide only that footer, on Claude
  and Codex cards alike. Warnings, stale and error notes, risk and status
  badges, and setup messages still show. The status bar hover still names the
  agent that reported each value, **TokenGauge: Cockpit Diagnostics** is
  unchanged, and **TokenGauge: Privacy & Data Report**, [PRIVACY.md](PRIVACY.md),
  and [ACCURACY.md](ACCURACY.md) still describe what TokenGauge reads.
- `tokenGauge.pollIntervalSeconds` (default `15`, range 10 to 15): how often the
  cockpit re-checks native status files and re-renders. These checks are local
  file reads. The Codex native probe is independent of this setting and waits at
  least 60 seconds between background probes.

Settings changes apply live; the cockpit rebuilds automatically when a
TokenGauge setting changes.

> Native-only alerting is not part of the first release. The cockpit shows
> current provider-visible status; threshold notifications may be designed later.

**Privacy posture (private by default):**

- TokenGauge keeps no usage store and never persists raw paths or path hashes.
  Native values are read at display time. The cockpit may keep sanitized display
  state in VS Code webview state while the view is active or restored, but it
  does not store raw prompts, completions, transcripts, terminal output, raw
  session IDs, or a usage-history database.
- TokenGauge stores no API keys or provider credentials. Its local install salt,
  when created, lives in VS Code SecretStorage as a non-credential
  implementation detail for privacy-preserving hashing/redaction, not in
  `settings.json`.

## Commands

All commands are under the **TokenGauge** category in the Command Palette
(`Ctrl+Shift+P`, or `Cmd+Shift+P` on macOS). The **cockpit**
commands are the primary surface; provider and local-data management commands are
**advanced/optional**.

**Setup:**

- **TokenGauge: Set Up Claude statusLine**: write the Claude statusLine writer
  to `~/.tokengauge/claude/`, check its syntax with VS Code's built-in Node
  runtime, set `tokenGauge.claude.statuslineSnapshotPathPerMachine` in this
  machine's settings, and show the exact `statusLine` line to add to
  `~/.claude/settings.json`. It does **not** edit your Claude config, write
  project settings, or change any privacy setting: the snapshot path is the only
  value it writes.

**Cockpit (primary):**

- **TokenGauge: Open Cockpit**: open the native multi-agent gauge cockpit.
- **TokenGauge: Refresh Native Status (Cockpit)**: re-read the native agent
  surfaces. It never spawns the Codex probe unless
  `tokenGauge.providers.codex.nativeStatusProbe` is enabled and the Codex card
  is visible; with the probe off or the Codex card hidden, a refresh re-reads
  file snapshots only.
- **TokenGauge: Configure Cockpit**: open provider-level settings groups.
  **Claude settings** includes the snapshot path and Claude card visibility.
  **Codex settings** includes the opt-in probe and Codex card visibility.
  Read-only: it shows a picker and opens filtered Settings pages, and never
  changes a value for you.
- **TokenGauge: Run Source Doctor**: open a readonly provider-neutral setup
  health report for unavailable, stale, blocked, or incomplete cards. It reports
  sanitized rule IDs, booleans, categories, and next actions only; it does not
  read logs, write settings, synthesize usage, or run a Codex probe by itself.
- **TokenGauge: Cockpit Diagnostics**: bounded, redacted cockpit health report
  (rule ids, booleans, and counts only; never raw paths, ids, or payloads).

**Advanced / optional:**

- **TokenGauge: Privacy & Data Report**: view the redacted, locally generated
  privacy & data report (exactly what is and is not read or stored). TokenGauge
  stores no API keys or provider credentials.

## Status bar, badges, and timing

**Status bar.** TokenGauge adds one `TG:` status bar item. `TG: open cockpit`
means no native data has been posted yet. With data it reads like
`TG: Claude 43% 5h`, with `(last known)` appended when the value is retained
rather than live and a window-labelled Codex hint such as `· Codex 12% 5h` or
`· Codex 42% weekly` appended when the Codex card has a value. Codex shows `off` only when the probe is disabled; pending or unavailable probes use different labels.
The item takes the warning background when the Claude 5h window is at warning or
critical risk. Clicking it always opens the cockpit.

**Card badges.** `Live` (fresh native sample), `Last known` (retained value,
with the reason stated on the card), `Not configured` (no snapshot path set),
`Probe off` (the Codex opt-in is off), `Unavailable` (a source is configured but
produced no usable status), `Blocked` (a source is configured and actively
failing; Diagnostics has the reason).

**Risk thresholds.** A window turns warning at 80% used and critical at 95%
used, always paired with text, never color alone.

**Timing.** The cockpit re-checks snapshot files every 10 to 15 seconds. In
single-file mode it also watches the exact configured file, so a rewritten
snapshot is picked up as it happens. In snapshot directory mode there is
no file watcher: directory mode is poll-only, and changes appear on the
next poll (at most about 15 seconds). The Codex probe runs at most once per 60
seconds in the background (a manual refresh forces one when the probe is
enabled), and if no further probe succeeds its sample stays fresh for about 2
minutes before reading last known. After the computer wakes from sleep, the
first background probe may be delayed, depending on the platform, by about the
remainder of that 60-second interval, and the Codex value can read last known
until a probe succeeds. A Codex value that no probe has confirmed
for about 5 minutes, or that TokenGauge keeps after a failed check, also reads
last known, and a newer probe reporting a lower value in the same usage window
does not refresh the freshness of a higher value TokenGauge keeps. Claude limit
values older than about 5 minutes are marked stale (cost
tolerates up to an hour). In snapshot directory mode a session counts as active
while its file was rewritten within about 90 seconds, and the single-file
multiple-writers warning clears within the same window once the competing
session stops writing.

**Idle Claude sessions.** Claude Code runs the statusLine writer when it updates
its status line, which includes every assistant response, and TokenGauge
measures Claude freshness from the writer timestamp, so re-reading an unchanged
snapshot does not extend its freshness window. An idle Claude Code session reads
stale after about 5 minutes. That is expected, not an error: send Claude Code a
message, and a new valid snapshot can restore fresh status when it supports the
displayed values. A snapshot whose writer timestamp is missing, is not a valid
date and time with a time zone, or is more than 5 seconds ahead of VS Code's
clock is still read: it shows the last-known value with unknown freshness, and
in both modes the Source Doctor reports which. If the writer's
clock runs ahead of VS Code's, an unchanged sample that first showed unknown
freshness can read fresh for up to about 5 minutes once VS Code's clock reaches
its timestamp. That is a limitation of judging freshness by clock time, not a
sign of a new write; correcting the clock resolves it. A snapshot that is
malformed as a whole, including one whose `timestamp` field is empty, longer
than 64 characters or not text, is different: the strict snapshot schema rejects
it, TokenGauge reads nothing from it and keeps only a value it already had as
last known. The Source Doctor reports a rejected single snapshot or warns
when no active directory snapshot is usable.

When TokenGauge keeps an earlier, higher Claude usage value, a newer snapshot
reporting a lower value in the same usage window does not refresh that value's
freshness. The card can therefore show last-known data even while Claude Code
keeps writing snapshots.

## Sources

TokenGauge is **native-only**. It reads only the native agent status surfaces below.
It does **not** parse your AI-agent conversation logs, reconstruct token usage from
transcripts, or scan broad log roots. There is no log-derived token-calculation path.

**Native cockpit sources:**

| Source        | Agent        | How it is read                                                                 | Typical accuracy |
|---------------|--------------|--------------------------------------------------------------------------------|------------------|
| `Claude Code` | `claude-code`| Passive local **statusLine snapshot** (opt-in bridge) + local `stats-cache.json`| Native-reported  |
| `Codex`       | `codex`      | Local `codex app-server` structured request (**explicit opt-in only**, off by default) | Native-reported  |

**Claude source roles.** The statusLine snapshot is the live limit source: the
5h/weekly percentages and reset times come only from it. The local
`~/.claude/stats-cache.json` file is Claude Code's own usage cache; TokenGauge
reads per-model cost and model information from it whenever the Claude card is
visible, it never supplies the 5h/weekly windows, and if it is missing or
unreadable the cockpit simply shows no cost detail. TokenGauge does not display
token counts.

For Codex, TokenGauge never scrapes the terminal or inline statusline. When the
native probe is enabled and the Codex card is visible, it resolves the local
`codex` executable through safe local resolvers (extension-host `PATH`, bounded
shell/common user-bin discovery, and an NVM fallback), then sends a structured
app-server request. Raw executable paths are never shown in UI/diagnostics. The
probe reads account-level rate-limit windows as reported by the local Codex
app-server, not a specific terminal or IDE session. The app-server protocol is
experimental (verified against codex-cli 0.137.0); if a Codex update, plan,
login mode, API-key setup, or app-server response omits one recognized window,
TokenGauge displays the remaining recognized window without fabricating the
missing value. If the response contains neither recognized window, TokenGauge
fails closed and the card reads unavailable or unsupported rather than showing an
unverified number.

When no native data is available, TokenGauge shows an honest unknown/unavailable state
rather than inferring a number from logs.

Additional agents and providers (Cline, Roo, Aider, Continue, proxy and OTel consumers, provider billing APIs) are deferred to a later release.

## What the Claude card reflects (and what it does not)

The Claude card shows the **status samples Claude Code itself reports** through
your statusLine writer. It is not a live view of your overall Claude account.
In practice that means:

- **It is Claude Code's view, not claude.ai's.** Using the Claude app or website
  consumes the same account limits, but that usage will not appear in TokenGauge
  until Claude Code itself reports a fresh statusLine sample.
- **Subscription-only fields.** Claude Code reports the `rate_limits` fields only
  for Claude.ai subscription (Pro/Max) sessions. With an API key, Console
  billing, or a third-party provider, the card can still show model, cost, and
  context, but the 5h/weekly gauges stay honestly unavailable.
- **CLI sessions only.** Only Claude Code CLI terminal sessions run your
  statusLine writer; sessions in the Claude Code VS Code extension's graphical
  panel do not (see
  [Requirements and supported setups](#requirements-and-supported-setups)).
- **Early in a session, fields can be missing.** Claude Code fills in its
  rate-limit fields after its first API response. Until then the card may show a
  waiting state even though the snapshot file is being rewritten.
- **After a limit window resets, Claude Code needs a fresh response.**
  TokenGauge treats a rewritten snapshot file as a new file read, not proof that
  the provider limits changed. The writer timestamp records when the sanitized
  snapshot was written; the rate-limit contents still change only when Claude
  Code reports a new response. If the reported reset time has already passed,
  TokenGauge shows **"Waiting for a fresh sample"** rather than presenting the
  old window's number as current. Do not enable Claude Code
  `statusLine.refreshInterval` just to make TokenGauge look fresher unless the
  snapshot schema can distinguish source capture time from writer time.
- **The sample can lag.** Between responses, the number you see is the last one
  Claude Code reported, and the card's freshness label says so.

## Accuracy labels

TokenGauge declares five accuracy labels — `exact`, `billing_authoritative`,
`proxy_reported`, `partial`, `unknown` — and current v1 emits only
`proxy_reported` and `unknown`. Cards surface the label as plain-language
provenance ("Reported by Claude Code; not an official billing total") by
default; the raw label ids appear in **TokenGauge: Cockpit Diagnostics** rather
than on the card.
TokenGauge does not synthesize or estimate usage. When native data is unavailable
the value reads unknown/unavailable. See [ACCURACY.md](ACCURACY.md) for the full
taxonomy and limitations.

## Privacy model

TokenGauge is local-first and native-only. It persists **no usage data**. Native
limit/usage values are read from the agent's own status surfaces at display time,
not written to a usage store. The cockpit may keep sanitized display state in
VS Code webview state while the view is active or restored. TokenGauge does not
store raw prompts, completions, transcripts, terminal output, raw session IDs, or
a usage-history database. v1 has no API-key feature; the only persistent data is
a local install salt in VS Code SecretStorage (a non-credential value used by the
`SecretManager` for privacy-preserving redaction/hashing), never in
`settings.json`. See [PRIVACY.md](PRIVACY.md) for the full data policy and
SecretStorage caveats.

**Native-only, no log scanning.** The cockpit reads current limit state from
native agent surfaces (the guarded Claude statusLine snapshot, the local
`stats-cache.json` cost/model cache, and the opt-in Codex app-server probe). It
does not need, parse, or read your conversation logs. There is no log-derived
token-calculation path and no broad-log-root scanning. Prompts, completions, tool
output, transcripts, secrets, account email, and raw paths are never read or
stored. See [PRIVACY.md](PRIVACY.md) for exactly what is and is not read, by
category.

## Troubleshooting

Fixes for the states TokenGauge can show: no gauge, a stale value, a probe that
returns nothing, and the Claude and Codex checks worth running first.

Run **TokenGauge: Run Source Doctor** first when a card is unavailable, stale,
blocked, or incomplete. It gives a local, sanitized setup-health report without
requiring logs or credentials.

A Claude card that reads `Last known` after Claude Code has been idle for about
5 minutes is expected. If it still reads `Last known` right after a new message,
there are two usual causes. The writer timestamp may be missing or invalid, or
the writer's clock may be ahead of VS Code's. In snapshot-directory mode the
Source Doctor checks each contributing writer's timestamp. If it finds no
timestamp problem, TokenGauge may be keeping an earlier, higher usage value whose
supporting snapshot has aged, as described under Status bar, badges, and timing.
A new valid snapshot can restore fresh status once it reports that value or
higher, or once that usage window resets, provided no other value the card still
shows rests on older evidence. A writer clock running more than about 5 minutes
behind VS Code's also makes every new snapshot read stale at once; correcting
that clock removes this cause.

See **[Troubleshooting](docs/troubleshooting.md)**.

## Remote, WSL, Dev Containers, and SSH

How TokenGauge behaves when the extension host and your agent CLI run on
different sides of a remote boundary, and which settings scope applies.

See **[Remote, WSL, Dev Containers, and SSH](docs/remote-setups.md)**.

## Multiple windows and multiple Claude sessions

What TokenGauge shows when several VS Code windows or several Claude Code
sessions are active at once, and how the multiple-writers warning behaves.

See **[Multiple windows and multiple Claude sessions](docs/multiple-sessions.md)**.

## Claude statusLine integration: safety and revert notes

The setup steps live in [Claude Code setup](#claude-code-setup) above. This
section is just the honest fine print about the one file that setup touches,
`~/.claude/settings.json`:

- **It is user-initiated.** TokenGauge does **not** edit `~/.claude/settings.json`
  for you, does not run your statusLine command, and does not silently change any
  unrelated Claude Code setting. The only thing that touches that file is the
  `statusLine.command` setup **you** perform in
  [Claude Code setup](#claude-code-setup) above.
- **How to inspect** what `statusLine.command` is set to: open
  `~/.claude/settings.json` or use the Node command shown in
  [Claude Code setup](#claude-code-setup).
- **If you use `/statusline`, review the proposed edit before accepting it.** A
  generated shell-prompt status line will not write the TokenGauge snapshot; the
  command must point at your TokenGauge writer script.
- **How to restore.** Remove or edit the `statusLine.command` entry in
  `~/.claude/settings.json` to revert to your previous statusLine (or none).
  Keeping a backup of that file before you configure the integration makes the
  revert trivial.

If you never configure the statusLine integration, none of the above applies.

## Known limitations

- The native cockpit reflects whatever the native agent surfaces expose locally.
  The Claude statusLine snapshot is read only if your own statusLine writer
  produces it, and the Codex native status probe is **opt-in and off by
  default**.
- Claude 5h/weekly gauges require a Claude.ai subscription (Pro/Max) session;
  API-key, Console, or third-party-provider usage has no such windows to display.
- Codex support is experimental and opt-in. TokenGauge asks the local
  `codex app-server` for account rate-limit information. TokenGauge recognizes
  short and weekly account-window responses independently; a weekly-only
  response remains usable, and a short-only response remains usable. If your
  Codex version, plan, login mode, API-key setup, or app-server response reports
  neither recognized window, TokenGauge shows Codex as unavailable or
  unsupported instead of guessing.
- TokenGauge is not a Codex API billing meter and does not show Codex cost.
  Codex session context is unavailable in the tested app-server response, so
  TokenGauge shows Codex `Context unavailable` and `cost unknown` rather than
  fabricating them.
- Anthropic does not publish a public tokenizer for current Claude models.
  TokenGauge does not display token counts and does not reconstruct them from
  logs; the native percentages and cost it shows come from the agent's own
  statusLine/stats-cache surfaces and are labeled `proxy_reported` (never
  `exact`).
- Cost is shown as `cost unknown` whenever the native source does not expose it.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the verification commands and privacy
rules every change must satisfy.

## License

Apache-2.0. See [LICENSE](LICENSE).
