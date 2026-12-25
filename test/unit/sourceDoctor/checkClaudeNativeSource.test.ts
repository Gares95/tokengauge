import * as assert from 'node:assert/strict';
import { readStatuslineSnapshotCandidate } from '../../../src/core/cockpit/readStatuslineSnapshot';
import {
  FRESHNESS_LIMIT_MS,
  type SourceCandidate,
} from '../../../src/core/cockpit/SourcePriorityResolver';
import { parseWriterTimestamp } from '../../../src/core/cockpit/writerTimestampFreshness';
import {
  checkClaudeNativeSource,
  otherSystemPathForm,
} from '../../../src/core/sourceDoctor/checkClaudeNativeSource';
import { renderNativeSourceDoctorReport } from '../../../src/core/sourceDoctor/renderNativeSourceDoctorReport';
import { IdHasher } from '../../../src/security/IdHasher';

const NOW = new Date('2026-09-03T12:00:00.000Z');
const hasher = new IdHasher('test-salt-0123456789');

const VALID_SNAPSHOT = {
  source: 'claude_statusline',
  timestamp: NOW.toISOString(),
  session_id_hash: '7c8f0f43d0f96827',
  workspace_hash: '58844f10d95e5fa7',
  model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8' },
  cost: { total_cost_usd: 12.34 },
  rate_limits: {
    five_hour: { used_percentage: 62, resets_at_iso: '2026-09-03T17:00:00Z' },
    seven_day: { used_percentage: 34, resets_at_iso: '2026-09-08T00:00:00Z' },
  },
};

function baseInput(
  overrides: Partial<Parameters<typeof checkClaudeNativeSource>[0]> & {
    readFile?: () => string;
  } = {},
) {
  const { readFile = () => JSON.stringify(VALID_SNAPSHOT), ...args } = overrides;
  const path = args.configuredLocation ?? '/configured/source';
  return {
    visible: true,
    configuredLocation: path,
    statsCacheLocation: '/configured/stats',
    observation:
      args.observation ??
      (path && args.visible !== false
        ? {
            mode: 'file' as const,
            ...readStatuslineSnapshotCandidate(path, { readFile, hasher, now: () => NOW }),
          }
        : undefined),
    now: () => NOW,
    readStatsCacheCandidates: () => [],
    platform: 'linux',
    ...args,
  } satisfies Parameters<typeof checkClaudeNativeSource>[0];
}

function ruleIds(report: ReturnType<typeof checkClaudeNativeSource>): string[] {
  return report.findings.map((finding) => finding.ruleId);
}

suite('Native Source Doctor — Claude checks', () => {
  test('Hidden Claude card performs no snapshot or stats-cache reads', () => {
    let reads = 0;
    let statsReads = 0;
    const report = checkClaudeNativeSource(
      baseInput({
        visible: false,
        readFile: () => {
          reads += 1;
          throw new Error('must not read');
        },
        readStatsCacheCandidates: () => {
          statsReads += 1;
          return [];
        },
      }),
    );

    assert.equal(report.visible, false);
    assert.deepEqual(ruleIds(report), ['doctor_claude_card_hidden']);
    assert.equal(reads, 0);
    assert.equal(statsReads, 0);
  });

  test('Missing configured snapshot reports a setup warning without fabricating data', () => {
    const report = checkClaudeNativeSource(baseInput({ configuredLocation: '' }));

    assert.deepEqual(ruleIds(report), [
      'doctor_claude_snapshot_not_configured',
      'doctor_claude_stats_cache_unavailable',
    ]);
    assert.equal(report.findings[0]?.severity, 'warning');
  });

  test('Readable single-file snapshot reports recognized short and weekly windows', () => {
    const report = checkClaudeNativeSource(baseInput());
    const loaded = report.findings.find(
      (finding) => finding.ruleId === 'doctor_claude_snapshot_loaded',
    );

    assert.ok(loaded);
    assert.equal(loaded.severity, 'ok');
    assert.deepEqual(
      loaded.facts?.find((fact) => fact.name === 'recognized windows')?.value,
      'short, weekly',
    );
  });

  test('Readable single-file snapshot with a fresh writer timestamp reports OK freshness', () => {
    const report = checkClaudeNativeSource(baseInput());
    const loaded = report.findings.find(
      (finding) => finding.ruleId === 'doctor_claude_snapshot_loaded',
    );

    assert.ok(loaded);
    assert.equal(loaded.severity, 'ok');
    assert.deepEqual(
      loaded.facts?.find((fact) => fact.name === 'snapshot freshness')?.value,
      'fresh',
    );
  });

  test('Readable single-file snapshot with a stale writer timestamp reports warning freshness', () => {
    const staleTimestamp = new Date(NOW.getTime() - 6 * 60 * 1000).toISOString();
    const report = checkClaudeNativeSource(
      baseInput({
        readFile: () => JSON.stringify({ ...VALID_SNAPSHOT, timestamp: staleTimestamp }),
      }),
    );
    const stale = report.findings.find(
      (finding) => finding.ruleId === 'doctor_claude_snapshot_stale',
    );

    assert.ok(stale);
    assert.equal(stale.severity, 'warning');
    assert.match(stale.action ?? '', /statusLine writer/i);
  });

  for (const [name, timestamp, expectedCause] of [
    ['missing', undefined, 'missing or invalid'],
    ['invalid', 'not-a-date', 'missing or invalid'],
    ['zone-less', '2026-09-03T12:00:00', 'missing or invalid'],
    ['impossible date', '2026-02-30T12:00:00Z', 'missing or invalid'],
    ['future', new Date(NOW.getTime() + 60_000).toISOString(), 'ahead of local clock'],
    ['just beyond tolerance', new Date(NOW.getTime() + 5001).toISOString(), 'ahead of local clock'],
    ['far future', '2099-01-01T00:00:00.000Z', 'ahead of local clock'],
  ] as const) {
    test(`Readable single-file snapshot with ${name} writer timestamp reports unknown freshness`, () => {
      const snapshot = { ...VALID_SNAPSHOT } as Record<string, unknown>;
      if (timestamp === undefined) {
        delete snapshot.timestamp;
      } else {
        snapshot.timestamp = timestamp;
      }
      const report = checkClaudeNativeSource(
        baseInput({ readFile: () => JSON.stringify(snapshot) }),
      );
      const unknown = report.findings.find(
        (finding) => finding.ruleId === 'doctor_claude_snapshot_freshness_unknown',
      );

      assert.ok(unknown);
      assert.equal(unknown.severity, 'warning');
      assert.equal(
        unknown.facts?.find((fact) => fact.name === 'writer timestamp')?.value,
        expectedCause,
      );
      const serialized = JSON.stringify(unknown);
      assert.equal(serialized.includes(String(timestamp)), false);
      const epochMs = parseWriterTimestamp(timestamp);
      if (epochMs !== undefined) {
        assert.equal(serialized.includes(String(epochMs)), false);
      }
      assert.equal(serialized.includes('/configured/source'), false);
    });
  }

  test('A writer timestamp at most 5 s ahead reads fresh, like the cockpit', () => {
    const timestamp = new Date(NOW.getTime() + 5000).toISOString();
    const report = checkClaudeNativeSource(
      baseInput({ readFile: () => JSON.stringify({ ...VALID_SNAPSHOT, timestamp }) }),
    );
    const loaded = report.findings.find(
      (finding) => finding.ruleId === 'doctor_claude_snapshot_loaded',
    );

    assert.ok(loaded);
    assert.equal(loaded.facts?.find((fact) => fact.name === 'snapshot freshness')?.value, 'fresh');
    assert.equal(
      loaded.facts?.some((fact) => fact.name === 'writer timestamp'),
      false,
    );
  });

  test('The freshness limit boundary matches the cockpit', () => {
    const atLimit = new Date(NOW.getTime() - FRESHNESS_LIMIT_MS).toISOString();
    const pastLimit = new Date(NOW.getTime() - FRESHNESS_LIMIT_MS - 1).toISOString();
    const loadedReport = checkClaudeNativeSource(
      baseInput({
        readFile: () => JSON.stringify({ ...VALID_SNAPSHOT, timestamp: atLimit }),
      }),
    );
    const staleReport = checkClaudeNativeSource(
      baseInput({
        readFile: () => JSON.stringify({ ...VALID_SNAPSHOT, timestamp: pastLimit }),
      }),
    );
    const loaded = loadedReport.findings.find(
      (finding) => finding.ruleId === 'doctor_claude_snapshot_loaded',
    );
    const stale = staleReport.findings.find(
      (finding) => finding.ruleId === 'doctor_claude_snapshot_stale',
    );

    assert.equal(FRESHNESS_LIMIT_MS, 5 * 60 * 1000);
    assert.ok(loaded);
    assert.ok(stale);
    for (const finding of [loaded, stale]) {
      assert.equal(
        finding.facts?.some((fact) => fact.name === 'writer timestamp'),
        false,
      );
    }
  });

  test('Empty, overlong or non-string timestamps are rejected snapshots, not unknown freshness', () => {
    for (const timestamp of ['', 'x'.repeat(65), 1781179200000]) {
      const report = checkClaudeNativeSource(
        baseInput({ readFile: () => JSON.stringify({ ...VALID_SNAPSHOT, timestamp }) }),
      );
      const rejected = report.findings.find(
        (finding) => finding.ruleId === 'doctor_claude_snapshot_parse_failed',
      );

      assert.ok(rejected, `timestamp ${JSON.stringify(timestamp)}`);
      assert.equal(rejected.severity, 'blocked');
      assert.equal(ruleIds(report).includes('doctor_claude_snapshot_freshness_unknown'), false);
      assert.equal(
        rejected.facts?.some((fact) => fact.name === 'writer timestamp'),
        false,
      );
    }
  });

  test('Snapshot without rate-limit windows remains incomplete, not zero or unlimited', () => {
    const report = checkClaudeNativeSource(
      baseInput({
        readFile: () =>
          JSON.stringify({
            source: 'claude_statusline',
            session_id_hash: '7c8f0f43d0f96827',
            model: { id: 'claude-opus-4-8' },
          }),
      }),
    );

    const incomplete = report.findings.find(
      (finding) => finding.ruleId === 'doctor_claude_snapshot_missing_rate_limits',
    );
    assert.ok(incomplete);
    assert.equal(incomplete.severity, 'warning');
    assert.deepEqual(
      incomplete.facts?.find((fact) => fact.name === 'recognized windows')?.value,
      'none',
    );
  });

  test('Directory mode distinguishes no active writer from a bad snapshot source', () => {
    const report = checkClaudeNativeSource(
      baseInput({
        observation: {
          mode: 'directory',
          status: 'snapshot_dir_no_active_writer',
          presence: 0,
          activeWriters: 0,
        },
      }),
    );

    assert.ok(ruleIds(report).includes('doctor_claude_snapshot_directory_no_active_writer'));
    assert.equal(
      report.findings.find(
        (finding) => finding.ruleId === 'doctor_claude_snapshot_directory_no_active_writer',
      )?.severity,
      'warning',
    );
  });

  test('Stats-cache availability is reported as optional cost/model detail', () => {
    const statsCandidate: SourceCandidate = {
      sourceTier: 'stats_cache_snapshot',
      producedAtMs: NOW.getTime(),
      scope: { provider: 'anthropic', agent: 'claude-code', model: 'claude-opus-4-8' },
      confidence: 'medium',
      model: 'claude-opus-4-8',
      cost: 1.23,
    };
    const report = checkClaudeNativeSource(
      baseInput({ readStatsCacheCandidates: () => [statsCandidate] }),
    );

    const stats = report.findings.find(
      (finding) => finding.ruleId === 'doctor_claude_stats_cache_loaded',
    );
    assert.ok(stats);
    assert.equal(stats.severity, 'ok');
    assert.deepEqual(stats.facts?.find((fact) => fact.name === 'candidate count')?.value, 1);
  });
});

type FormCase = readonly [string, NodeJS.Platform, 'windows' | 'posix' | undefined];

suite('Native Source Doctor — Claude path from another operating system', () => {
  const missing = () => {
    throw new Error('ENOENT');
  };

  test('Recognizes only forms that cannot be a local path on this host', () => {
    const cases: readonly FormCase[] = [
      ['C:\\Users\\dev\\snapshot.json', 'linux', 'windows'],
      ['c:/Users/dev/snapshot.json', 'linux', 'windows'],
      ['  C:/Users/dev/snapshot.json  ', 'darwin', 'windows'],
      ['\\\\server\\share\\snapshot.json', 'linux', 'windows'],
      ['\\\\wsl.localhost\\Ubuntu\\home\\dev\\snapshot.json', 'darwin', 'windows'],
      ['/home/dev/snapshot.json', 'linux', undefined],
      ['/mnt/c/Users/dev/snapshot.json', 'linux', undefined],
      ['//server/share/snapshot.json', 'linux', undefined],
      ['~/snapshot.json', 'linux', undefined],
      ['relative/snapshot.json', 'darwin', undefined],
      ['C:', 'linux', undefined],
      ['C:snapshot.json', 'linux', undefined],
      ['/home/dev/snapshot.json', 'win32', 'posix'],
      ['  /home/dev/snapshot.json', 'win32', 'posix'],
      ['//server/share/snapshot.json', 'win32', undefined],
      ['C:\\Users\\dev\\snapshot.json', 'win32', undefined],
      ['C:/Users/dev/snapshot.json', 'win32', undefined],
      ['\\\\server\\share\\snapshot.json', 'win32', undefined],
      ['~/snapshot.json', 'win32', undefined],
      ['relative\\snapshot.json', 'win32', undefined],
    ];
    for (const [path, platform, expected] of cases) {
      assert.equal(otherSystemPathForm(path, platform), expected, `${platform} ${path}`);
    }
  });

  test('A missing snapshot at another system path keeps its rule and adds a closed hint', () => {
    for (const [configuredLocation, platform] of [
      ['C:/Users/dev/.tokengauge/claude/statusline-snapshot.json', 'linux'],
      ['/home/dev/.tokengauge/claude/statusline-snapshot.json', 'win32'],
    ] as const) {
      const report = checkClaudeNativeSource(
        baseInput({ configuredLocation, platform, readFile: missing }),
      );
      const finding = report.findings[0];
      assert.equal(finding?.ruleId, 'doctor_claude_snapshot_missing');
      assert.equal(finding?.severity, 'warning');
      assert.deepEqual(finding?.facts, [
        { name: 'snapshot mode', value: 'single file' },
        { name: 'configured path form', value: 'another operating system' },
      ]);
      assert.match(finding?.action ?? '', /looks like a path for another operating system/);
      assert.match(finding?.action ?? '', /Run Set Up Claude statusLine in this window/);
    }
  });

  test('A missing snapshot at a native or ambiguous path keeps the generic finding', () => {
    for (const [configuredLocation, platform] of [
      ['/home/dev/.tokengauge/claude/statusline-snapshot.json', 'linux'],
      ['C:/Users/dev/.tokengauge/claude/statusline-snapshot.json', 'win32'],
      ['//server/share/statusline-snapshot.json', 'win32'],
    ] as const) {
      const report = checkClaudeNativeSource(
        baseInput({ configuredLocation, platform, readFile: missing }),
      );
      const finding = report.findings[0];
      assert.equal(finding?.ruleId, 'doctor_claude_snapshot_missing');
      assert.deepEqual(finding?.facts, [{ name: 'snapshot mode', value: 'single file' }]);
      assert.doesNotMatch(finding?.action ?? '', /another operating system/);
    }
  });

  test('A readable snapshot is never given the other-system hint', () => {
    const report = checkClaudeNativeSource(
      baseInput({ configuredLocation: '/home/dev/snapshot.json', platform: 'win32' }),
    );
    assert.equal(report.findings[0]?.ruleId, 'doctor_claude_snapshot_loaded');
    assert.ok(!JSON.stringify(report).includes('another operating system'));
  });

  test('The rendered report shows no part of the configured path', () => {
    for (const [configuredLocation, platform, segments] of [
      ['C:\\TgPrivSegOne\\TgPrivSegTwo\\TgPrivSegThree.json', 'linux', ['TgPrivSeg']],
      ['\\\\TgPrivHost\\TgPrivShare\\TgPrivFile.json', 'darwin', ['TgPriv']],
      ['/tgprivsega/tgprivsegb/tgprivsegc.json', 'win32', ['tgprivseg']],
    ] as const) {
      const claude = checkClaudeNativeSource(
        baseInput({ configuredLocation, platform, readFile: missing }),
      );
      const rendered = renderNativeSourceDoctorReport({
        generatedAtMs: NOW.getTime(),
        host: {
          remoteKind: 'local',
          claudeSnapshotScope: 'user',
          claudeSnapshotPathSetting: 'perMachine',
          codexProbeScope: 'default',
        },
        providers: [claude],
      }).body;
      assert.match(rendered, /configured path form: another operating system/);
      for (const segment of segments) {
        assert.ok(!rendered.includes(segment), `${platform}: path segment rendered`);
        assert.ok(!JSON.stringify(claude).includes(segment), `${platform}: path segment in report`);
      }
      assert.ok(!rendered.includes(configuredLocation));
    }
  });
});
