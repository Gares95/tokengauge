import * as assert from 'node:assert/strict';
import { createCodexProbeAttemptRecorder } from '../../../src/adapters/codex/CodexProbeAttemptRecorder';
import { buildNativeSourceDoctorReport } from '../../../src/core/sourceDoctor/NativeSourceDoctor';
import { IdHasher } from '../../../src/security/IdHasher';

const hasher = new IdHasher('test-salt-0123456789');

// The attempt record before any probe ran, as the extension holds it at activation.
const neverRun = () =>
  createCodexProbeAttemptRecorder({ now: () => new Date('2026-09-03T12:00:00.000Z') }).snapshot();

suite('Native Source Doctor — report builder', () => {
  test('Builds a provider-neutral report with host scope and both providers', () => {
    const report = buildNativeSourceDoctorReport({
      generatedAtMs: Date.parse('2026-09-03T12:00:00.000Z'),
      remoteLabel: 'wsl',
      claudeSnapshotScope: 'workspaceFolder',
      claudeSnapshotPathSetting: 'shared',
      codexProbeScope: 'workspace',
      claude: {
        visible: true,
        configuredLocation: '',
        statsCacheLocation: undefined,
        readFile: () => {
          throw new Error('not used');
        },
        isDirectory: () => false,
        listDir: () => [],
        join: (...parts: string[]) => parts.join('/'),
        hasher,
        now: () => new Date('2026-09-03T12:00:00.000Z'),
        platform: 'linux',
      },
      codex: {
        visible: true,
        configuredProbeEnabled: false,
        effectiveProbeEnabled: false,
        effectiveScope: 'workspace',
        codexValuePublished: false,
        attempt: neverRun(),
      },
    });

    assert.equal(report.host.remoteKind, 'remote');
    assert.equal(report.host.remoteLabel, 'wsl');
    assert.equal(report.host.claudeSnapshotScope, 'workspaceFolder');
    assert.equal(report.host.codexProbeScope, 'workspace');
    assert.deepEqual(
      report.providers.map((provider) => provider.provider),
      ['claude', 'codex'],
    );
  });
});

suite('Native Source Doctor — host report builder', () => {
  const baseDeps = () => ({
    snapshot: () => ({
      'tokenGauge.display.cards.claude.visible': false,
      'tokenGauge.display.cards.codex.visible': true,
      'tokenGauge.providers.codex.nativeStatusProbe': true,
      'tokenGauge.claude.statuslineSnapshotPath': '/raw/private/snapshot.json',
    }),
    getInstallSalt: async () => 'test-salt-0123456789',
    remoteName: () => undefined,
    inspectClaudeSnapshotScope: () => undefined,
    inspectClaudeSnapshotPerMachineScope: () => undefined,
    inspectCodexProbeScope: () => undefined,
    codexProbeState: () => ({ attempt: neverRun(), valuePublished: false }),
    now: () => new Date('2026-09-03T12:00:00.000Z'),
    homedir: () => '/home/private-user',
    join: (...parts: string[]) => parts.join('/'),
    readFile: () => {
      throw new Error('claude hidden: must not read');
    },
    isDirectory: () => false,
    listDir: () => [],
    fileMtimeMs: () => undefined,
    isFile: () => false,
    readStatsCacheCandidates: () => [],
    platform: 'linux' as const,
  });

  test('Builds the production report with both providers and no raw snapshot path read', async () => {
    const { buildNativeSourceDoctorReportFromHost } = await import(
      '../../../src/commands/nativeSourceDoctorReportBuilder.js'
    );
    const report = await buildNativeSourceDoctorReportFromHost(baseDeps());

    assert.equal(report.host.remoteKind, 'local');
    assert.equal(report.host.claudeSnapshotScope, 'default');
    assert.equal(report.host.codexProbeScope, 'default');
    assert.deepEqual(
      report.providers.map((provider) => provider.provider),
      ['claude', 'codex'],
    );
    assert.equal(JSON.stringify(report).includes('/raw/private'), false);
  });

  test('Reports effective local user, workspace, and workspace-folder scopes', async () => {
    const { buildNativeSourceDoctorReportFromHost } = await import(
      '../../../src/commands/nativeSourceDoctorReportBuilder.js'
    );
    for (const [claudeInspection, codexInspection, expected] of [
      [{ globalValue: '/snapshot.json' }, { globalValue: true }, 'user'],
      [{ workspaceValue: '/snapshot.json' }, { workspaceValue: true }, 'workspace'],
      [
        { workspaceFolderValue: '/snapshot.json' },
        { workspaceFolderValue: true },
        'workspaceFolder',
      ],
    ] as const) {
      const report = await buildNativeSourceDoctorReportFromHost({
        ...baseDeps(),
        inspectClaudeSnapshotScope: () => claudeInspection,
        inspectCodexProbeScope: () => codexInspection,
      });
      assert.equal(report.host.claudeSnapshotScope, expected);
      assert.equal(report.host.codexProbeScope, expected);
    }
  });

  test('With no current cockpit loop the Codex retention finding describes that loop, not the session', async () => {
    const { buildNativeSourceDoctorReportFromHost } = await import(
      '../../../src/commands/nativeSourceDoctorReportBuilder.js'
    );
    const report = await buildNativeSourceDoctorReportFromHost(baseDeps());
    const codex = report.providers.find((provider) => provider.provider === 'codex');
    const finding = codex?.findings.find(
      (candidate) => candidate.ruleId === 'doctor_codex_probe_not_started',
    );
    assert.ok(finding !== undefined, 'no doctor_codex_probe_not_started finding');
    assert.equal(finding.severity, 'info');
    assert.match(finding.message, /no cockpit loop is running right now/);
    assert.equal(/extension-host session|in this session/i.test(JSON.stringify(report)), false);
  });

  test('Combines remote host label with sanitized effective scopes', async () => {
    const { buildNativeSourceDoctorReportFromHost } = await import(
      '../../../src/commands/nativeSourceDoctorReportBuilder.js'
    );
    const report = await buildNativeSourceDoctorReportFromHost({
      ...baseDeps(),
      remoteName: () => 'ssh-remote',
      inspectClaudeSnapshotScope: () => ({ workspaceValue: '/private/workspace/snapshot.json' }),
      inspectCodexProbeScope: () => ({ globalValue: true }),
    });

    assert.equal(report.host.remoteKind, 'remote');
    assert.equal(report.host.remoteLabel, 'ssh-remote');
    assert.equal(report.host.claudeSnapshotScope, 'workspace');
    assert.equal(report.host.codexProbeScope, 'userOrRemote');
    assert.equal(JSON.stringify(report).includes('/private/workspace'), false);
  });

  // VS Code's public inspect() cannot tell local User from Remote for a
  // window-scoped key, but a machine-overridable value at the user level in a
  // remote window can only be the Remote value.
  test('Labels the Claude snapshot scope truthfully in local and remote windows', async () => {
    const { buildNativeSourceDoctorReportFromHost } = await import(
      '../../../src/commands/nativeSourceDoctorReportBuilder.js'
    );
    const cases = [
      [undefined, { globalValue: '/s.json' }, undefined, 'user', 'shared'],
      [undefined, undefined, { globalValue: '/m.json' }, 'user', 'perMachine'],
      ['wsl', { globalValue: '/s.json' }, undefined, 'userOrRemote', 'shared'],
      ['wsl', undefined, { globalValue: '/m.json' }, 'remote', 'perMachine'],
      ['wsl', { globalValue: '/s.json' }, { globalValue: '/m.json' }, 'remote', 'perMachine'],
      ['wsl', { workspaceValue: '/s.json' }, { globalValue: '/m.json' }, 'workspace', 'shared'],
      ['wsl', { workspaceFolderValue: '/s.json' }, undefined, 'workspaceFolder', 'shared'],
      ['wsl', undefined, { workspaceValue: '/m.json' }, 'workspace', 'perMachine'],
      ['wsl', undefined, undefined, 'default', 'none'],
      [undefined, { defaultValue: '' }, { defaultValue: '' }, 'default', 'none'],
    ] as const;
    for (const [remote, shared, perMachine, scope, setting] of cases) {
      const report = await buildNativeSourceDoctorReportFromHost({
        ...baseDeps(),
        remoteName: () => remote,
        inspectClaudeSnapshotScope: () => shared,
        inspectClaudeSnapshotPerMachineScope: () => perMachine,
      });
      const label = `${String(remote)} ${JSON.stringify(shared)} ${JSON.stringify(perMachine)}`;
      assert.equal(report.host.claudeSnapshotScope, scope, label);
      assert.equal(report.host.claudeSnapshotPathSetting, setting, label);
      assert.equal(/\/[sm]\.json/.test(JSON.stringify(report)), false, label);
    }
  });

  test('Labels a user-level Codex probe value in a remote window user or remote', async () => {
    const { buildNativeSourceDoctorReportFromHost } = await import(
      '../../../src/commands/nativeSourceDoctorReportBuilder.js'
    );
    const report = await buildNativeSourceDoctorReportFromHost({
      ...baseDeps(),
      remoteName: () => 'wsl',
      inspectCodexProbeScope: () => ({ globalValue: true }),
    });
    assert.equal(report.host.codexProbeScope, 'userOrRemote');
    const codex = report.providers.find((provider) => provider.provider === 'codex');
    const scopes = (codex?.findings ?? []).flatMap((finding) =>
      (finding.facts ?? []).filter((fact) => fact.name === 'effective scope'),
    );
    assert.ok(scopes.length > 0, 'no effective scope fact');
    for (const fact of scopes) assert.equal(fact.value, 'userOrRemote');
  });
});
