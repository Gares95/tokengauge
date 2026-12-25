// The Set Up Claude statusLine command.
//
// The command exists to remove the error-prone parts of setup, but its HARD
// CONSTRAINT is what these tests mostly pin: it must never write or read the
// user's `~/.claude/settings.json`, and must never flip a privacy toggle. It
// writes OUR writer and OUR snapshot-path setting, then SHOWS the line to paste.

import * as assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  runSetupClaudeStatusline,
  type SettingsScope,
  type SetupClaudeStatuslineDeps,
  statusLineCommandJson,
} from '../../../src/commands/setupClaudeStatusline';
import { findRepoRoot } from '../../_helpers/repoRoot';

interface Recorded {
  readonly dirs: string[];
  readonly writes: Array<{ file: string; contents: string }>;
  readonly settings: Array<{ setting: string; value: string; scope: SettingsScope }>;
  readonly reports: string[];
  readonly infos: string[];
  readonly errors: string[];
  readonly syntaxChecked: string[];
}

const CANONICAL =
  "import { createHash } from 'node:crypto';\n// TOKENGAUGE_STATUSLINE_WRITER_START\n";

function harness(overrides: Partial<SetupClaudeStatuslineDeps> = {}) {
  const rec: Recorded = {
    dirs: [],
    writes: [],
    settings: [],
    reports: [],
    infos: [],
    errors: [],
    syntaxChecked: [],
  };
  const deps: SetupClaudeStatuslineDeps = {
    homeDir: () => '/home/dev',
    join: (...parts) => parts.join('/'),
    readCanonicalWriter: async () => CANONICAL,
    ensureDir: async (dir) => {
      rec.dirs.push(dir);
    },
    writeFile: async (file, contents) => {
      rec.writes.push({ file, contents });
    },
    syntaxCheck: async (file) => {
      rec.syntaxChecked.push(file);
      return true;
    },
    writeSnapshotPathSetting: async (setting, value, scope) => {
      rec.settings.push({ setting, value, scope });
    },
    inspectSnapshotPathSettings: () => ({ shared: undefined, perMachine: undefined }),
    targetScope: () => 'user',
    remoteName: () => undefined,
    renderReport: async (md) => {
      rec.reports.push(md);
    },
    showInfo: (m) => {
      rec.infos.push(m);
    },
    showError: (m) => {
      rec.errors.push(m);
    },
    ...overrides,
  };
  return { deps, rec };
}

function commandFromJson(json: string): string {
  return JSON.parse(json).statusLine.command;
}

suite('Set Up Claude statusLine: the hard constraint', () => {
  // The promise TokenGauge makes in the README and enforces in the release-docs
  // gate. The command's dependency surface has no seam that could write it, and
  // this pins that the module never grows one.
  test('nothing in the command can write the user Claude settings file', async () => {
    const { deps, rec } = harness();
    await runSetupClaudeStatusline(deps);
    const touched = [...rec.dirs, ...rec.writes.map((w) => w.file)];
    for (const path of touched) {
      assert.ok(!path.includes('.claude'), `must not touch the Claude config tree: ${path}`);
    }
    assert.ok(
      touched.every((p) => p.startsWith('/home/dev/.tokengauge')),
      'writes stay inside the TokenGauge directory',
    );
  });

  // .vscode/settings.json is a shared, committable project file. Writing it is the
  // same class of overreach as writing ~/.claude/settings.json.
  test('never writes Workspace scope, in any window, remote or local', async () => {
    for (const remote of [undefined, 'wsl', 'ssh-remote', 'dev-container']) {
      const { deps, rec } = harness({ remoteName: () => remote });
      await runSetupClaudeStatusline(deps);
      assert.equal(rec.settings[0]?.scope, 'user', `remote=${String(remote)}`);
    }
  });

  test('the only setting written is the snapshot path, never a privacy toggle', async () => {
    const { deps, rec } = harness();
    await runSetupClaudeStatusline(deps);
    assert.equal(rec.settings.length, 1);
    assert.equal(rec.settings[0]?.value, '/home/dev/.tokengauge/claude/statusline-snapshot.json');
    const report = rec.reports.join('\n');
    assert.ok(!/nativeStatusProbe/.test(report), 'never nudges the Codex probe toggle');
  });

  test('the report tells the user to paste it themselves, and says we do not', async () => {
    const { deps, rec } = harness();
    await runSetupClaudeStatusline(deps);
    const report = rec.reports.join('\n');
    assert.ok(/does not edit your Claude config/i.test(report), 'states the promise');
    assert.ok(/yourself/i.test(report), 'assigns the step to the user');
    assert.ok(/already has a `statusLine`/i.test(report), 'warns about replacing an existing one');
  });
});

suite('Set Up Claude statusLine: what it does for the user', () => {
  test('writes the canonical writer verbatim, then syntax-checks that same file', async () => {
    const { deps, rec } = harness();
    const result = await runSetupClaudeStatusline(deps);
    assert.equal(rec.writes.length, 1);
    assert.equal(rec.writes[0]?.file, '/home/dev/.tokengauge/claude/claude-statusline-writer.mjs');
    assert.equal(rec.writes[0]?.contents, CANONICAL, 'written byte-for-byte, never regenerated');
    assert.deepEqual(rec.syntaxChecked, [rec.writes[0]?.file]);
    assert.equal(result.status, 'completed');
    assert.equal(result.syntaxOk, true);
  });

  test('the pasteable JSON points node at the writer and --file at the snapshot', () => {
    const json = statusLineCommandJson('/home/dev/.tokengauge/claude/w.mjs', '/home/dev/s.json');
    assert.match(json, /"type": "command"/);
    assert.equal(
      commandFromJson(json),
      'node "/home/dev/.tokengauge/claude/w.mjs" --file "/home/dev/s.json"',
    );
  });

  test('Windows paths are emitted with forward slashes so the JSON needs no escaping', () => {
    const json = statusLineCommandJson('C:\\Users\\dev\\w.mjs', 'C:\\Users\\dev\\s.json');
    const command = commandFromJson(json);
    assert.ok(!command.includes('\\'), `no path backslashes in the command: ${command}`);
    assert.equal(command, 'node "C:/Users/dev/w.mjs" --file "C:/Users/dev/s.json"');
  });

  test('paths with spaces are quoted in the pasteable command', () => {
    const command = commandFromJson(
      statusLineCommandJson(
        'C:\\Users\\Dev User\\.tokengauge\\claude\\writer.mjs',
        'C:\\Users\\Dev User\\.tokengauge\\claude\\snapshot.json',
      ),
    );
    assert.equal(
      command,
      'node "C:/Users/Dev User/.tokengauge/claude/writer.mjs" --file "C:/Users/Dev User/.tokengauge/claude/snapshot.json"',
    );
  });

  test('a local window writes User scope and shows no remote-window note', async () => {
    const { deps, rec } = harness();
    await runSetupClaudeStatusline(deps);
    assert.equal(rec.settings[0]?.scope, 'user');
    assert.ok(!/This is a .* window/.test(rec.reports.join('\n')));
  });

  // REGRESSION: the first version chose Workspace scope in a remote window, which
  // VS Code stores in the project's .vscode/settings.json. That file is shared and
  // may be version-controlled, and the value is a machine-specific absolute path
  // that is wrong on every other machine. A remote window must still write User
  // scope and EXPLAIN itself rather than writing a project file.
  test('a remote window still writes User scope, never the project settings', async () => {
    const { deps, rec } = harness({ remoteName: () => 'wsl' });
    await runSetupClaudeStatusline(deps);
    assert.equal(rec.settings[0]?.scope, 'user', 'never Workspace scope');
    const report = rec.reports.join('\n');
    assert.match(report, /wsl/i, 'names the remote so the choice is explicable');
    assert.match(report, /User/, 'states which scope was written');
    assert.match(
      report,
      /keeps this per-machine setting in this remote's settings/,
      'says where VS Code keeps the value',
    );
    assert.deepEqual(
      rec.settings.map((s) => [s.setting, s.scope]),
      [['claude.statuslineSnapshotPathPerMachine', 'user']],
      'the one write is the per-machine key at User scope, never a project setting',
    );
  });
});

suite('Set Up Claude statusLine: honest failure', () => {
  test('a failed syntax check is reported but does not claim success', async () => {
    const { deps, rec } = harness({ syntaxCheck: async () => false });
    const result = await runSetupClaudeStatusline(deps);
    assert.equal(result.syntaxOk, false);
    assert.equal(result.wroteWriter, true, 'the writer is still on disk');
    const report = rec.reports.join('\n');
    assert.match(
      report,
      /Could not check the writer's syntax with VS Code's built-in Node runtime\. The writer was still written/,
    );
    assert.ok(!report.includes('on this PATH'), 'no PATH claim');
  });

  // The check runs VS Code's bundled runtime, so it proves nothing about the
  // `node` Claude Code's shell will find; the report must not claim it does.
  test('a passed syntax check is described as a syntax check only', async () => {
    const { deps, rec } = harness();
    await runSetupClaudeStatusline(deps);
    const report = rec.reports.join('\n');
    assert.match(
      report,
      /- Checked the writer's syntax with VS Code's built-in Node runtime\. Claude Code runs the writer with the `node` its own shell finds, so make sure `node --version` works where you run Claude Code\./,
    );
    assert.ok(!report.includes('Verified it parses with `node --check`'));
    assert.ok(!report.includes('on this PATH'));
  });

  test('an unwritable home directory fails without claiming the writer exists', async () => {
    const { deps, rec } = harness({
      writeFile: async () => {
        throw new Error('EACCES');
      },
    });
    const result = await runSetupClaudeStatusline(deps);
    assert.equal(result.status, 'failed');
    assert.equal(result.wroteWriter, false);
    assert.equal(rec.settings.length, 0, 'no setting written when the writer failed');
    assert.equal(rec.reports.length, 0, 'no success report');
    assert.equal(rec.errors.length, 1);
  });

  // Raw filesystem errors and paths must not reach a toast.
  test('failure notifications carry no raw path or errno', async () => {
    const { deps, rec } = harness({
      writeFile: async () => {
        throw new Error('EACCES: permission denied, open /home/dev/.tokengauge/x');
      },
    });
    await runSetupClaudeStatusline(deps);
    const text = rec.errors.join('\n');
    assert.ok(!text.includes('/home/dev'), 'no raw path in the notification');
    assert.ok(!/EACCES/.test(text), 'no errno in the notification');
  });

  test('a settings write failure still reports what did succeed', async () => {
    const { deps, rec } = harness({
      writeSnapshotPathSetting: async () => {
        throw new Error('nope');
      },
    });
    const result = await runSetupClaudeStatusline(deps);
    assert.equal(result.wroteWriter, true);
    assert.equal(result.wroteSetting, false);
    assert.equal(rec.reports.length, 1, 'the user still gets the paste instructions');
    const report = rec.reports.join('\n');
    assert.ok(
      !report.includes('Set `tokenGauge.claude.statuslineSnapshotPathPerMachine`'),
      'must not falsely claim the setting was saved',
    );
    assert.match(report, /Could not save `tokenGauge\.claude\.statuslineSnapshotPathPerMachine`/);
    assert.match(report, /Set it manually/);
  });
});

suite('Set Up Claude statusLine: one path per machine', () => {
  const SNAPSHOT = '/home/dev/.tokengauge/claude/statusline-snapshot.json';

  test('every settings write is the per-machine key; the shared key is never written', async () => {
    for (const remote of [undefined, 'wsl', 'ssh-remote', 'dev-container']) {
      const { deps, rec } = harness({ remoteName: () => remote });
      await runSetupClaudeStatusline(deps);
      assert.deepEqual(
        rec.settings,
        [{ setting: 'claude.statuslineSnapshotPathPerMachine', value: SNAPSHOT, scope: 'user' }],
        `remote=${String(remote)}`,
      );
    }
  });

  test('no source file writes the shared snapshot path setting', () => {
    const root = join(findRepoRoot(), 'src');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.tsx?$/.test(name)) files.push(full);
      }
    };
    walk(root);
    assert.ok(files.length > 0);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      assert.ok(
        !/\.update\(\s*['"](?:tokenGauge\.)?claude\.statuslineSnapshotPath['"]/.test(text),
        `writes the shared key: ${file}`,
      );
    }
  });

  test('a remote window names where VS Code keeps the per-machine value', async () => {
    const { deps, rec } = harness({ remoteName: () => 'wsl' });
    await runSetupClaudeStatusline(deps);
    assert.match(
      rec.reports.join('\n'),
      /> \*\*This is a wsl window\.\*\* VS Code keeps this per-machine setting in this remote's settings, so local windows and other remotes keep their own values\./,
    );
  });

  test('replacing a different per-machine value says so without printing it', async () => {
    const { deps, rec } = harness({
      inspectSnapshotPathSettings: () => ({
        shared: undefined,
        perMachine: { globalValue: '/old/private-previous.json' },
      }),
    });
    await runSetupClaudeStatusline(deps);
    const report = rec.reports.join('\n');
    assert.match(report, /Replaced this machine's previous per-machine value\./);
    assert.ok(!report.includes('private-previous'), 'no previous value in the report');
  });

  test('the same per-machine value again is not reported as a replacement', async () => {
    const { deps, rec } = harness({
      inspectSnapshotPathSettings: () => ({
        shared: undefined,
        perMachine: { globalValue: SNAPSHOT },
      }),
    });
    await runSetupClaudeStatusline(deps);
    assert.ok(!/Replaced this machine/.test(rec.reports.join('\n')));
  });

  test('a Workspace or Folder value that keeps winning is reported, never modified', async () => {
    for (const shared of [
      { workspaceValue: '/ws/private-workspace.json' },
      { workspaceFolderValue: '/ws/private-folder.json' },
      { workspaceValue: '' },
    ]) {
      const { deps, rec } = harness({
        inspectSnapshotPathSettings: () => ({ shared, perMachine: undefined }),
      });
      await runSetupClaudeStatusline(deps);
      const report = rec.reports.join('\n');
      assert.match(
        report,
        /A Workspace or Folder setting for the snapshot path takes precedence in this window/,
        JSON.stringify(shared),
      );
      assert.ok(!report.includes('private-'), 'no Workspace value in the report');
      assert.equal(rec.settings.length, 1, 'only the per-machine write');
    }
  });

  test('a per-machine Workspace value also keeps winning over the new User value', async () => {
    const { deps, rec } = harness({
      inspectSnapshotPathSettings: () => ({
        shared: undefined,
        perMachine: { workspaceValue: '/ws/private-machine.json' },
      }),
    });
    await runSetupClaudeStatusline(deps);
    const report = rec.reports.join('\n');
    assert.match(report, /takes precedence in this window/);
    assert.ok(!report.includes('private-machine'));
  });

  test('an existing shared User value is reported unchanged, never printed', async () => {
    const { deps, rec } = harness({
      inspectSnapshotPathSettings: () => ({
        shared: { globalValue: '/home/private-wsl/statusline-snapshot.json' },
        perMachine: undefined,
      }),
    });
    await runSetupClaudeStatusline(deps);
    const report = rec.reports.join('\n');
    assert.match(
      report,
      /Your existing `tokenGauge\.claude\.statuslineSnapshotPath` value was left unchanged\. In this window the per-machine value now takes precedence over it at the User or Remote level; a Workspace or Folder value of either setting still takes precedence over both\./,
    );
    assert.match(
      report,
      /To go back to the shared value, clear `tokenGauge\.claude\.statuslineSnapshotPathPerMachine` in this machine's settings\. TokenGauge never removes or migrates either value\./,
    );
    assert.ok(!report.includes('private-wsl'), 'no previous value in the report');
    assert.ok(!/takes precedence in this window/.test(report), 'a User value does not win');
  });

  test('no notes when neither setting had a value', async () => {
    const { deps, rec } = harness();
    await runSetupClaudeStatusline(deps);
    const report = rec.reports.join('\n');
    assert.ok(!/Replaced this machine|takes precedence in this window|left unchanged/.test(report));
  });
});
