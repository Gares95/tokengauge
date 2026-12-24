// `tokenGauge.setupClaudeStatusline` — the one-command Claude setup.
//
// It removes the error-prone parts of the statusLine setup: creating the writer
// script by hand (shell-specific, the largest source of setup failures),
// syntax-checking it, and pointing TokenGauge at the snapshot in the settings
// scope that actually applies to this window.
//
// HARD CONSTRAINT: it MUST NOT write `~/.claude/settings.json`. Editing the
// user's agent config is a promise TokenGauge makes in the README and enforces
// via tools/check-release-docs.mjs (`automatic-claude-settings-edit`). This
// command writes OUR files and OUR setting, then SHOWS the exact line for the
// user to paste themselves. Writing a file is not configuring the agent; keep
// that line sharp.
//
// It also does NOT read `~/.claude/settings.json`, not even to detect an
// existing statusLine. The user opens that file to paste, so they see any
// existing entry themselves, and TokenGauge's read surface stays unchanged.
//
// The only tokenGauge setting it writes is the PER-MACHINE snapshot path, and
// only in USER scope; it never writes the shared statuslineSnapshotPath, so an
// existing value keeps its meaning. It never flips a privacy toggle; the Codex
// probe stays off unless the user enables it. It never writes Workspace scope:
// that lands in the project's
// shared .vscode/settings.json, which may be under version control, and the value
// is a machine-specific absolute path that would be wrong for everyone else.
//
// Every side effect is an INJECTED seam so this module stays clean against
// tools/check-no-stray-ui-surfaces.mjs and unit-testable without booting VS Code.

import {
  type PathInspection,
  resolveClaudeSnapshotPathSetting,
} from '../config/claudeSnapshotPathSetting';

export const SETUP_CLAUDE_STATUSLINE_COMMAND = 'tokenGauge.setupClaudeStatusline' as const;

// The one key setup writes. Typed as a literal so no caller can pass the
// shared key.
export const SNAPSHOT_PATH_SETTING = 'claude.statuslineSnapshotPathPerMachine' as const;

// Where the writer and its snapshot live. These match the README defaults so a
// user who followed the manual steps and a user who ran this command end up with
// the same layout.
export const WRITER_DIR_SEGMENTS = ['.tokengauge', 'claude'] as const;
export const WRITER_FILENAME = 'claude-statusline-writer.mjs' as const;
export const SNAPSHOT_FILENAME = 'statusline-snapshot.json' as const;

// The command writes User scope. The value is a machine-specific absolute path,
// so Workspace scope would place it in the project's shared, committable
// .vscode/settings.json, where an absolute home path is wrong on every other
// machine. 'workspace' remains in the type because a caller may still need to
// report it; the command never selects it itself.
export type SettingsScope = 'user' | 'workspace';

export interface SnapshotPathInspections {
  readonly shared: PathInspection | undefined;
  readonly perMachine: PathInspection | undefined;
}

export interface SetupClaudeStatuslineDeps {
  readonly homeDir: () => string;
  readonly join: (...parts: string[]) => string;
  // The canonical writer, shipped into dist/ at build time. Read, never
  // reconstructed: there is exactly one writer body in this project.
  readonly readCanonicalWriter: () => Promise<string>;
  readonly ensureDir: (dir: string) => Promise<void>;
  readonly writeFile: (file: string, contents: string) => Promise<void>;
  // Syntax-checks the file with VS Code's built-in Node runtime; resolves false
  // when that check cannot run or the file does not parse. It says nothing about
  // the `node` Claude Code's shell will find. Never surfaces raw stderr.
  readonly syntaxCheck: (file: string) => Promise<boolean>;
  // Writes ONLY tokenGauge.claude.statuslineSnapshotPathPerMachine, never the
  // shared tokenGauge.claude.statuslineSnapshotPath.
  readonly writeSnapshotPathSetting: (
    setting: typeof SNAPSHOT_PATH_SETTING,
    value: string,
    scope: SettingsScope,
  ) => Promise<void>;
  // Both snapshot-path settings as VS Code's inspect() reports them, read
  // before the write. Used only to add closed notes to the report; no previous
  // value is ever printed.
  readonly inspectSnapshotPathSettings: () => SnapshotPathInspections;
  // Always User. For the per-machine key VS Code stores a User write in this
  // machine's settings: local User in a local window, this remote's settings in
  // a Remote/WSL/Dev Container window.
  readonly targetScope: () => SettingsScope;
  readonly remoteName: () => string | undefined;
  readonly renderReport: (markdown: string) => Promise<void>;
  readonly showInfo: (message: string) => void;
  readonly showError: (message: string) => void;
}

export interface SetupClaudeStatuslineResult {
  readonly status: 'completed' | 'failed';
  readonly wroteWriter: boolean;
  readonly syntaxOk: boolean;
  readonly wroteSetting: boolean;
  readonly scope: SettingsScope;
}

const MACHINE_SETTINGS =
  "this machine's settings (User settings in a local window, or this remote's settings in a WSL, Remote-SSH or Dev Container window)";

// The exact JSON the user pastes. Windows paths are written with forward
// slashes, which is valid in JSON and avoids escaping mistakes. Each path is
// also quoted inside the command so home directories with spaces still work.
export function statusLineCommandJson(writerPath: string, snapshotPath: string): string {
  const w = writerPath.replace(/\\/g, '/');
  const s = snapshotPath.replace(/\\/g, '/');
  const command = `node ${JSON.stringify(w)} --file ${JSON.stringify(s)}`;
  return `{
  "statusLine": {
    "type": "command",
    "command": ${JSON.stringify(command)}
  }
}`;
}

function report(input: {
  readonly writerPath: string;
  readonly snapshotPath: string;
  readonly syntaxOk: boolean;
  readonly wroteSetting: boolean;
  readonly remote: string | undefined;
  readonly notes: readonly string[];
}): string {
  const { writerPath, snapshotPath, syntaxOk, wroteSetting, remote, notes } = input;
  return [
    '# TokenGauge: Claude statusLine setup',
    '',
    '## Done for you',
    '',
    `- Wrote the statusLine writer to \`${writerPath}\`.`,
    syntaxOk
      ? "- Checked the writer's syntax with VS Code's built-in Node runtime. Claude Code runs the writer with the `node` its own shell finds, so make sure `node --version` works where you run Claude Code."
      : "- Could not check the writer's syntax with VS Code's built-in Node runtime. The writer was still written; check it before relying on the card.",
    wroteSetting
      ? `- Set \`tokenGauge.claude.statuslineSnapshotPathPerMachine\` to \`${snapshotPath}\` in ${MACHINE_SETTINGS}.`
      : `- Could not save \`tokenGauge.claude.statuslineSnapshotPathPerMachine\`. Set it manually to \`${snapshotPath}\` in ${MACHINE_SETTINGS} before expecting the Claude card to read this snapshot.`,
    ...notes.map((note) => `- ${note}`),
    ...(remote !== undefined
      ? [
          '',
          `> **This is a ${remote} window.** VS Code keeps this per-machine setting in this remote's settings, so local windows and other remotes keep their own values.`,
        ]
      : []),
    '',
    '## One step left, for you to do',
    '',
    'TokenGauge does not edit your Claude config. Add this to `~/.claude/settings.json`',
    'yourself, merging it with what is already there:',
    '',
    '```json',
    statusLineCommandJson(writerPath, snapshotPath),
    '```',
    '',
    '**If that file already has a `statusLine`**, you are about to replace it. Keep a',
    'copy first if you want it back. Prefer to keep your own status line as well? The',
    'README shows a wrapper that runs the writer and then prints your own line.',
    '',
    'Do not run bare `/statusline`: Claude Code may treat it as a request to generate',
    'a different status line and overwrite the command above.',
    '',
    '## Then',
    '',
    'Start or resume a Claude Code session **in a terminal** (statusLine does not run',
    'in the Claude Code panel) and send one message. The card fills in once Claude',
    'Code reports rate limits, which needs a Claude.ai Pro or Max session and the',
    "session's first response. Your Claude status line will also start showing your",
    'account windows, for example `32% 5h · 12% wk`.',
    '',
    'Nothing happened? Run **TokenGauge: Cockpit Diagnostics**.',
  ].join('\n');
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

// Closed sentences only: none prints a previous value or any path other than
// the new one.
function settingNotes(
  before: SnapshotPathInspections,
  snapshotPath: string,
  wroteSetting: boolean,
): string[] {
  const notes: string[] = [];
  const previous = before.perMachine?.globalValue;
  if (wroteSetting && nonEmptyString(previous) && previous !== snapshotPath) {
    notes.push("Replaced this machine's previous per-machine value.");
  }
  const after = resolveClaudeSnapshotPathSetting(before.shared, {
    ...before.perMachine,
    globalValue: snapshotPath,
  });
  if (after.level === 'workspace' || after.level === 'workspaceFolder') {
    notes.push(
      'A Workspace or Folder setting for the snapshot path takes precedence in this window, so the Claude card keeps using it. Change or remove it there to use this path.',
    );
  }
  if (nonEmptyString(before.shared?.globalValue)) {
    const unchanged =
      'Your existing `tokenGauge.claude.statuslineSnapshotPath` value was left unchanged.';
    notes.push(
      wroteSetting && after.level === 'global' && after.key === 'perMachine'
        ? `${unchanged} In this window the per-machine value now takes precedence over it at the User or Remote level; a Workspace or Folder value of either setting still takes precedence over both. To go back to the shared value, clear \`tokenGauge.claude.statuslineSnapshotPathPerMachine\` in this machine's settings. TokenGauge never removes or migrates either value.`
        : unchanged,
    );
  }
  return notes;
}

export async function runSetupClaudeStatusline(
  deps: SetupClaudeStatuslineDeps,
): Promise<SetupClaudeStatuslineResult> {
  const scope = deps.targetScope();
  const dir = deps.join(deps.homeDir(), ...WRITER_DIR_SEGMENTS);
  const writerPath = deps.join(dir, WRITER_FILENAME);
  const snapshotPath = deps.join(dir, SNAPSHOT_FILENAME);

  let source: string;
  try {
    source = await deps.readCanonicalWriter();
  } catch {
    deps.showError('TokenGauge could not read its bundled statusLine writer.');
    return { status: 'failed', wroteWriter: false, syntaxOk: false, wroteSetting: false, scope };
  }

  try {
    await deps.ensureDir(dir);
    await deps.writeFile(writerPath, source);
  } catch {
    // No raw path in the notification: the report carries it, the toast does not.
    deps.showError('TokenGauge could not write the statusLine writer to your home directory.');
    return { status: 'failed', wroteWriter: false, syntaxOk: false, wroteSetting: false, scope };
  }

  // A failed syntax check is reported, not fatal: the writer is already on disk.
  const syntaxOk = await deps.syntaxCheck(writerPath).catch(() => false);

  let before: SnapshotPathInspections;
  try {
    before = deps.inspectSnapshotPathSettings();
  } catch {
    before = { shared: undefined, perMachine: undefined };
  }

  let wroteSetting = false;
  try {
    await deps.writeSnapshotPathSetting(SNAPSHOT_PATH_SETTING, snapshotPath, scope);
    wroteSetting = true;
  } catch {
    deps.showError('TokenGauge wrote the writer but could not save the snapshot path setting.');
  }

  await deps.renderReport(
    report({
      writerPath,
      snapshotPath,
      syntaxOk,
      wroteSetting,
      remote: deps.remoteName(),
      notes: settingNotes(before, snapshotPath, wroteSetting),
    }),
  );
  deps.showInfo('Writer created. One line left to paste into your Claude settings.');

  return { status: 'completed', wroteWriter: true, syntaxOk, wroteSetting, scope };
}
