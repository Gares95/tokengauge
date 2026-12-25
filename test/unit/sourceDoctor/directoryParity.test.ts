import * as assert from 'node:assert/strict';
import { createClaudeSnapshotStabilityGate } from '../../../src/cockpit/ClaudeSnapshotStabilityGate';
import { buildGaugeCardViewModels } from '../../../src/cockpit/GaugeCardViewModel';
import { gatherNativeCockpitCandidates } from '../../../src/cockpit/gatherNativeCockpitCandidates';
import { readScannedDirectory } from '../../../src/cockpit/readConfiguredSnapshot';
import { OVERSIZE, readSnapshotBody, type SnapshotBody } from '../../../src/cockpit/snapshotDisk';
import { SNAPSHOT_INCOMPLETE_REASONS } from '../../../src/core/cockpit/CockpitState';
import type { SnapshotObservation } from '../../../src/core/cockpit/readSnapshotDirectory';
import { resolve } from '../../../src/core/cockpit/SourcePriorityResolver';
import { checkClaudeNativeSource } from '../../../src/core/sourceDoctor/checkClaudeNativeSource';
import { IdHasher } from '../../../src/security/IdHasher';

const hasher = new IdHasher('test-salt-0123456789');
const time = Date.parse('2026-07-04T12:00:00Z');
const now = () => new Date(time);
const path = '/private/writers';
const writer = (timestamp?: string) =>
  JSON.stringify({
    timestamp,
    model: { id: 'claude-fable-5' },
    rate_limits: { five_hour: { used_percentage: 64 }, seven_day: { used_percentage: 30 } },
  });

async function observation(bodies: SnapshotBody[]) {
  return readScannedDirectory(
    {
      status: 'complete',
      historical: 989,
      futureDated: 1,
      active: bodies.map((_, i) => ({
        name: 'abcdef01-0000000' + i + '.json',
        dev: 1n,
        ino: BigInt(i),
        mtimeMs: time,
      })),
    },
    async (entry) => bodies[Number(entry.ino)],
    hasher,
    time,
  );
}

async function compare(input: SnapshotObservation) {
  const logged: string[] = [];
  const candidates = await gatherNativeCockpitCandidates({
    statuslineSnapshotPath: path,
    statsCachePath: '/none',
    now,
    hasher,
    readSnapshot: async () => input,
    readStatsCache: () => [],
    codexVisible: false,
    codexProbeEnabled: false,
    diagnostics: { record: (entry) => logged.push(entry.status) },
  });
  const doctor = checkClaudeNativeSource({
    configuredLocation: path,
    visible: true,
    now,
    platform: 'linux',
    observation: input,
  });
  assert.deepEqual(logged, [input.status]);
  assert.doesNotMatch(JSON.stringify({ doctor, logged }), /private|abcdef01|989|claude-fable/);
  const finding = doctor.findings[0];
  const fact = (name: string) => finding.facts?.find((f) => f.name === name)?.value;
  return { candidates, finding, fact };
}

suite('Snapshot directory cockpit and Source Doctor parity', () => {
  const valid = writer(now().toISOString());
  for (const [stamp, expected, cause] of [
    [undefined, 'unknown', 'missing or invalid'],
    ['bad-time', 'unknown', 'missing or invalid'],
    [new Date(time + 5001).toISOString(), 'unknown', 'ahead of local clock'],
    [new Date(time + 5000).toISOString(), 'fresh', undefined],
    [new Date(time - 300000).toISOString(), 'fresh', undefined],
    [new Date(time - 300001).toISOString(), 'stale', undefined],
  ] as const) {
    test('Every contributing writer determines freshness ' + String(stamp), async () => {
      for (const files of [[writer(stamp)], [valid, writer(stamp)], [writer(stamp), valid]]) {
        const { candidates, finding, fact } = await compare(await observation(files));
        const limit = resolve(candidates, { now }).session.usedPct;
        assert.equal(limit.available, true);
        assert.equal(
          limit.freshnessMs === undefined
            ? 'unknown'
            : limit.reason === 'native_status_stale'
              ? 'stale'
              : 'fresh',
          expected,
        );
        assert.equal(fact('snapshot freshness'), expected);
        assert.equal(fact('writer timestamp'), cause);
        assert.equal(fact('historical files'), '257–1024');
        assert.equal(fact('active writers'), files.length === 1 ? '1' : '2–32');
        assert.equal(
          finding.severity,
          expected === 'fresh' && files.length === 1 ? 'ok' : 'warning',
        );
      }
    });
  }

  test('Unusable writers, empty directories, missing windows and oversized files remain distinct', async () => {
    for (const invalid of ['{', undefined, '{"cwd":"private"}']) {
      const { finding, candidates, fact } = await compare(await observation([valid, invalid]));
      assert.equal(finding.ruleId, 'doctor_claude_snapshot_directory_multi_writer');
      assert.equal(candidates[0].unavailableReason, 'snapshot_writer_collision');
      assert.equal(candidates[0].model, undefined);
      assert.equal(fact('active writers'), '2–32');
      assert.equal(
        (await compare(await observation([invalid]))).finding.ruleId,
        'doctor_claude_snapshot_directory_unusable',
      );
    }
    assert.equal(
      (await compare(await observation([]))).finding.ruleId,
      'doctor_claude_snapshot_directory_no_active_writer',
    );
    assert.equal(
      (await compare(await observation([JSON.stringify({ model: { id: 'claude-fable-5' } })])))
        .finding.ruleId,
      'doctor_claude_snapshot_directory_missing_rate_limits',
    );
    const over = await compare(await observation([valid, OVERSIZE]));
    assert.equal(over.fact('active writers'), '2–32');
    assert.equal(over.finding.ruleId, 'doctor_claude_snapshot_too_large');
    assert.equal(over.candidates[0].session, undefined);
    assert.equal(
      (await compare({ mode: 'file', status: 'snapshot_too_large' })).finding.ruleId,
      over.finding.ruleId,
    );
  });

  test('Denied and vanished files retain presence after activity is established', async () => {
    for (const code of ['EACCES', 'ENOENT']) {
      const result = await readScannedDirectory(
        {
          status: 'complete',
          historical: 0,
          futureDated: 0,
          active: [1n, 2n].map((ino) => ({ name: 'synthetic', dev: 1n, ino, mtimeMs: time })),
        },
        async (file) =>
          file.ino === 1n
            ? valid
            : readSnapshotBody('synthetic', file, async () => {
                throw Object.assign(new Error(), { code });
              }),
        hasher,
        time,
      );
      const { finding, fact, candidates } = await compare(result);
      assert.equal(finding.ruleId, 'doctor_claude_snapshot_directory_multi_writer');
      assert.equal(fact('active writers'), '2–32');
      assert.equal(candidates[0].model, undefined);
    }
  });

  test('All incomplete outcomes are actionable and cannot refresh a retained value', async () => {
    const initial = await compare(await observation([valid]));
    for (const status of SNAPSHOT_INCOMPLETE_REASONS) {
      const { candidates, finding } = await compare({ mode: 'directory', status });
      assert.equal(
        finding.ruleId,
        status === 'snapshot_too_large'
          ? 'doctor_claude_snapshot_too_large'
          : status.replace('snapshot_dir_', 'doctor_claude_snapshot_directory_'),
      );
      assert.ok(finding.action);
      const gate = createClaudeSnapshotStabilityGate({ now });
      const card = () =>
        buildGaugeCardViewModels({
          candidates: gate.step(candidates),
          configuredAgents: ['claude-code'],
          now,
        })[0];
      const first = card();
      assert.equal(first.reason, status);
      assert.equal(first.session.usedPct, undefined);
      gate.step(initial.candidates);
      const retained = card();
      assert.equal(retained.reason, status);
      assert.equal(retained.session.usedPct, 64);
      assert.equal(retained.weekly.usedPct, 30);
      assert.notEqual(retained.freshness, 'fresh');
      assert.equal(retained.model, undefined);
      assert.equal(retained.context.reason, status);
      assert.equal(retained.costReason, status);
    }
  });
});
