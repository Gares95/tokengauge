// Per-session snapshot DIRECTORY mode. One snapshot file
// per Claude Code session gives TokenGauge a real active-session signal — the
// multiple-writers state persists while >=2 sessions are alive (even when both
// are IDLE, which single-file interleave detection can never prove) and clears
// within the active TTL once a session closes. These tests pin the pure reader:
// strict filename pattern, mtime TTL, per-file fail-closed parsing, the
// deterministic conservative merge, and the privacy shape of the merged output.

import * as assert from 'node:assert/strict';
import { createClaudeSnapshotStabilityGate } from '../../../src/cockpit/ClaudeSnapshotStabilityGate';
import { readScannedDirectory } from '../../../src/cockpit/readConfiguredSnapshot';
import { evaluateActiveWriters } from '../../../src/core/cockpit/readSnapshotDirectory';
import { resolve, type SourceCandidate } from '../../../src/core/cockpit/SourcePriorityResolver';
import {
  ACTIVE_WRITER_TTL_MS,
  MAX_ACTIVE_READS,
  SNAPSHOT_FILE_PATTERN,
  scanSnapshotDirectory,
} from '../../../src/core/cockpit/scanSnapshotDirectory';
import { IdHasher } from '../../../src/security/IdHasher';

const NOW = new Date('2026-07-04T12:00:00.000Z');
const NOW_MS = NOW.getTime();
const hasher = new IdHasher('test-salt-0123456789');

const WS = 'aaaaaaaaaaaaaaaa';
const S1 = '1111111111111111';
const S2 = '2222222222222222';

// A valid per-session snapshot body (same strict schema as single-file mode).
function snapshotBody(over: {
  sessionHash: string;
  usedPct?: number;
  resetsAtIso?: string;
  model?: string;
  costUsd?: number;
  contextUsedPct?: number;
  omitRateLimits?: boolean;
}): string {
  return JSON.stringify({
    source: 'claude_statusline',
    timestamp: NOW.toISOString(),
    session_id_hash: over.sessionHash,
    workspace_hash: WS,
    model: { id: over.model ?? 'claude-fable-5' },
    ...(over.costUsd !== undefined ? { cost: { total_cost_usd: over.costUsd } } : {}),
    ...(over.omitRateLimits
      ? {}
      : {
          rate_limits: {
            five_hour: {
              used_percentage: over.usedPct ?? 50,
              resets_at_iso: over.resetsAtIso ?? '2026-07-04T15:00:00.000Z',
            },
          },
        }),
    ...(over.contextUsedPct !== undefined
      ? { context_window: { used_percentage: over.contextUsedPct } }
      : {}),
  });
}

function fileName(sessionHash: string): string {
  return `${WS}-${sessionHash}.json`;
}

async function read(
  files: Array<{ name: string; mtimeMs: number; body?: string }>,
  nowMs = NOW_MS,
  onRead?: () => void,
) {
  let index = 0;
  const scan = await scanSnapshotDirectory(
    {
      monotonicNow: () => 0,
      openDirectory: async () => ({
        read: async () => files[index++] ?? null,
        close: async () => {},
      }),
      inspect: async (name) => {
        const file = files.find((item) => item.name === name);
        assert.ok(file);
        return { mtimeMs: file.mtimeMs, dev: 1n, ino: 2n };
      },
    },
    nowMs,
  );
  return readScannedDirectory(
    scan,
    async ({ name }) => {
      onRead?.();
      return files.find((file) => file.name === name)?.body;
    },
    hasher,
    nowMs,
  );
}

suite('ReadSnapshotDirectory — active-writer detection', () => {
  test('Two RECENT per-session snapshots → multi-writer, no interleaving required', async () => {
    // Both sessions idle-but-open: each file was refreshed recently; there is
    // no write alternation at all. The state must still be multi-writer.
    const out = await read([
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 10_000,
        body: snapshotBody({ sessionHash: S1, usedPct: 80 }),
      },
      {
        name: fileName(S2),
        mtimeMs: NOW_MS - 20_000,
        body: snapshotBody({ sessionHash: S2, usedPct: 60 }),
      },
    ]);
    assert.equal(out.status, 'snapshot_dir_multi_writer');
    assert.equal(out.activeWriters, 2);
    assert.equal(out.candidate?.unavailableReason, 'snapshot_writer_collision');
    // Conservative account-level 5h: MAX across the active writers.
    assert.equal(out.candidate?.session?.usedPct, 80);
  });

  test('One recent writer + one EXPIRED writer → Live single-session view', async () => {
    const out = await read([
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 5_000,
        body: snapshotBody({
          sessionHash: S1,
          usedPct: 42,
          model: 'claude-fable-5',
          costUsd: 1.5,
          contextUsedPct: 30,
        }),
      },
      {
        name: fileName(S2),
        mtimeMs: NOW_MS - (ACTIVE_WRITER_TTL_MS + 5_000),
        body: snapshotBody({ sessionHash: S2, usedPct: 99 }),
      },
    ]);
    assert.equal(out.status, 'snapshot_dir_loaded');
    assert.equal(out.activeWriters, 1);
    assert.equal(out.candidate?.unavailableReason, undefined);
    // The expired writer's higher value does NOT bleed into the live view; the
    // session-specific fields are the single live session's own.
    assert.equal(out.candidate?.session?.usedPct, 42);
    assert.equal(out.candidate?.model, 'claude-fable-5');
    assert.equal(out.candidate?.cost, 1.5);
    assert.equal(out.candidate?.context?.usedPct, 30);
  });

  test('Prune-on-tick: the SAME files read after the TTL passes drop the departed writer', async () => {
    const files = [
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 5_000,
        body: snapshotBody({ sessionHash: S1, usedPct: 70 }),
      },
      {
        name: fileName(S2),
        mtimeMs: NOW_MS - 15_000,
        body: snapshotBody({ sessionHash: S2, usedPct: 60 }),
      },
    ];
    // Both active now → multi-writer.
    assert.equal((await read(files)).status, 'snapshot_dir_multi_writer');
    // Session 2 closes (its file stops refreshing). Any tick after the TTL —
    // a scheduled poll OR a manual Refresh — prunes it immediately: the
    // evaluation is stateless over mtimes, no second quiet period exists.
    const later = NOW_MS + ACTIVE_WRITER_TTL_MS + 1_000;
    const refreshed = await read(
      [
        { ...files[0], mtimeMs: later - 5_000 } as (typeof files)[number],
        files[1] as (typeof files)[number],
      ],
      later,
    );
    assert.equal(refreshed.status, 'snapshot_dir_loaded');
    assert.equal(refreshed.activeWriters, 1);
    assert.equal(refreshed.candidate?.unavailableReason, undefined);
  });

  test('Multi-writer merge MUTES the session-specific fields and carries no identity', async () => {
    const out = await read([
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 5_000,
        body: snapshotBody({
          sessionHash: S1,
          usedPct: 80,
          model: 'claude-fable-5',
          costUsd: 9.99,
          contextUsedPct: 70,
        }),
      },
      {
        name: fileName(S2),
        mtimeMs: NOW_MS - 6_000,
        body: snapshotBody({
          sessionHash: S2,
          usedPct: 60,
          model: 'claude-opus-4-8',
          costUsd: 1.11,
          contextUsedPct: 10,
        }),
      },
    ]);
    const c = out.candidate;
    assert.ok(c);
    // Session-specific fields belong to no one session → omitted entirely.
    assert.equal(c?.model, undefined);
    assert.equal(c?.scope.model, undefined);
    assert.equal(c?.cost, undefined);
    assert.equal(c?.context, undefined);
    // No identity hashes on the merged candidate (privacy + no false identity).
    assert.equal(c?.sessionHash, undefined);
    assert.equal(c?.workspaceHash, undefined);
  });

  test('The newest reset window wins the merge (a stale pre-reset cache never masks it)', async () => {
    const out = await read([
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 5_000,
        body: snapshotBody({
          sessionHash: S1,
          usedPct: 12,
          resetsAtIso: '2026-07-04T17:00:00.000Z',
        }),
      },
      {
        name: fileName(S2),
        mtimeMs: NOW_MS - 6_000,
        // Older window with a scarier number — must not win.
        body: snapshotBody({
          sessionHash: S2,
          usedPct: 96,
          resetsAtIso: '2026-07-04T12:30:00.000Z',
        }),
      },
    ]);
    assert.equal(out.candidate?.session?.usedPct, 12);
    assert.equal(out.candidate?.session?.resetsAt, '2026-07-04T17:00:00.000Z');
  });

  test('Only strict hash-pattern names are read; other files are ignored unread', async () => {
    let reads = 0;
    const files = [
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 5_000,
        body: snapshotBody({ sessionHash: S1, usedPct: 44 }),
      },
      { name: 'notes.txt', mtimeMs: NOW_MS - 1_000, body: 'raw /home/user/path secrets' },
      { name: `${WS}-${S2}.json.tmp`, mtimeMs: NOW_MS - 1_000, body: 'torn' },
      { name: 'UPPER-CASE.JSON', mtimeMs: NOW_MS - 1_000, body: '{}' },
    ];
    const out = await read(files, NOW_MS, () => {
      reads++;
    });
    assert.equal(out.status, 'snapshot_dir_loaded');
    assert.equal(reads, 1, 'exactly one pattern-matching file may be read');
  });

  test('A torn/unparseable file fails closed for that file only (transient, no flap to error)', async () => {
    const out = await read([
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 5_000,
        body: snapshotBody({ sessionHash: S1, usedPct: 44, model: 'claude-fable-5' }),
      },
      { name: fileName(S2), mtimeMs: NOW_MS - 5_000, body: '{ torn mid-rename' },
    ]);
    // The torn file contributes no value and does not break the healthy one,
    // but its fresh mtime proves a second session is writing: the state stays
    // multi-writer (session-specific fields muted), never a lone Live session.
    assert.equal(out.status, 'snapshot_dir_multi_writer');
    assert.equal(out.activeWriters, 2);
    assert.equal(out.candidate?.unavailableReason, 'snapshot_writer_collision');
    assert.equal(out.candidate?.session?.usedPct, 44);
    assert.equal(out.candidate?.model, undefined);
  });

  test('A single active pre-first-response session reads as missing_rate_limits', async () => {
    const out = await read([
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 5_000,
        body: snapshotBody({ sessionHash: S1, omitRateLimits: true }),
      },
    ]);
    assert.equal(out.status, 'snapshot_dir_missing_rate_limits');
    assert.equal(out.activeWriters, 1);
    assert.equal(out.candidate?.unavailableReason, 'statusline_snapshot_missing_rate_limits');
  });

  test('All files expired → no active writer; unreadable directory → unreadable', async () => {
    const expired = await read([
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - (ACTIVE_WRITER_TTL_MS + 60_000),
        body: snapshotBody({ sessionHash: S1 }),
      },
    ]);
    assert.equal(expired.status, 'snapshot_dir_no_active_writer');
    assert.equal(expired.candidate, undefined);

    const unreadable = await scanSnapshotDirectory(
      {
        monotonicNow: () => 0,
        openDirectory: async () => {
          throw new Error('EACCES');
        },
        inspect: async () => undefined,
      },
      NOW_MS,
    );
    assert.equal(unreadable.status, 'snapshot_dir_unreadable');
  });

  // Regression: the merged multi-writer candidate was stamped with the READ
  // time, so samples whose writer timestamps were long past rendered fresh and
  // high-confidence once two of them were merged, while either one alone
  // rendered stale. A merge must never be fresher than its oldest input.
  test('The merged multi-writer value is never fresher than its oldest sample', async () => {
    const aged = (minutes: number) => new Date(NOW_MS - minutes * 60_000).toISOString();
    const withTimestamp = (sessionHash: string, usedPct: number, ts: string) =>
      JSON.stringify({ ...JSON.parse(snapshotBody({ sessionHash, usedPct })), timestamp: ts });
    const files = [
      { name: fileName(S1), mtimeMs: NOW_MS - 5_000, body: withTimestamp(S1, 40, aged(20)) },
      { name: fileName(S2), mtimeMs: NOW_MS - 6_000, body: withTimestamp(S2, 50, aged(12)) },
    ];
    const single = await read(files.slice(0, 1));
    const merged = await read(files);
    assert.equal(merged.status, 'snapshot_dir_multi_writer');
    assert.equal(merged.candidate?.producedAtMs, NOW_MS - 20 * 60_000);

    const ctx = { now: () => NOW };
    const singleState = resolve([single.candidate as SourceCandidate], ctx);
    const mergedState = resolve([merged.candidate as SourceCandidate], ctx);
    assert.equal(singleState.session.usedPct.reason, 'native_status_stale');
    assert.equal(mergedState.session.usedPct.reason, 'native_status_stale');
    assert.equal(mergedState.session.usedPct.confidence, 'low');
  });

  test('Fresh writers merge to a fresh value (normal multi-session operation unchanged)', async () => {
    const out = await read([
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 5_000,
        body: snapshotBody({ sessionHash: S1, usedPct: 40 }),
      },
      {
        name: fileName(S2),
        mtimeMs: NOW_MS - 6_000,
        body: snapshotBody({ sessionHash: S2, usedPct: 50 }),
      },
    ]);
    const state = resolve([out.candidate as SourceCandidate], { now: () => NOW });
    assert.equal(state.session.usedPct.reason, undefined);
    assert.equal(state.session.usedPct.value, 50);
  });

  // A merge must never present unknown evidence as fresh: one contributing
  // writer whose freshness cannot be established makes the whole merge unknown.
  function bodyWithTimestamp(
    over: Parameters<typeof snapshotBody>[0],
    timestamp: string | undefined,
  ): string {
    const body = JSON.parse(snapshotBody(over)) as Record<string, unknown>;
    if (timestamp === undefined) {
      delete body.timestamp;
    } else {
      body.timestamp = timestamp;
    }
    return JSON.stringify(body);
  }

  function assertUnknownMerge(out: Awaited<ReturnType<typeof read>>): void {
    assert.equal(out.status, 'snapshot_dir_multi_writer');
    const merged = out.candidate as SourceCandidate;
    assert.equal('producedAtMs' in merged, false);
    assert.equal(merged.unavailableReason, 'snapshot_writer_collision');
    const field = resolve([merged], { now: () => NOW }).session.usedPct;
    assert.equal(field.available, true);
    assert.equal(field.reason, 'native_status_stale');
    assert.equal(field.confidence, 'low');
    assert.equal(field.freshnessMs, undefined);
  }

  test('A merge with any input of unknown freshness is unknown and degraded', async () => {
    const tenMinutesAhead = new Date(NOW_MS + 10 * 60_000).toISOString();
    for (const s2Timestamp of [undefined, tenMinutesAhead]) {
      const out = await read([
        {
          name: fileName(S1),
          mtimeMs: NOW_MS - 5_000,
          body: snapshotBody({ sessionHash: S1, usedPct: 40 }),
        },
        {
          name: fileName(S2),
          mtimeMs: NOW_MS - 6_000,
          body: bodyWithTimestamp({ sessionHash: S2, usedPct: 50 }, s2Timestamp),
        },
      ]);
      assertUnknownMerge(out);
      assert.equal(out.candidate?.session?.usedPct, 50);
    }
  });

  test('Inputs at most 5 s ahead keep their own timestamps in the merge', async () => {
    const out = await read([
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 5_000,
        body: bodyWithTimestamp(
          { sessionHash: S1, usedPct: 40 },
          new Date(NOW_MS + 3_000).toISOString(),
        ),
      },
      {
        name: fileName(S2),
        mtimeMs: NOW_MS - 6_000,
        body: bodyWithTimestamp(
          { sessionHash: S2, usedPct: 50 },
          new Date(NOW_MS + 4_000).toISOString(),
        ),
      },
    ]);
    assert.equal(out.status, 'snapshot_dir_multi_writer');
    assert.equal(out.candidate?.producedAtMs, NOW_MS + 3_000);
    const field = resolve([out.candidate as SourceCandidate], { now: () => NOW }).session.usedPct;
    assert.equal(field.reason, undefined);
    assert.equal(field.value, 50);
  });

  test('A valueless active writer without a timestamp also makes the merge unknown', async () => {
    const out = await read([
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 5_000,
        body: snapshotBody({ sessionHash: S1, usedPct: 40 }),
      },
      {
        name: fileName(S2),
        mtimeMs: NOW_MS - 6_000,
        body: bodyWithTimestamp({ sessionHash: S2, omitRateLimits: true }, undefined),
      },
    ]);
    assert.equal(out.activeWriters, 2);
    assertUnknownMerge(out);
    assert.equal(out.candidate?.session?.usedPct, 40);
  });

  test('A merge made unknown by one writer leaves stats-cache freshness untouched', async () => {
    const out = await read([
      {
        name: fileName(S1),
        mtimeMs: NOW_MS - 5_000,
        body: snapshotBody({ sessionHash: S1, usedPct: 40 }),
      },
      {
        name: fileName(S2),
        mtimeMs: NOW_MS - 6_000,
        body: bodyWithTimestamp({ sessionHash: S2, usedPct: 50 }, undefined),
      },
    ]);
    assertUnknownMerge(out);
    const statsCache: SourceCandidate = {
      sourceTier: 'stats_cache_snapshot',
      producedAtMs: NOW_MS,
      scope: { provider: 'anthropic', agent: 'claude-code' },
      cost: 3.14,
      model: 'claude-fable-5',
    };
    const statsCacheBefore = structuredClone(statsCache);
    const ctx = { now: () => NOW };
    const together = resolve([out.candidate as SourceCandidate, statsCache], ctx);
    const alone = resolve([statsCache], ctx);
    assert.deepEqual(together.cost, alone.cost);
    assert.deepEqual(together.model, alone.model);
    assert.equal(together.cost.value, 3.14);
    assert.equal(together.cost.sourceTier, 'stats_cache_snapshot');
    assert.equal(together.cost.reason, undefined);
    assert.equal(together.model.value, 'claude-fable-5');
    assert.equal(together.model.reason, undefined);
    assert.deepEqual(statsCache, statsCacheBefore);
  });

  test('Exposes the documented TTL, cap, and strict filename pattern', async () => {
    assert.equal(ACTIVE_WRITER_TTL_MS, 90_000);
    assert.equal(MAX_ACTIVE_READS, 32);
    assert.ok(SNAPSHOT_FILE_PATTERN.test('aaaaaaaaaaaaaaaa-1111111111111111.json'));
    assert.ok(!SNAPSHOT_FILE_PATTERN.test('anything-else.json'));
    assert.ok(!SNAPSHOT_FILE_PATTERN.test('aaaaaaaaaaaaaaaa-1111111111111111.json.tmp'));
    assert.ok(!SNAPSHOT_FILE_PATTERN.test('/etc/aaaaaaaaaaaaaaaa-1111111111111111.json'));
  });
});

// End-to-end with the stability gate: the merged multi-writer candidate keeps
// its collision state across quiet ticks (no interleaving anywhere), and the
// transition back to a single writer is one-stage Live.
suite('ReadSnapshotDirectory — idle multi-session persistence through the gate', () => {
  test('Idle-but-open sessions stay in the multi-writer state across many ticks', async () => {
    let t = NOW_MS;
    const gate = createClaudeSnapshotStabilityGate({ now: () => new Date(t) });
    for (let i = 0; i < 10; i += 1) {
      const tick = await read(
        [
          {
            name: fileName(S1),
            mtimeMs: t - 8_000,
            body: snapshotBody({ sessionHash: S1, usedPct: 80 }),
          },
          {
            name: fileName(S2),
            mtimeMs: t - 9_000,
            body: snapshotBody({ sessionHash: S2, usedPct: 60 }),
          },
        ],
        t,
      );
      assert.ok(tick.candidate);
      const out = gate.step([tick.candidate as NonNullable<typeof tick.candidate>]);
      const claude = out.find((c) => c.scope.agent === 'claude-code');
      assert.equal(
        claude?.unavailableReason,
        'snapshot_writer_collision',
        `tick ${i}: idle open sessions must keep the multi-writer state`,
      );
      assert.equal(claude?.session?.usedPct, 80, 'conservative value never alternates');
      t += 10_000;
    }
  });

  test('After the second session closes, the first post-TTL tick is fully Live (one stage)', async () => {
    let t = NOW_MS;
    const gate = createClaudeSnapshotStabilityGate({ now: () => new Date(t) });
    const closedAt = t;
    // Two active writers → collision.
    const multi = await read(
      [
        {
          name: fileName(S1),
          mtimeMs: t - 5_000,
          body: snapshotBody({ sessionHash: S1, usedPct: 80 }),
        },
        {
          name: fileName(S2),
          mtimeMs: t - 5_000,
          body: snapshotBody({ sessionHash: S2, usedPct: 60 }),
        },
      ],
      t,
    );
    gate.step([multi.candidate as NonNullable<typeof multi.candidate>]);

    // Session 2 closed at t; after the TTL its file is stale and the next tick
    // emits the surviving session's own view — Live immediately (the collision
    // reason is latch-exempt in the gate).
    t = closedAt + ACTIVE_WRITER_TTL_MS + 10_000;
    const single = await read(
      [
        {
          name: fileName(S1),
          mtimeMs: t - 5_000,
          body: snapshotBody({ sessionHash: S1, usedPct: 81, model: 'claude-fable-5' }),
        },
        {
          name: fileName(S2),
          mtimeMs: closedAt - 5_000,
          body: snapshotBody({ sessionHash: S2, usedPct: 60 }),
        },
      ],
      t,
    );
    assert.equal(single.status, 'snapshot_dir_loaded');
    const out = gate.step([single.candidate as NonNullable<typeof single.candidate>]);
    const claude = out.find((c) => c.scope.agent === 'claude-code');
    assert.equal(claude?.unavailableReason, undefined, 'one-stage recovery to Live');
    assert.equal(claude?.session?.usedPct, 81);
    assert.equal(claude?.model, 'claude-fable-5', 'session-specific fields return');
  });
  // Regression: a file whose mtime is inside the TTL proves its session is
  // writing, even on a tick where its body cannot be used (a non-atomic writer
  // caught mid-write, a transient lock or permission error, a file removed
  // between listing and reading, a rejected payload). Dropping it from the
  // writer count flipped two live sessions to a single "Live" session for that
  // tick, un-muting the OTHER session's model/cost/context, then flipped back.
  for (const [kind, s2Body] of [
    ['unreadable (EACCES / vanished)', undefined],
    ['torn mid-write', '{ "source": "claude_statusline", "mod'],
    ['rejected payload', JSON.stringify({ model: { id: 'x' }, cwd: '/raw/path' })],
  ] as const) {
    test(`An active session whose file is ${kind} for one tick keeps the multi-writer state`, async () => {
      let t = NOW_MS;
      const gate = createClaudeSnapshotStabilityGate({ now: () => new Date(t) });
      const s1 = (at: number) => ({
        name: fileName(S1),
        mtimeMs: at - 4_000,
        body: snapshotBody({ sessionHash: S1, usedPct: 70, model: 'model-s1', costUsd: 3 }),
      });
      const s2Good = (at: number) => ({
        name: fileName(S2),
        mtimeMs: at - 2_000,
        body: snapshotBody({ sessionHash: S2, usedPct: 80, model: 'model-s2', costUsd: 7 }),
      });
      const ticks = [
        [s1(t), s2Good(t)],
        [s1(t + 10_000), { ...s2Good(t + 10_000), body: s2Body }],
        [s1(t + 20_000), s2Good(t + 20_000)],
      ];
      for (const [i, files] of ticks.entries()) {
        const tick = await read(
          files as Array<{ name: string; mtimeMs: number; body?: string }>,
          t,
        );
        assert.equal(tick.status, 'snapshot_dir_multi_writer', `tick ${i} status`);
        assert.equal(tick.activeWriters, 2, `tick ${i} counts both live sessions`);
        const out = gate.step(tick.candidate ? [tick.candidate] : []);
        const claude = out.find((c) => c.scope.agent === 'claude-code');
        assert.equal(claude?.unavailableReason, 'snapshot_writer_collision', `tick ${i} label`);
        assert.equal(claude?.model, undefined, `tick ${i}: no session's model is shown`);
        assert.equal(claude?.cost, undefined, `tick ${i}: no session's cost is shown`);
        assert.equal(claude?.session?.usedPct, 80, `tick ${i}: conservative value holds`);
        t += 10_000;
      }
    });
  }

  test('A lone active file that fails to parse still offers no value (no invented writer)', async () => {
    const out = evaluateActiveWriters(['{ torn'], hasher, NOW_MS);
    assert.equal(out.status, 'snapshot_dir_no_active_writer');
    assert.equal(out.candidate, undefined);
    assert.equal(out.activeWriters, 0);
    assert.equal(out.presence, 1);
  });
});
