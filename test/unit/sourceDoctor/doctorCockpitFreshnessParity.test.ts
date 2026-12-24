// Pins single-file parity for one writer observation with no stability-gate
// history: the Doctor, the cockpit resolver and the shared classifier must agree
// on the same snapshot at the same instant. Two differences are intentional and
// therefore not compared here: directory-mode Doctor findings use file
// modification time, and the cockpit can show an older retained value as stale
// while the Doctor reports the current observation fresh.
import * as assert from 'node:assert/strict';
import { snapshotToCockpitCandidate } from '../../../src/core/cockpit/ClaudeStatuslineCockpitSource';
import type { CockpitField } from '../../../src/core/cockpit/CockpitState';
import { resolve } from '../../../src/core/cockpit/SourcePriorityResolver';
import {
  classifyWriterFreshness,
  parseWriterTimestamp,
} from '../../../src/core/cockpit/writerTimestampFreshness';
import { checkClaudeNativeSource } from '../../../src/core/sourceDoctor/checkClaudeNativeSource';
import { IdHasher } from '../../../src/security/IdHasher';

type FreshnessClass = 'fresh' | 'stale' | 'unknown';

const NOW = Date.parse('2026-09-03T12:00:00.000Z');
const MINUTE = 60 * 1000;
const hasher = new IdHasher('test-salt-0123456789');

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function snapshotWith(timestamp: string | undefined): Record<string, unknown> {
  return {
    source: 'claude_statusline',
    ...(timestamp !== undefined ? { timestamp } : {}),
    session_id_hash: '7c8f0f43d0f96827',
    workspace_hash: '58844f10d95e5fa7',
    model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8' },
    cost: { total_cost_usd: 12.34 },
    rate_limits: {
      five_hour: { used_percentage: 62, resets_at_iso: '2026-09-03T18:00:00Z' },
      seven_day: { used_percentage: 34, resets_at_iso: '2026-09-08T00:00:00Z' },
    },
  };
}

function doctorClass(timestamp: string | undefined, nowMs: number): FreshnessClass {
  const report = checkClaudeNativeSource({
    visible: true,
    configuredLocation: '/configured/source',
    statsCacheLocation: '/configured/stats',
    readFile: () => JSON.stringify(snapshotWith(timestamp)),
    isDirectory: () => false,
    listDir: () => [],
    join: (...parts: string[]) => parts.join('/'),
    hasher,
    now: () => new Date(nowMs),
    readStatsCacheCandidates: () => [],
    platform: 'linux',
  });
  const ruleIds = report.findings.map((finding) => finding.ruleId);
  if (ruleIds.includes('doctor_claude_snapshot_loaded')) return 'fresh';
  if (ruleIds.includes('doctor_claude_snapshot_stale')) return 'stale';
  if (ruleIds.includes('doctor_claude_snapshot_freshness_unknown')) return 'unknown';
  assert.fail(`no snapshot freshness finding: ${ruleIds.join(', ')}`);
}

function fieldClass(field: CockpitField<unknown>): FreshnessClass {
  assert.equal(field.available, true);
  if (field.reason === undefined) return 'fresh';
  assert.equal(field.reason, 'native_status_stale');
  return field.freshnessMs === undefined ? 'unknown' : 'stale';
}

function resolveAt(timestamp: string | undefined, nowMs: number) {
  const now = () => new Date(nowMs);
  return resolve([snapshotToCockpitCandidate(snapshotWith(timestamp), { hasher, now })], { now });
}

function cockpitClass(timestamp: string | undefined, nowMs: number): FreshnessClass {
  const state = resolveAt(timestamp, nowMs);
  const session = fieldClass(state.session.usedPct);
  assert.equal(fieldClass(state.weekly.usedPct), session);
  return session;
}

function classifierClass(timestamp: string | undefined, nowMs: number): FreshnessClass {
  return classifyWriterFreshness(parseWriterTimestamp(timestamp), nowMs);
}

function assertParity(timestamp: string | undefined, nowMs: number, expected: FreshnessClass) {
  assert.deepEqual(
    {
      doctor: doctorClass(timestamp, nowMs),
      cockpit: cockpitClass(timestamp, nowMs),
      classifier: classifierClass(timestamp, nowMs),
    },
    { doctor: expected, cockpit: expected, classifier: expected },
  );
}

suite('Doctor and cockpit freshness parity: contract rows', () => {
  const rows: readonly (readonly [string, string | undefined, FreshnessClass])[] = [
    ['one minute old', iso(NOW - MINUTE), 'fresh'],
    ['exactly at the freshness limit', iso(NOW - 5 * MINUTE), 'fresh'],
    ['one millisecond past the freshness limit', iso(NOW - 5 * MINUTE - 1), 'stale'],
    ['two hours old', iso(NOW - 120 * MINUTE), 'stale'],
    ['written at the read instant', iso(NOW), 'fresh'],
    ['5 s ahead', iso(NOW + 5000), 'fresh'],
    ['5001 ms ahead', iso(NOW + 5001), 'unknown'],
    ['60 s ahead', iso(NOW + MINUTE), 'unknown'],
    ['far future', '2099-01-01T00:00:00.000Z', 'unknown'],
    ['missing', undefined, 'unknown'],
    ['not a date', 'not-a-date', 'unknown'],
    ['zone-less', '2026-09-03T12:00:00', 'unknown'],
    ['date only', '2026-09-03', 'unknown'],
    ['impossible date', '2026-02-30T12:00:00Z', 'unknown'],
    ['numeric offset one minute old', '2026-09-03T13:59:00+02:00', 'fresh'],
    [
      'microsecond fraction one minute old',
      iso(NOW - MINUTE).replace('.000Z', '.123456Z'),
      'fresh',
    ],
  ];

  for (const [name, timestamp, expected] of rows) {
    test(`Writer timestamp ${name}: every surface reads ${expected}`, () => {
      assertParity(timestamp, NOW, expected);
    });
  }
});

suite('Doctor and cockpit freshness parity: unchanged sample under a skewed clock', () => {
  test('A sample written 10 minutes ahead crosses unknown, fresh and stale together', () => {
    const ts = NOW + 10 * MINUTE;
    const timestamp = iso(ts);
    const instants: readonly (readonly [number, FreshnessClass])[] = [
      [ts - 5001, 'unknown'],
      [ts - 5000, 'fresh'],
      [ts, 'fresh'],
      [ts + 5 * MINUTE, 'fresh'],
      [ts + 5 * MINUTE + 1, 'stale'],
    ];
    for (const [nowMs, expected] of instants) {
      assertParity(timestamp, nowMs, expected);
    }
  });

  test('A backward clock jump reads unknown beyond the tolerance and fresh within it', () => {
    const timestamp = iso(NOW);
    assertParity(timestamp, NOW - 6000, 'unknown');
    assertParity(timestamp, NOW - 5000, 'fresh');
  });
});

suite('Doctor and cockpit freshness parity: documented differences', () => {
  test('Cost tolerates 60 minutes in the cockpit while the Doctor judges limit freshness', () => {
    const timestamp = iso(NOW - 30 * MINUTE);
    const state = resolveAt(timestamp, NOW);

    assert.equal(doctorClass(timestamp, NOW), 'stale');
    assert.equal(fieldClass(state.session.usedPct), 'stale');
    assert.equal(state.cost.available, true);
    assert.equal(state.cost.value, 12.34);
    assert.equal(state.cost.reason, undefined);
  });
});
