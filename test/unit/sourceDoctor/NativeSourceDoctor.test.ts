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
    assert.equal(report.host.codexProbeScope, 'user');
    assert.equal(JSON.stringify(report).includes('/private/workspace'), false);
  });
});
