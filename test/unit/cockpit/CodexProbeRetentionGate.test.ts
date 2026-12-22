// the Codex probe valid→degraded RETENTION gate, as a PER-TICK candidate-list
// transform.
//
// CONTRACT (supersedes the earlier step(outcome) gate-only contract): the
// gate runs on EVERY refresh tick via the loop's transformCandidates seam. It
// operates only on the codex slot and passes every other candidate through. After
// a VALID Codex probe, a later miss / no-candidate tick must RETAIN the last-known
// Codex gauges marked degraded — never revert to the not-configured/blocker card.
// Before any valid probe, an empty codex slot (the no-probe poll tick) injects a
// codex_probe_pending honest candidate when the probe is ENABLED, and injects
// NOTHING when disabled (the gatherer's codex_probe_disabled stands). The gate is
// pure + stateful; it carries only the already-sanitized probe candidate fields.

import * as assert from 'node:assert/strict';
import { createCockpitStabilizationPass } from '../../../src/cockpit/CockpitStabilizationPass';
import {
  CODEX_FRESH_GRACE_MS,
  CODEX_FRESH_TTL_MS,
  CODEX_SAMPLE_FRESH_MS,
  type CodexFreshnessTier,
  type CodexProbeRetentionGate,
  type CodexRetentionStepRuleId,
  createCodexProbeRetentionGate,
} from '../../../src/cockpit/CodexProbeRetentionGate';
import { PROBE_MIN_INTERVAL_MS } from '../../../src/cockpit/NativeStatusRefreshLoop';
import type { CockpitFieldReason } from '../../../src/core/cockpit/CockpitState';
import type { SourceCandidate } from '../../../src/core/cockpit/SourcePriorityResolver';

// The instant every fixture starts at; probe evidence is stamped from the test clock.
const START_MS = 1_700_000_000_000;

// A manual clock for the freshness-TTL tests: advance() moves the wall clock; the
// gate reads it via the injected now().
function fakeClock(startMs = START_MS) {
  let ms = startMs;
  return {
    now: (): Date => new Date(ms),
    nowMs: (): number => ms,
    advance: (deltaMs: number): void => {
      ms += deltaMs;
    },
  };
}

// A claude candidate that must always pass through untouched.
function claudeCandidate(): SourceCandidate {
  return {
    sourceTier: 'statusline_snapshot',
    producedAtMs: 0,
    scope: { provider: 'anthropic', agent: 'claude-code' },
    confidence: 'high',
    session: { usedPct: 50 },
  };
}

// A valid codex_status_snapshot candidate (1%/5% etc). Optional resetsAt keys let
// the conservative-window tests model a real reset (a newer resetsAt) vs a stale
// lower in-window reading (same resetsAt).
function validCodex(
  over: {
    sessionPct?: number;
    weeklyPct?: number;
    sessionResetsAt?: string;
    weeklyResetsAt?: string;
    producedAtMs?: number;
  } = {},
): SourceCandidate {
  const sessionPct = over.sessionPct ?? 1;
  const weeklyPct = over.weeklyPct ?? 5;
  return {
    sourceTier: 'codex_status_snapshot',
    producedAtMs: over.producedAtMs ?? START_MS,
    scope: { provider: 'openai', agent: 'codex' },
    confidence: 'medium',
    session: {
      usedPct: sessionPct,
      leftPct: 100 - sessionPct,
      ...(over.sessionResetsAt !== undefined ? { resetsAt: over.sessionResetsAt } : {}),
    },
    weekly: {
      usedPct: weeklyPct,
      leftPct: 100 - weeklyPct,
      ...(over.weeklyResetsAt !== undefined ? { resetsAt: over.weeklyResetsAt } : {}),
    },
    agentVersion: 'codex/0.137.0',
  };
}

function unavailableReasonOf(c: SourceCandidate | undefined): string | undefined {
  return (c as { unavailableReason?: string } | undefined)?.unavailableReason;
}

function codexBlocker(reason: CockpitFieldReason): SourceCandidate {
  return {
    sourceTier: 'unknown',
    producedAtMs: 0,
    scope: { provider: 'openai', agent: 'codex' },
    unavailableReason: reason,
  };
}

function codexOf(list: readonly SourceCandidate[]): SourceCandidate | undefined {
  return list.find((c) => c.scope.agent === 'codex');
}

function enabledGate(): CodexProbeRetentionGate {
  return createCodexProbeRetentionGate({ probeEnabled: true, now: () => new Date(START_MS) });
}

suite('CodexProbeRetentionGate — per-tick list transform', () => {
  test('Passes a non-codex candidate through unchanged', () => {
    const gate = enabledGate();
    const out = gate.step([claudeCandidate()]);
    const claude = out.find((c) => c.scope.agent === 'claude-code');
    assert.ok(claude, 'the claude candidate survives');
    assert.equal(claude?.session?.usedPct, 50);
  });

  // (a) Retention (supersedes the earlier always-degrade behavior): a valid probe
  //     tick then several no-probe poll ticks WITHIN the freshness TTL → the codex
  //     card stays at the retained-FRESH last-known across every no-probe tick (no
  //     fresh↔degraded flicker); NEVER not-configured, NEVER a degraded reason.
  test('(a) valid then several within-TTL no-codex-candidate ticks STAY FRESH (no flicker)', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });

    const first = codexOf(
      gate.step([claudeCandidate(), validCodex({ sessionPct: 1, weeklyPct: 5 })]),
    );
    assert.equal(first?.sourceTier, 'codex_status_snapshot');
    assert.equal(first?.session?.usedPct, 1);
    assert.equal((first as { unavailableReason?: string }).unavailableReason, undefined);

    // Three no-probe poll ticks ~10s apart, all comfortably within the TTL (>60s
    // probe floor) — the candidate list has ONLY the claude card each time.
    for (let i = 0; i < 3; i += 1) {
      clock.advance(10_000);
      const tick = gate.step([claudeCandidate()]);
      const codex = codexOf(tick);
      assert.ok(codex, 'the codex card is injected on a no-probe tick (never absent)');
      assert.equal(codex?.sourceTier, 'codex_status_snapshot', 'retained value kept');
      assert.equal(codex?.session?.usedPct, 1, 'retained 1%');
      assert.equal(codex?.weekly?.usedPct, 5, 'retained 5%');
      assert.equal(
        (codex as { unavailableReason?: string }).unavailableReason,
        undefined,
        'WITHIN TTL the retained value is FRESH — no degraded reason (no flicker)',
      );
    }
  });

  // (a2) The TTL strictly exceeds the 60s probe cadence floor plus
  //      poll jitter so a normal cadence keeps the card continuously fresh.
  test('(a2) CODEX_FRESH_TTL_MS strictly exceeds the 60s probe cadence floor', () => {
    assert.ok(
      CODEX_FRESH_TTL_MS > 60_000,
      `the freshness TTL (${CODEX_FRESH_TTL_MS}) must exceed the 60s probe floor`,
    );
  });

  // (a3) A no-probe poll tick AFTER the TTL → the retained value goes
  //      stale/degraded (codex_probe_stale) — NOT unavailable/no-source, the value
  //      is still kept.
  test('(a3) a no-probe tick after the TTL marks the retained value stale (value kept)', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    gate.step([validCodex({ sessionPct: 7, weeklyPct: 9 })]);

    // Advance beyond the TTL with no probe — the held value is now overdue.
    clock.advance(CODEX_FRESH_TTL_MS + 1);
    const codex = codexOf(gate.step([claudeCandidate()]));
    assert.ok(codex, 'the codex card is still present (never blanks)');
    assert.equal(codex?.sourceTier, 'codex_status_snapshot', 'retained value kept');
    assert.equal(codex?.session?.usedPct, 7, 'value retained even when stale');
    assert.equal(
      (codex as { unavailableReason?: string }).unavailableReason,
      'codex_probe_stale',
      'beyond TTL → stale/degraded, NOT unavailable/no-source',
    );
  });

  // (a4) A within-bound no-probe tick stays
  //      fresh, and a fresh probe RESETS the sample-age window. This makes the
  //      honesty bound CADENCE-COMPATIBLE — aligned with the 120s retention TTL so a
  //      held sample never flaps fresh↔stale across a normal 60s no-probe interval.
  test('(a4) a fresh probe resets the sample-age freshness window', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    gate.step([validCodex({ sessionPct: 1, weeklyPct: 5 })]);

    clock.advance(CODEX_SAMPLE_FRESH_MS - 5_000); // still within the tight bound
    const stillFresh = codexOf(gate.step([claudeCandidate()]));
    assert.equal(
      (stillFresh as { unavailableReason?: string }).unavailableReason,
      undefined,
      'still within the tight sample bound → fresh',
    );

    // A fresh probe re-stamps lastValidAtMs.
    gate.step([validCodex({ sessionPct: 2, weeklyPct: 6, producedAtMs: clock.nowMs() })]);
    clock.advance(CODEX_SAMPLE_FRESH_MS - 5_000); // within the NEW window
    const afterReset = codexOf(gate.step([claudeCandidate()]));
    assert.equal(afterReset?.session?.usedPct, 2, 'recovered value retained');
    assert.equal(
      (afterReset as { unavailableReason?: string }).unavailableReason,
      undefined,
      'a fresh probe resets the sample age — still fresh after the same elapsed time',
    );
  });

  // (b) a later valid probe tick → recovers to fresh native values, no degraded reason.
  test('(b) a later valid probe recovers to fresh native values', () => {
    const gate = enabledGate();
    gate.step([validCodex({ sessionPct: 1, weeklyPct: 5 })]);
    gate.step([claudeCandidate()]); // no-probe tick (retained)
    const recovered = codexOf(gate.step([validCodex({ sessionPct: 3, weeklyPct: 8 })]));
    assert.equal(recovered?.session?.usedPct, 3);
    assert.equal(recovered?.weekly?.usedPct, 8);
    assert.equal((recovered as { unavailableReason?: string }).unavailableReason, undefined);
  });

  // (c) enabled but never valid: a no-codex-candidate tick injects codex_probe_pending
  //     (NOT no_source); a blocker tick passes the exact reason through.
  test('(c) enabled-never-valid: empty codex slot injects codex_probe_pending, not no_source', () => {
    const gate = enabledGate();
    const codex = codexOf(gate.step([claudeCandidate()]));
    assert.ok(codex, 'a codex card is injected so the card never blanks');
    assert.equal(codex?.sourceTier, 'unknown');
    assert.equal(
      (codex as { unavailableReason?: string }).unavailableReason,
      'codex_probe_pending',
      'enabled-never-valid surfaces probe-pending, not no_source',
    );
  });

  test('(c2) enabled-never-valid: a blocker passes the exact reason through, then is re-surfaced on an empty tick', () => {
    const gate = enabledGate();
    const blockerOut = codexOf(gate.step([codexBlocker('codex_native_status_unavailable')]));
    assert.equal(
      (blockerOut as { unavailableReason?: string }).unavailableReason,
      'codex_native_status_unavailable',
    );
    // A later empty tick re-surfaces the last exact unavailable reason, not pending.
    const emptyOut = codexOf(gate.step([claudeCandidate()]));
    assert.equal(
      (emptyOut as { unavailableReason?: string }).unavailableReason,
      'codex_native_status_unavailable',
    );
  });

  // (d) disabled: the gatherer emits codex_probe_disabled every tick → the gate
  //     passes it through and NEVER injects (zero-spawn posture upstream).
  test('(d) disabled: codex_probe_disabled passes through; an empty tick injects NOTHING', () => {
    const gate = createCodexProbeRetentionGate({ probeEnabled: false });
    const out = gate.step([claudeCandidate(), codexBlocker('codex_probe_disabled')]);
    const codex = codexOf(out);
    assert.equal(
      (codex as { unavailableReason?: string }).unavailableReason,
      'codex_probe_disabled',
    );

    // A degenerate empty tick (no codex candidate) while disabled → never fabricate.
    const emptyOut = gate.step([claudeCandidate()]);
    assert.equal(codexOf(emptyOut), undefined, 'disabled gate must never inject a codex card');
  });

  // After a valid result, a blocker tick retains the last-known degraded.
  test('Valid then a blocker tick retains the last-known value, degraded', () => {
    const gate = enabledGate();
    gate.step([validCodex({ sessionPct: 1, weeklyPct: 5 })]);
    const out = codexOf(gate.step([codexBlocker('codex_probe_failed')]));
    assert.equal(out?.sourceTier, 'codex_status_snapshot');
    assert.equal(out?.session?.usedPct, 1);
    assert.equal(out?.weekly?.usedPct, 5);
    assert.equal(
      (out as { unavailableReason?: string }).unavailableReason,
      'codex_probe_temporarily_unavailable',
    );
  });

  // A protocol/parse drift after a valid result retains with the parse reason.
  test('A protocol drift after valid retains with codex_probe_parse_failed_after_valid', () => {
    const gate = enabledGate();
    gate.step([validCodex()]);
    const out = codexOf(gate.step([codexBlocker('codex_protocol_drift')]));
    assert.equal(
      (out as { unavailableReason?: string }).unavailableReason,
      'codex_probe_parse_failed_after_valid',
    );
    assert.equal(out?.session?.usedPct, 1);
  });

  // (f) Privacy: a retained/injected candidate carries only sanitized probe fields.
  test('(f) retained/injected candidates carry only sanitized probe fields', () => {
    const gate = enabledGate();
    gate.step([validCodex()]);
    const retained = codexOf(gate.step([claudeCandidate()]));
    const keys = Object.keys(retained ?? {}).sort();
    for (const forbidden of ['accountId', 'sessionId', 'path', 'cwd', 'home', 'thread']) {
      assert.ok(!keys.includes(forbidden), `retained candidate must not carry ${forbidden}`);
    }
    const serialized = JSON.stringify(retained);
    assert.ok(!/\/home\/|\/Users\//.test(serialized), 'no raw path may appear');

    // The injected never-valid pending candidate is likewise minimal.
    const freshGate = enabledGate();
    const pending = codexOf(freshGate.step([claudeCandidate()]));
    const pendingSerialized = JSON.stringify(pending);
    assert.ok(!/\/home\/|\/Users\//.test(pendingSerialized), 'pending candidate carries no path');
  });
});

// CONSERVATIVE near-limit. A Codex probe sample
// can lag the live native status, and a newer probe may report a LOWER in-window
// used% than an earlier higher reading. The gate must mirror the Claude
// conservative-max / reset-window-aware posture: never display a LOWER used% than a
// newer/higher known used% within the SAME window; only a genuine reset (a newer
// resetsAt) may lower the gauge.
suite('CodexProbeRetentionGate — conservative near-limit', () => {
  const RESET_A = '2026-06-16T05:00:00.000Z';
  const RESET_B = '2026-06-16T10:00:00.000Z'; // a LATER reset → a real new window

  test('A later LOWER in-window probe never lowers the 5h gauge (holds the higher used%)', () => {
    const gate = enabledGate();
    // First probe: 93% used on the 5h window (near limit), same reset.
    gate.step([validCodex({ sessionPct: 93, sessionResetsAt: RESET_A })]);
    // A later probe reports a LOWER 77% for the SAME window — a lagging/stale view.
    const out = codexOf(gate.step([validCodex({ sessionPct: 77, sessionResetsAt: RESET_A })]));
    assert.equal(
      out?.session?.usedPct,
      93,
      'never reverts to the lower 77% within the same window',
    );
    assert.equal(out?.session?.leftPct, 7, 'leftPct stays conservative (least remaining)');
  });

  test('A manual probe refresh clears the conservative hold and accepts a lower current 5h gauge', () => {
    const gate = enabledGate();
    gate.step([validCodex({ sessionPct: 93, sessionResetsAt: RESET_A })]);

    const out = codexOf(
      gate.step([validCodex({ sessionPct: 77, sessionResetsAt: RESET_A })], {
        resetRetainedProbeState: true,
      }),
    );

    assert.equal(out?.session?.usedPct, 77, 'manual refresh accepts the current lower sample');
    assert.equal(out?.session?.leftPct, 23, 'leftPct resets to the current sample');
    assert.equal(
      gate.diagnosticsSnapshot().reducerRejectedLower,
      false,
      'manual reset does not report a rejected lower sample',
    );

    const retained = codexOf(gate.step([codexBlocker('codex_probe_failed')]));
    assert.equal(retained?.session?.usedPct, 77, 'future retention keeps the manual current value');
  });

  test('A manual probe refresh with a blocker clears the prior value instead of retaining it', () => {
    const gate = enabledGate();
    gate.step([validCodex({ sessionPct: 93, sessionResetsAt: RESET_A })]);

    const out = codexOf(
      gate.step([codexBlocker('codex_probe_failed')], { resetRetainedProbeState: true }),
    );

    assert.equal(out?.sourceTier, 'unknown');
    assert.equal(unavailableReasonOf(out), 'codex_probe_failed');
    assert.equal(out?.session, undefined, 'manual reset must not retain a stale prior value');
    assert.equal(gate.diagnosticsSnapshot().hasLastKnownValid, false);
  });

  test('A later HIGHER in-window probe moves the gauge UP and holds', () => {
    const gate = enabledGate();
    gate.step([validCodex({ sessionPct: 80, sessionResetsAt: RESET_A })]);
    const up = codexOf(gate.step([validCodex({ sessionPct: 91, sessionResetsAt: RESET_A })]));
    assert.equal(up?.session?.usedPct, 91, 'a newer higher used% is accepted (gauge increases)');
    // A subsequent lower reading does not pull it back down.
    const held = codexOf(gate.step([validCodex({ sessionPct: 85, sessionResetsAt: RESET_A })]));
    assert.equal(held?.session?.usedPct, 91, 'the higher used% holds, never reverts');
  });

  test('A genuine reset (newer resetsAt) is the ONLY path that may lower the gauge', () => {
    const gate = enabledGate();
    gate.step([validCodex({ sessionPct: 93, sessionResetsAt: RESET_A })]);
    // A new window (later resetsAt) legitimately starts low.
    const reset = codexOf(gate.step([validCodex({ sessionPct: 4, sessionResetsAt: RESET_B })]));
    assert.equal(reset?.session?.usedPct, 4, 'a real reset (newer window) accepts the lower value');
  });

  test('Conservative-max applies independently to 5h and weekly', () => {
    const gate = enabledGate();
    gate.step([
      validCodex({
        sessionPct: 90,
        weeklyPct: 60,
        sessionResetsAt: RESET_A,
        weeklyResetsAt: RESET_A,
      }),
    ]);
    const out = codexOf(
      gate.step([
        validCodex({
          sessionPct: 70,
          weeklyPct: 40,
          sessionResetsAt: RESET_A,
          weeklyResetsAt: RESET_A,
        }),
      ]),
    );
    assert.equal(out?.session?.usedPct, 90, '5h holds its higher used%');
    assert.equal(out?.weekly?.usedPct, 60, 'weekly holds its higher used% independently');
  });

  test('The conservative held value is what gets RETAINED degraded on a later miss', () => {
    const gate = enabledGate();
    gate.step([validCodex({ sessionPct: 93, sessionResetsAt: RESET_A })]);
    gate.step([validCodex({ sessionPct: 77, sessionResetsAt: RESET_A })]); // rejected lower
    const retained = codexOf(gate.step([codexBlocker('codex_probe_failed')]));
    assert.equal(retained?.session?.usedPct, 93, 'retention keeps the conservative 93%, not 77%');
    assert.equal(
      unavailableReasonOf(retained),
      'codex_probe_temporarily_unavailable',
      'still degraded with the after-valid reason',
    );
  });
});

// FRESHNESS HONESTY made CADENCE-COMPATIBLE.
// REGRESSION: the old sample-fresh bound (30s) was HALF the 60s probe
// floor (PROBE_MIN_INTERVAL_MS), so with the probe enabled and no agent activity a
// held sample inevitably aged past 30s before the next 60s probe arrived → the
// Codex card flapped fresh → stale → fresh every cadence boundary while idle. The
// fix: the user-visible fresh→stale boundary MUST be >= PROBE_MIN_INTERVAL_MS plus
// a grace margin, so a held sample stays FRESH across a normal no-probe interval and
// only degrades when a probe is genuinely OVERDUE / fails / resets / collides.
// Honesty is preserved: the value still degrades on real events, never claims fresh
// once a probe is overdue beyond cadence+grace.
suite('CodexProbeRetentionGate — cadence-compatible freshness', () => {
  // REGRESSION LOCK: the fresh bound must never again drop below the probe cadence
  // plus grace — that is exactly the idle flap.
  test('REGRESSION LOCK: CODEX_SAMPLE_FRESH_MS >= PROBE_MIN_INTERVAL_MS + grace', () => {
    assert.ok(
      CODEX_SAMPLE_FRESH_MS >= PROBE_MIN_INTERVAL_MS + CODEX_FRESH_GRACE_MS,
      `the fresh bound (${CODEX_SAMPLE_FRESH_MS}) must be >= the probe cadence (${PROBE_MIN_INTERVAL_MS}) + grace (${CODEX_FRESH_GRACE_MS}) so a held sample never flaps across a normal no-probe interval`,
    );
    assert.ok(CODEX_FRESH_GRACE_MS > 0, 'the grace margin must be positive (absorb poll jitter)');
  });

  // The freshness bound now aligns with the retention TTL: a held sample is fresh
  // for the whole retention window and goes stale exactly when retention expires.
  test('CODEX_SAMPLE_FRESH_MS aligns with the retention TTL (single boundary, no sub-cadence flap)', () => {
    assert.equal(
      CODEX_SAMPLE_FRESH_MS,
      CODEX_FRESH_TTL_MS,
      'the honesty bound aligns with the retention TTL so there is no second, tighter boundary that flaps mid-cadence',
    );
  });

  // The actual idle-no-flap scenario: a successful probe followed by
  // N poll ticks spanning > the OLD 30s bound but < cadence+grace → the card STAYS
  // fresh, no fresh↔stale cycling.
  test('Idle: poll ticks past the OLD 30s bound but within cadence+grace STAY FRESH (no flap)', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    gate.step([validCodex({ sessionPct: 93 })]);

    // Poll every ~10s up to just under the next probe cadence — every intervening
    // tick must remain bare fresh (the OLD code went stale after 30s here).
    for (let elapsed = 10_000; elapsed < PROBE_MIN_INTERVAL_MS; elapsed += 10_000) {
      clock.advance(10_000);
      const codex = codexOf(gate.step([claudeCandidate()]));
      assert.equal(codex?.session?.usedPct, 93, 'value retained across the idle interval');
      assert.equal(
        unavailableReasonOf(codex),
        undefined,
        `at ${elapsed}ms idle the held sample is still FRESH (no flap) — old code flapped past 30s`,
      );
    }
  });

  // A held sample within the cadence+grace bound stays bare fresh.
  test('A held sample WITHIN the cadence-compatible bound stays bare fresh (no degraded reason)', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    gate.step([validCodex({ sessionPct: 93 })]);
    clock.advance(CODEX_SAMPLE_FRESH_MS - 1_000);
    const codex = codexOf(gate.step([claudeCandidate()]));
    assert.equal(codex?.session?.usedPct, 93, 'value retained');
    assert.equal(unavailableReasonOf(codex), undefined, 'within the bound → bare fresh');
  });

  // Genuinely OVERDUE: a no-probe tick past cadence+grace → stale (value kept).
  test('A held sample OVERDUE beyond cadence+grace surfaces codex_probe_stale (value kept)', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    gate.step([validCodex({ sessionPct: 93 })]);
    // Past the cadence-compatible bound: a probe is genuinely overdue/stuck.
    clock.advance(CODEX_SAMPLE_FRESH_MS + 1_000);
    const codex = codexOf(gate.step([claudeCandidate()]));
    assert.equal(codex?.session?.usedPct, 93, 'value still retained (never blanks)');
    assert.equal(
      unavailableReasonOf(codex),
      'codex_probe_stale',
      'overdue beyond cadence+grace → precise stale reason, never bare fresh',
    );
  });

  // A REAL probe failure after a valid result degrades promptly (NOT gated by the
  // freshness clock) — honesty is not weakened by the larger fresh bound.
  test('A real probe failure after valid degrades promptly (not gated by the fresh clock)', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    gate.step([validCodex({ sessionPct: 93 })]);
    // A failure arrives well WITHIN the fresh bound — it must still degrade now.
    clock.advance(5_000);
    const codex = codexOf(gate.step([codexBlocker('codex_probe_failed')]));
    assert.equal(codex?.session?.usedPct, 93, 'value retained');
    assert.equal(
      unavailableReasonOf(codex),
      'codex_probe_temporarily_unavailable',
      'a real failure degrades immediately regardless of the (larger) fresh bound',
    );
  });

  test('A fresh probe within the bound resets the sample-age window', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    gate.step([validCodex({ sessionPct: 90 })]);
    clock.advance(CODEX_SAMPLE_FRESH_MS - 2_000);
    // A new probe re-stamps the sample-age anchor.
    gate.step([validCodex({ sessionPct: 92, producedAtMs: clock.nowMs() })]);
    clock.advance(CODEX_SAMPLE_FRESH_MS - 2_000); // within the NEW window
    const codex = codexOf(gate.step([claudeCandidate()]));
    assert.equal(
      unavailableReasonOf(codex),
      undefined,
      'a fresh probe resets the sample age → fresh',
    );
  });
});

// The rule-id/boolean-only diagnostics snapshot. The
// Cockpit Diagnostics command renders these fields — they must be a closed-set rule
// id or a boolean ONLY, NEVER a raw path / account / session / thread / value.
suite('CodexProbeRetentionGate.diagnosticsSnapshot — rule-id/boolean only', () => {
  test('Idle before any step; reflects probeEnabled', () => {
    const off = createCodexProbeRetentionGate({ probeEnabled: false }).diagnosticsSnapshot();
    assert.equal(off.probeEnabled, false);
    assert.equal(off.hasLastKnownValid, false);
    assert.equal(off.lastStepRuleId, 'codex_retention_idle');
    assert.equal(off.lastAppliedReason, undefined);

    const on = enabledGate().diagnosticsSnapshot();
    assert.equal(on.probeEnabled, true);
  });

  test('Tracks step rule ids: accepted → held-fresh within TTL, with hasLastKnownValid flipping', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    gate.step([validCodex()]);
    const afterValid = gate.diagnosticsSnapshot();
    assert.equal(afterValid.lastStepRuleId, 'codex_retention_accepted_fresh');
    assert.equal(afterValid.hasLastKnownValid, true);
    assert.equal(afterValid.lastAppliedReason, undefined);

    // A no-codex-candidate tick WITHIN the TTL holds the value FRESH.
    clock.advance(10_000);
    gate.step([claudeCandidate()]);
    const afterMiss = gate.diagnosticsSnapshot();
    assert.equal(afterMiss.lastStepRuleId, 'codex_retention_held_fresh');
    assert.equal(afterMiss.lastAppliedReason, undefined);
    assert.equal(afterMiss.hasLastKnownValid, true);

    // Beyond the TTL the same no-candidate tick goes stale/degraded.
    clock.advance(CODEX_FRESH_TTL_MS);
    gate.step([claudeCandidate()]);
    const afterStale = gate.diagnosticsSnapshot();
    assert.equal(afterStale.lastStepRuleId, 'codex_retention_held_stale');
    assert.equal(afterStale.lastAppliedReason, 'codex_probe_stale');
    assert.equal(afterStale.hasLastKnownValid, true);
  });

  test('Enabled-never-valid no-candidate tick records injected-pending', () => {
    const gate = enabledGate();
    gate.step([claudeCandidate()]);
    const snap = gate.diagnosticsSnapshot();
    assert.equal(snap.lastStepRuleId, 'codex_retention_injected_pending');
    assert.equal(snap.lastAppliedReason, 'codex_probe_pending');
    assert.equal(snap.hasLastKnownValid, false);
  });

  test('Every snapshot field is a boolean or a closed-set rule id — never a raw value', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    gate.step([validCodex({ sessionPct: 42, weeklyPct: 77 })]);
    gate.step([codexBlocker('codex_probe_timeout')]);
    const snap = gate.diagnosticsSnapshot();
    assert.equal(typeof snap.probeEnabled, 'boolean');
    assert.equal(typeof snap.hasLastKnownValid, 'boolean');
    assert.equal(typeof snap.lastStepRuleId, 'string');
    // No session/weekly used% (42/77) or path can appear anywhere in the snapshot.
    // The age field is bucketed seconds (0 with the held clock), never the value.
    const serialized = JSON.stringify(snap);
    assert.ok(!/42|77/.test(serialized), 'no session/weekly value may leak into diagnostics');
    assert.ok(!/\/home\/|\/Users\//.test(serialized), 'no raw path may appear');
  });
});

// The freshness CLARITY block on the diagnostics snapshot.
// A user (and the Cockpit Report) must be able to decide WHY a Codex card vs inline-
// statusline mismatch occurs — probe lag, retained sample, stale sample, wrong
// window, or a correctly-rejected lower sample — WITHOUT scraping anything. Every
// field is a bucketed age, a closed enum, or a boolean.
suite('CodexProbeRetentionGate.diagnosticsSnapshot — freshness clarity', () => {
  test('Distinguishes a FRESH app-server sample from a RETAINED/STALE one', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });

    // none before any valid probe.
    assert.equal(gate.diagnosticsSnapshot().freshnessTier, 'none');
    assert.equal(gate.diagnosticsSnapshot().lastProbeAgeBucketSeconds, undefined);

    // A recent app-server probe → fresh, age ~0s.
    gate.step([validCodex({ sessionPct: 30 })]);
    const fresh = gate.diagnosticsSnapshot();
    assert.equal(fresh.freshnessTier, 'fresh', 'a recent probe reads fresh');
    assert.equal(fresh.lastProbeAgeBucketSeconds, 0, 'age bucketed to whole seconds');

    // Within the tight sample-age bound, a no-probe tick stays fresh.
    clock.advance(CODEX_SAMPLE_FRESH_MS - 5_000);
    gate.step([claudeCandidate()]);
    assert.equal(gate.diagnosticsSnapshot().freshnessTier, 'fresh', 'within bound → still fresh');

    // Past the tight bound → stale (value kept, but no longer current).
    clock.advance(10_000);
    gate.step([claudeCandidate()]);
    const stale = gate.diagnosticsSnapshot();
    assert.equal(stale.freshnessTier, 'stale', 'past the bound → stale');
    assert.ok(
      (stale.lastProbeAgeBucketSeconds ?? 0) > CODEX_SAMPLE_FRESH_MS / 1000,
      'age reflects the elapsed time past the bound',
    );
  });

  test('An after-valid miss (not pure age) reads as RETAINED', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    gate.step([validCodex({ sessionPct: 30 })]);
    // A blocker AFTER a valid result retains-degraded (codex_retention_retained_degraded).
    clock.advance(CODEX_SAMPLE_FRESH_MS + 5_000);
    gate.step([codexBlocker('codex_probe_timeout')]);
    assert.equal(
      gate.diagnosticsSnapshot().freshnessTier,
      'retained',
      'a retained-degraded after-valid miss reads retained, not bare stale',
    );
  });

  test('WindowUsed + resetAtPresent reflect the held sample (booleans/enums only)', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });

    // session-only, no reset.
    gate.step([
      {
        sourceTier: 'codex_status_snapshot',
        producedAtMs: 0,
        scope: { provider: 'openai', agent: 'codex' },
        confidence: 'medium',
        session: { usedPct: 20, leftPct: 80 },
      },
    ]);
    let snap = gate.diagnosticsSnapshot();
    assert.equal(snap.windowUsed, 'session-5h');
    assert.equal(snap.resetAtPresent, false, 'no resetsAt yet');

    // both windows + a reset present.
    gate.step([
      validCodex({
        sessionPct: 25,
        weeklyPct: 40,
        sessionResetsAt: '2099-01-01T00:00:00Z',
      }),
    ]);
    snap = gate.diagnosticsSnapshot();
    assert.equal(snap.windowUsed, 'both');
    assert.equal(
      snap.resetAtPresent,
      false,
      'a reset first reported by a same-window reading is not adopted by the held value',
    );

    // A reset recorded with the held value's first observation is present.
    const timed = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    timed.step([validCodex({ sessionPct: 25, sessionResetsAt: '2099-01-01T00:00:00Z' })]);
    assert.equal(
      timed.diagnosticsSnapshot().resetAtPresent,
      true,
      'a parseable resetsAt is present (boolean only)',
    );
  });

  test('ReducerRejectedLower is set when a lower in-window probe was REJECTED', () => {
    const reset = '2026-06-16T05:00:00.000Z';
    const gate = enabledGate();
    assert.equal(gate.diagnosticsSnapshot().reducerRejectedLower, false, 'no rejection yet');
    gate.step([validCodex({ sessionPct: 90, sessionResetsAt: reset })]);
    assert.equal(
      gate.diagnosticsSnapshot().reducerRejectedLower,
      false,
      'first sample is not a rejection',
    );
    // A lower in-window sample (same resetsAt) is held back by the reducer.
    gate.step([validCodex({ sessionPct: 70, sessionResetsAt: reset })]);
    assert.equal(
      gate.diagnosticsSnapshot().reducerRejectedLower,
      true,
      'a rejected lower in-window probe sets the boolean flag',
    );
  });

  test('The freshness block never leaks a raw value/path (privacy)', () => {
    const clock = fakeClock();
    const gate = createCodexProbeRetentionGate({ probeEnabled: true, now: clock.now });
    gate.step([
      validCodex({
        sessionPct: 88,
        weeklyPct: 63,
        sessionResetsAt: '2099-03-04T05:06:07Z',
      }),
    ]);
    const snap = gate.diagnosticsSnapshot();
    const serialized = JSON.stringify(snap);
    assert.ok(!/88|63/.test(serialized), 'no used% value may leak');
    assert.ok(!serialized.includes('2099-03-04'), 'no raw reset timestamp may leak');
    assert.ok(!/\/home\/|\/Users\//.test(serialized), 'no raw path may appear');
    // The tier/window are closed enums; age is a bucketed number.
    assert.ok(['fresh', 'retained', 'stale', 'none'].includes(snap.freshnessTier));
    assert.ok(['session-5h', 'weekly', 'both', 'none'].includes(snap.windowUsed));
    assert.equal(typeof snap.resetAtPresent, 'boolean');
    assert.equal(typeof snap.reducerRejectedLower, 'boolean');
  });
});

// A disabled probe is AUTHORITATIVE — the gate must NEVER surface a
// prior valid/timeout state as the disabled card. codex_probe_disabled always wins,
// drops retained state, and passes through honestly.
suite('CodexProbeRetentionGate — disabled is authoritative', () => {
  test('Valid → timeout → disabled ⇒ codex_probe_disabled (no retained timeout)', () => {
    const gate = enabledGate();
    gate.step([validCodex({ sessionPct: 80 })]); // a valid sample is now held
    const timedOut = gate.step([codexBlocker('codex_probe_timeout')]);
    // with a held value, a timeout retains degraded — not disabled yet
    assert.notEqual(unavailableReasonOf(codexOf(timedOut)), 'codex_probe_disabled');
    const out = gate.step([codexBlocker('codex_probe_disabled')]);
    assert.equal(
      unavailableReasonOf(codexOf(out)),
      'codex_probe_disabled',
      'disabled must win — never a retained timeout/temporarily-unavailable',
    );
  });

  test('Never-valid timeout → disabled ⇒ codex_probe_disabled', () => {
    const gate = enabledGate();
    gate.step([codexBlocker('codex_probe_timeout')]);
    const out = gate.step([codexBlocker('codex_probe_disabled')]);
    assert.equal(unavailableReasonOf(codexOf(out)), 'codex_probe_disabled');
  });

  test('Valid → disabled ⇒ disabled (retained value dropped); later miss does not resurrect it', () => {
    const gate = enabledGate();
    gate.step([validCodex({ sessionPct: 80 })]);
    const disabled = gate.step([codexBlocker('codex_probe_disabled')]);
    assert.equal(unavailableReasonOf(codexOf(disabled)), 'codex_probe_disabled');
    // a subsequent no-codex-candidate tick must not re-emit the dropped value as fresh
    const after = gate.step([claudeCandidate()]);
    const codex = codexOf(after);
    if (codex !== undefined) {
      assert.notEqual(codex.session?.usedPct, 80, 'dropped value must not resurface');
    }
  });

  test('Claude candidate still passes through untouched alongside a disabled codex tick', () => {
    const gate = enabledGate();
    const out = gate.step([claudeCandidate(), codexBlocker('codex_probe_disabled')]);
    const claude = out.find((c) => c.scope.agent === 'claude-code');
    assert.equal(claude?.session?.usedPct, 50);
    assert.equal(unavailableReasonOf(codexOf(out)), 'codex_probe_disabled');
  });
});

// Evidence-anchored retention. Every step passes the refresh's evaluation instant;
// the gate clock is moved to the same instant only so the diagnostics age reads it.
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const SESSION_RESET_MS = START_MS + 5 * 60 * MINUTE;
const WEEKLY_RESET_MS = START_MS + 3 * 24 * 60 * MINUTE;

interface WindowSpec {
  readonly used: number;
  readonly resetMs?: number;
}

function windowFrom(spec: WindowSpec): NonNullable<SourceCandidate['session']> {
  return {
    usedPct: spec.used,
    leftPct: 100 - spec.used,
    ...(spec.resetMs !== undefined ? { resetsAt: new Date(spec.resetMs).toISOString() } : {}),
  };
}

// A valid probe reply; an undefined evidence time builds a reply without one.
function reply(
  producedAtMs: number | undefined,
  session: WindowSpec | undefined,
  weekly: WindowSpec | undefined,
): SourceCandidate {
  return {
    sourceTier: 'codex_status_snapshot',
    ...(producedAtMs !== undefined ? { producedAtMs } : {}),
    scope: { provider: 'openai', agent: 'codex' },
    confidence: 'medium',
    ...(session !== undefined ? { session: windowFrom(session) } : {}),
    ...(weekly !== undefined ? { weekly: windowFrom(weekly) } : {}),
    agentVersion: 'codex/0.137.0',
  };
}

function failure(reason: CockpitFieldReason, atMs: number): SourceCandidate {
  return {
    sourceTier: 'unknown',
    producedAtMs: atMs,
    scope: { provider: 'openai', agent: 'codex' },
    unavailableReason: reason,
  };
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function at(seconds: number): number {
  return START_MS + seconds * SECOND;
}

interface StepResult {
  readonly codex: SourceCandidate | undefined;
  readonly diag: ReturnType<CodexProbeRetentionGate['diagnosticsSnapshot']>;
}

interface InstantStepOptions {
  // Defaults to true when the step carries a codex candidate (it came from a probe).
  readonly attempted?: boolean;
  readonly manual?: boolean;
}

function instantGate(probeEnabled = true) {
  let instantMs = START_MS;
  const gate = createCodexProbeRetentionGate({ probeEnabled, now: () => new Date(instantMs) });
  return {
    step(
      atMs: number,
      candidates: readonly SourceCandidate[],
      options: InstantStepOptions = {},
    ): StepResult {
      instantMs = atMs;
      const out = gate.step(candidates, {
        evaluatedAtMs: atMs,
        probeAttempted: options.attempted ?? candidates.length > 0,
        resetRetainedProbeState: options.manual === true,
      });
      return { codex: codexOf(out), diag: gate.diagnosticsSnapshot() };
    },
  };
}

interface HeldExpectation {
  readonly session?: number;
  readonly weekly?: number;
  readonly producedAtMs: number | 'absent';
  readonly reason: CockpitFieldReason | undefined;
  readonly step: CodexRetentionStepRuleId;
  readonly tier: CodexFreshnessTier;
  // The diagnostics reason, when it differs from the candidate's.
  readonly applied?: CockpitFieldReason;
}

function assertHeld(result: StepResult, expected: HeldExpectation, label: string): void {
  const { codex, diag } = result;
  assert.ok(codex !== undefined, `${label}: no codex candidate`);
  assert.equal(codex.sourceTier, 'codex_status_snapshot', `${label}: held value`);
  assert.equal(codex.session?.usedPct, expected.session, `${label}: 5h value`);
  assert.equal(codex.weekly?.usedPct, expected.weekly, `${label}: weekly value`);
  if (expected.producedAtMs === 'absent') {
    assert.ok(!('producedAtMs' in codex), `${label}: unknown evidence time is omitted`);
  } else {
    assert.equal(codex.producedAtMs, expected.producedAtMs, `${label}: evidence time`);
  }
  assert.equal(codex.unavailableReason, expected.reason, `${label}: candidate reason`);
  assert.equal(diag.lastStepRuleId, expected.step, `${label}: step`);
  assert.equal(diag.freshnessTier, expected.tier, `${label}: tier`);
  assert.equal(diag.lastAppliedReason, expected.applied ?? expected.reason, `${label}: applied`);
}

function fresh(
  producedAtMs: number,
  values: { session?: number; weekly?: number },
  step: CodexRetentionStepRuleId = 'codex_retention_held_fresh',
): HeldExpectation {
  return { ...values, producedAtMs, reason: undefined, step, tier: 'fresh' };
}

function stale(
  producedAtMs: number | 'absent',
  values: { session?: number; weekly?: number },
): HeldExpectation {
  return {
    ...values,
    producedAtMs,
    reason: 'codex_probe_stale',
    step: 'codex_retention_held_stale',
    tier: 'stale',
  };
}

function degraded(
  producedAtMs: number,
  values: { session?: number; weekly?: number },
  reason: CockpitFieldReason,
): HeldExpectation {
  return {
    ...values,
    producedAtMs,
    reason,
    step: 'codex_retention_retained_degraded',
    tier: 'retained',
  };
}

// The three ways a supporting reply's evidence cannot make a value fresh.
const UNUSABLE_EVIDENCE: readonly {
  readonly name: string;
  readonly evidenceAt: (atMs: number) => number | undefined;
  readonly emitted: (atMs: number) => number | 'absent';
}[] = [
  {
    name: 'more than 5 s ahead of the instant',
    evidenceAt: (atMs) => atMs + 6 * SECOND,
    emitted: () => 'absent',
  },
  {
    name: 'more than 5 min old',
    evidenceAt: (atMs) => atMs - 301 * SECOND,
    emitted: (atMs) => atMs - 301 * SECOND,
  },
  { name: 'absent', evidenceAt: () => undefined, emitted: () => 'absent' },
];

const BOTH = { session: 12, weekly: 30 };

function sessionReply(evidenceAtMs: number | undefined, used: number): SourceCandidate {
  return reply(evidenceAtMs, { used, resetMs: SESSION_RESET_MS }, undefined);
}

function bothReply(evidenceAtMs: number | undefined, session = 12, weekly = 30): SourceCandidate {
  return reply(
    evidenceAtMs,
    { used: session, resetMs: SESSION_RESET_MS },
    { used: weekly, resetMs: WEEKLY_RESET_MS },
  );
}

suite('CodexProbeRetentionGate — evidence-anchored retention', () => {
  test('A never-valid failed probe keeps its exact reason on every later no-probe poll', () => {
    const h = instantGate();
    const failed = h.step(at(0), [failure('codex_cli_not_found', at(0))]);
    assert.equal(failed.codex?.unavailableReason, 'codex_cli_not_found');
    assert.equal(failed.codex?.session, undefined);
    assert.equal(failed.diag.lastStepRuleId, 'codex_retention_passed_blocker');
    assert.equal(failed.diag.freshnessTier, 'none');
    for (const seconds of [15, 30, 45]) {
      const poll = h.step(at(seconds), []);
      assert.equal(poll.codex?.unavailableReason, 'codex_cli_not_found', `t=${seconds}`);
      assert.equal(poll.diag.lastStepRuleId, 'codex_retention_injected_pending');
      assert.equal(poll.diag.lastAppliedReason, 'codex_cli_not_found', 'never codex_probe_pending');
      assert.equal(poll.diag.freshnessTier, 'none');
    }
  });

  test('A never-valid probe that ran to its end without a candidate reads failed, never pending', () => {
    const h = instantGate();
    const failed = h.step(at(0), [], { attempted: true });
    assert.equal(failed.codex?.sourceTier, 'unknown');
    assert.equal(failed.codex?.unavailableReason, 'codex_probe_failed');
    assert.equal(failed.diag.lastStepRuleId, 'codex_retention_injected_pending');
    assert.equal(failed.diag.lastAppliedReason, 'codex_probe_failed');
    assert.equal(failed.diag.freshnessTier, 'none');
    for (const seconds of [15, 30]) {
      const poll = h.step(at(seconds), []);
      assert.equal(poll.codex?.unavailableReason, 'codex_probe_failed', `t=${seconds}`);
      assert.equal(poll.diag.lastAppliedReason, 'codex_probe_failed', 'never codex_probe_pending');
    }
  });

  test('A no-probe poll never enters the failure path: it stays pending or keeps the remembered reason', () => {
    const pending = instantGate().step(at(0), [], { attempted: false });
    assert.equal(pending.codex?.unavailableReason, 'codex_probe_pending');
    assert.equal(pending.diag.lastAppliedReason, 'codex_probe_pending');

    const h = instantGate();
    h.step(at(0), [failure('codex_probe_timeout', at(0))]);
    const poll = h.step(at(15), [], { attempted: false });
    assert.equal(poll.codex?.unavailableReason, 'codex_probe_timeout');
    assert.equal(poll.diag.lastAppliedReason, 'codex_probe_timeout');
  });

  test('Disabled probing never enters the failure path', () => {
    const h = instantGate(false);
    const off = h.step(at(0), [failure('codex_probe_disabled', at(0))], { attempted: false });
    assert.equal(off.codex?.unavailableReason, 'codex_probe_disabled');
    assert.equal(off.diag.lastStepRuleId, 'codex_retention_passed_blocker');
    assert.equal(off.diag.lastAppliedReason, 'codex_probe_disabled');
    const empty = h.step(at(15), [], { attempted: false });
    assert.equal(empty.codex, undefined, 'a disabled gate never fabricates a codex card');
    assert.equal(empty.diag.lastStepRuleId, 'codex_retention_passed_through');
    assert.equal(empty.diag.lastAppliedReason, undefined);
  });

  test('A healthy no-probe poll re-emits the held value at its own evidence time, never the read time', () => {
    const h = instantGate();
    assertHeld(
      h.step(at(0), [bothReply(at(0))]),
      fresh(at(0), BOTH, 'codex_retention_accepted_fresh'),
      'probe',
    );
    assertHeld(h.step(at(15), []), fresh(at(0), BOTH), 'poll');
    assertHeld(h.step(at(45), []), fresh(at(0), BOTH), 'second poll');
  });

  test('An overdue probe (over 120 s since a success) marks the held value last known at a no-probe poll', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    assertHeld(h.step(at(120), []), fresh(at(0), BOTH), 'at 120 s');
    assertHeld(h.step(at(121), []), stale(at(0), BOTH), 'past 120 s');
  });

  test('A last success more than 5 s ahead of the instant is overdue while the evidence stays known', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    // A lower reading succeeds at 60 s, then the wall clock steps back 10 s.
    assertHeld(h.step(at(60), [bothReply(at(60), 10, 20)]), fresh(at(0), BOTH), 'lower');
    assertHeld(h.step(at(50), []), stale(at(0), BOTH), 'clock stepped back');
  });

  test('Evidence older than 5 min marks the held value last known even with successful probes', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    for (const seconds of [60, 120, 180, 240, 300]) {
      assertHeld(
        h.step(at(seconds), [bothReply(at(seconds), 11, 29)]),
        fresh(at(0), BOTH),
        `lower at ${seconds}`,
      );
    }
    assertHeld(h.step(at(301), []), stale(at(0), BOTH), 'evidence past 5 min');
    assertHeld(
      h.step(at(360), [bothReply(at(360), 11, 29)]),
      stale(at(0), BOTH),
      'a lower reading never refreshes it',
    );
  });

  test('A failure after a valid value marks it last known at once and keeps its evidence', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    assertHeld(
      h.step(at(5), [failure('codex_probe_timeout', at(5))]),
      degraded(at(0), BOTH, 'codex_probe_temporarily_unavailable'),
      'failure tick',
    );
  });

  test('An unexpected exception, returned as a codex_probe_failed blocker, is a failure', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    assertHeld(
      h.step(at(60), [failure('codex_probe_failed', at(60))]),
      degraded(at(0), BOTH, 'codex_probe_temporarily_unavailable'),
      'exception',
    );
  });

  test('An unusable native result is a failure: drift and a valueless result', () => {
    const drift = instantGate();
    drift.step(at(0), [bothReply(at(0))]);
    assertHeld(
      drift.step(at(60), [failure('codex_protocol_drift', at(60))]),
      degraded(at(0), BOTH, 'codex_probe_parse_failed_after_valid'),
      'drift',
    );

    const valueless = instantGate();
    valueless.step(at(0), [bothReply(at(0))]);
    const empty: SourceCandidate = {
      sourceTier: 'codex_status_snapshot',
      producedAtMs: at(60),
      scope: { provider: 'openai', agent: 'codex' },
      confidence: 'medium',
    };
    assertHeld(
      valueless.step(at(60), [empty]),
      degraded(at(0), BOTH, 'codex_probe_no_data_after_valid'),
      'valueless',
    );
  });

  test('A probe that ran to its end without a codex candidate is a failure after a valid value', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    assertHeld(
      h.step(at(60), [], { attempted: true }),
      degraded(at(0), BOTH, 'codex_probe_temporarily_unavailable'),
      'no candidate',
    );
  });

  test('No-probe polls after a failure keep the same failure reason past 120 s', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    h.step(at(60), [failure('codex_probe_timeout', at(60))]);
    for (const seconds of [75, 105, 130, 200]) {
      assertHeld(
        h.step(at(seconds), []),
        degraded(at(0), BOTH, 'codex_probe_temporarily_unavailable'),
        `t=${seconds}`,
      );
    }
  });

  test('Repeated failures report the latest failure reason', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    h.step(at(60), [failure('codex_probe_timeout', at(60))]);
    assertHeld(
      h.step(at(120), [failure('codex_protocol_drift', at(120))]),
      degraded(at(0), BOTH, 'codex_probe_parse_failed_after_valid'),
      'drift',
    );
    assertHeld(
      h.step(at(180), [failure('codex_cli_not_found', at(180))]),
      degraded(at(0), BOTH, 'codex_probe_temporarily_unavailable'),
      'cli not found',
    );
  });

  test('A success supporting every reported metric takes this probe evidence and reads fresh', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    assertHeld(
      h.step(at(60), [bothReply(at(60), 13, 30)]),
      fresh(at(60), { session: 13, weekly: 30 }, 'codex_retention_accepted_fresh'),
      'supporting success',
    );
  });

  test('A supporting success whose evidence is unusable takes the value but never reads fresh', () => {
    for (const evidence of UNUSABLE_EVIDENCE) {
      const h = instantGate();
      h.step(at(0), [bothReply(at(0))]);
      assertHeld(
        h.step(at(60), [bothReply(evidence.evidenceAt(at(60)), 13, 31)]),
        stale(evidence.emitted(at(60)), { session: 13, weekly: 31 }),
        evidence.name,
      );
    }
  });

  test('A lower success with nothing latched keeps the evidence and resets the overdue clock', () => {
    const h = instantGate();
    h.step(at(0), [sessionReply(at(0), 60)]);
    const lower = h.step(at(60), [sessionReply(at(60), 50)]);
    assertHeld(lower, fresh(at(0), { session: 60 }), 'lower');
    assert.equal(lower.diag.lastProbeAgeBucketSeconds, 0, 'the 120 s clock restarted');
    assert.equal(lower.diag.reducerRejectedLower, true);
    for (const seconds of [120, 180, 240, 300]) {
      h.step(at(seconds), [sessionReply(at(seconds), 50)]);
    }
    assertHeld(h.step(at(300), []), fresh(at(0), { session: 60 }), 'evidence at 5 min');
    assertHeld(h.step(at(301), []), stale(at(0), { session: 60 }), 'evidence past 5 min');
  });

  test('A lower success after a failure stays last known and the reason becomes stale', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    h.step(at(60), [failure('codex_probe_timeout', at(60))]);
    assertHeld(h.step(at(120), [bothReply(at(120), 10, 20)]), stale(at(0), BOTH), 'lower');
    assertHeld(h.step(at(135), []), stale(at(0), BOTH), 'later poll');
  });

  test('A lower success while overdue resets the 120 s clock but keeps the latch', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    assertHeld(h.step(at(130), []), stale(at(0), BOTH), 'overdue');
    const lower = h.step(at(140), [bothReply(at(140), 10, 20)]);
    assertHeld(lower, stale(at(0), BOTH), 'lower while overdue');
    assert.equal(lower.diag.lastProbeAgeBucketSeconds, 0, 'the 120 s clock restarted');
    assertHeld(h.step(at(150), []), stale(at(0), BOTH), 'not overdue, still latched');
  });

  test('Mixed support: a confirmed metric unlatches alone and the card keeps the oldest evidence', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0), 10, 60)]);
    h.step(at(60), [failure('codex_probe_timeout', at(60))]);
    assertHeld(
      h.step(at(120), [bothReply(at(120), 12, 40)]),
      stale(at(0), { session: 12, weekly: 60 }),
      'session confirmed, weekly lower',
    );
    assertHeld(
      h.step(at(180), [bothReply(at(180), 5, 60)]),
      fresh(at(120), { session: 12, weekly: 60 }),
      'weekly confirmed, session lower',
    );
  });

  test('A metric omitted from a valid result is dropped; the rest follow their own evidence', () => {
    const confirmed = instantGate();
    confirmed.step(at(0), [bothReply(at(0), 10, 60)]);
    confirmed.step(at(60), [failure('codex_probe_timeout', at(60))]);
    const omitted = reply(at(120), { used: 12, resetMs: SESSION_RESET_MS }, undefined);
    assertHeld(
      confirmed.step(at(120), [omitted]),
      fresh(at(120), { session: 12 }, 'codex_retention_accepted_fresh'),
      'remaining metric supported',
    );
    assertHeld(confirmed.step(at(135), []), fresh(at(120), { session: 12 }), 'later poll');

    const rejected = instantGate();
    rejected.step(at(0), [bothReply(at(0), 10, 60)]);
    rejected.step(at(60), [failure('codex_probe_timeout', at(60))]);
    const lower = reply(at(120), { used: 8, resetMs: SESSION_RESET_MS }, undefined);
    assertHeld(rejected.step(at(120), [lower]), stale(at(0), { session: 10 }), 'remaining lower');
  });

  test('Evidence more than 5 s ahead is unknown: the evidence time is omitted, never stamped', () => {
    const ahead = instantGate();
    assertHeld(ahead.step(at(0), [bothReply(at(6))]), stale('absent', BOTH), 'reply ahead');
    assertHeld(ahead.step(at(20), []), stale('absent', BOTH), 'clock caught up');
    assertHeld(ahead.step(at(40), []), stale('absent', BOTH), 'still unknown');

    const stepped = instantGate();
    stepped.step(at(0), [bothReply(at(0))]);
    assertHeld(stepped.step(at(-10), []), stale('absent', BOTH), 'clock stepped back');
    assertHeld(stepped.step(at(30), []), stale('absent', BOTH), 'clock caught up');
  });

  test('Every held window expired: no value applies and the step reads held stale', () => {
    const h = instantGate();
    h.step(at(0), [reply(at(0), { used: 60, resetMs: at(70) }, { used: 30, resetMs: at(80) })]);
    const expired = h.step(at(90), []);
    assert.equal(expired.diag.lastStepRuleId, 'codex_retention_held_stale');
    assert.equal(expired.diag.freshnessTier, 'stale');
    assert.equal(expired.diag.lastAppliedReason, 'native_window_reset_pending');
    assert.equal(expired.codex?.unavailableReason, undefined);
    assert.equal(expired.codex?.session?.resetsAt, isoAt(at(70)), 'the hold keeps its own reset');
    assert.equal(expired.codex?.weekly?.resetsAt, isoAt(at(80)));
    const pass = createCockpitStabilizationPass();
    const shown = codexOf(pass.step([expired.codex as SourceCandidate], at(90)));
    assert.equal(shown?.session, undefined);
    assert.equal(shown?.weekly, undefined);
    assert.equal(shown?.unavailableReason, 'native_window_reset_pending');

    const afterFailure = instantGate();
    afterFailure.step(at(0), [reply(at(0), { used: 60, resetMs: at(70) }, undefined)]);
    afterFailure.step(at(60), [failure('codex_probe_timeout', at(60))]);
    const pending = afterFailure.step(at(75), []);
    assert.equal(pending.diag.lastStepRuleId, 'codex_retention_held_stale');
    assert.equal(pending.diag.freshnessTier, 'stale');
    assert.equal(pending.diag.lastAppliedReason, 'native_window_reset_pending');
  });

  test('An older-window reply whose own reset has passed never replaces an applicable hold', () => {
    const h = instantGate();
    h.step(at(0), [sessionReply(at(0), 60)]);
    const older = h.step(at(60), [reply(at(60), { used: 90, resetMs: at(30) }, undefined)]);
    assertHeld(older, fresh(at(0), { session: 60 }), 'older window');
    assert.equal(
      older.codex?.session?.resetsAt,
      isoAt(SESSION_RESET_MS),
      'the hold keeps its reset',
    );
    const pass = createCockpitStabilizationPass();
    const shown = codexOf(pass.step([older.codex as SourceCandidate], at(60)));
    assert.equal(shown?.session?.usedPct, 60, 'the applicable held value stays visible');
  });

  test('An expired hold stays excluded until a newer window replaces it', () => {
    const h = instantGate();
    h.step(at(0), [reply(at(0), { used: 60, resetMs: at(70) }, undefined)]);
    const same = h.step(at(80), [reply(at(80), { used: 65, resetMs: at(70) }, undefined)]);
    assert.equal(same.diag.lastStepRuleId, 'codex_retention_held_stale');
    assert.equal(same.diag.lastAppliedReason, 'native_window_reset_pending');
    assert.equal(same.codex?.session?.resetsAt, isoAt(at(70)));
    const pass = createCockpitStabilizationPass();
    assert.equal(codexOf(pass.step([same.codex as SourceCandidate], at(80)))?.session, undefined);

    const older = h.step(at(90), [reply(at(90), { used: 70, resetMs: at(50) }, undefined)]);
    assert.equal(older.diag.lastStepRuleId, 'codex_retention_held_stale');
    assert.equal(older.codex?.session?.resetsAt, isoAt(at(70)), 'the reply reset is never emitted');
    assert.equal(codexOf(pass.step([older.codex as SourceCandidate], at(90)))?.session, undefined);

    const newer = h.step(at(100), [sessionReply(at(100), 2)]);
    assertHeld(newer, fresh(at(100), { session: 2 }, 'codex_retention_accepted_fresh'), 'newer');
    assert.equal(newer.codex?.session?.resetsAt, isoAt(SESSION_RESET_MS));
  });

  test('An older-window reply whose reset has not passed is rejected even when higher', () => {
    const h = instantGate();
    const held = { used: 60, resetMs: WEEKLY_RESET_MS };
    const jitter = (atMs: number) =>
      reply(atMs, undefined, { used: 70, resetMs: WEEKLY_RESET_MS - SECOND });
    h.step(at(0), [reply(at(0), undefined, held)]);
    for (const seconds of [60, 120, 180, 240, 300]) {
      const older = h.step(at(seconds), [jitter(at(seconds))]);
      assertHeld(older, fresh(at(0), { weekly: 60 }), `older at ${seconds}`);
      assert.equal(
        older.codex?.weekly?.resetsAt,
        isoAt(WEEKLY_RESET_MS),
        'the hold keeps its reset',
      );
    }
    assertHeld(h.step(at(360), [jitter(at(360))]), stale(at(0), { weekly: 60 }), 'past 5 min');
  });

  test('A same-window reply never introduces a missing reset time, and only real support moves the evidence', () => {
    const accepted = 'codex_retention_accepted_fresh';
    const untimed = (atMs: number | undefined, used: number) => reply(atMs, undefined, { used });
    const timed = (atMs: number | undefined, used: number) =>
      reply(atMs, undefined, { used, resetMs: WEEKLY_RESET_MS });
    const noReset = (result: StepResult, label: string): void => {
      assert.equal(result.codex?.weekly?.resetsAt, undefined, `${label}: no reset is introduced`);
      assert.equal(result.diag.resetAtPresent, false, `${label}: diagnostics report no reset`);
    };

    const h = instantGate();
    noReset(h.step(at(0), [untimed(at(0), 80)]), 'first observation');
    const supported = h.step(at(60), [timed(at(60), 81)]);
    assertHeld(supported, fresh(at(60), { weekly: 81 }, accepted), 'support');
    noReset(supported, 'support');
    h.step(at(120), [failure('codex_probe_timeout', at(120))]);
    const lower = h.step(at(180), [timed(at(180), 70)]);
    assertHeld(lower, stale(at(60), { weekly: 81 }), 'rejected lower reply carrying a reset');
    noReset(lower, 'rejected lower');
    const recovered = h.step(at(240), [timed(at(240), 81)]);
    assertHeld(recovered, fresh(at(240), { weekly: 81 }, accepted), 'support clears the latch');
    noReset(recovered, 'support clears the latch');
    const manual = h.step(at(300), [timed(at(300), 81)], { manual: true });
    assertHeld(manual, fresh(at(300), { weekly: 81 }, accepted), 'manual refresh');
    assert.equal(manual.codex?.weekly?.resetsAt, isoAt(WEEKLY_RESET_MS), 'a first observation');
    assert.equal(manual.diag.resetAtPresent, true);

    for (const evidence of UNUSABLE_EVIDENCE) {
      const g = instantGate();
      g.step(at(0), [untimed(at(0), 80)]);
      const out = g.step(at(60), [timed(evidence.evidenceAt(at(60)), 81)]);
      assertHeld(out, stale(evidence.emitted(at(60)), { weekly: 81 }), evidence.name);
      noReset(out, evidence.name);
    }

    const aging = instantGate();
    aging.step(at(0), [untimed(at(0), 80)]);
    for (const seconds of [60, 120, 180, 240, 300]) {
      const out = aging.step(at(seconds), [timed(at(seconds), 2)]);
      assertHeld(out, fresh(at(0), { weekly: 80 }), `lower with a reset at ${seconds}`);
      noReset(out, `lower with a reset at ${seconds}`);
    }
    const aged = aging.step(at(360), [timed(at(360), 2)]);
    assertHeld(aged, stale(at(0), { weekly: 80 }), 'past 5 min');
    noReset(aged, 'past 5 min');
  });

  test('Fully expired holds keep their evidence internally but never show a value or read fresh', () => {
    const pass = createCockpitStabilizationPass();
    const assertExcluded = (result: StepResult, atMs: number, label: string): void => {
      assert.equal(result.diag.lastStepRuleId, 'codex_retention_held_stale', `${label}: step`);
      assert.equal(result.diag.freshnessTier, 'stale', `${label}: tier`);
      assert.equal(result.diag.lastAppliedReason, 'native_window_reset_pending', label);
      assert.equal(result.diag.hasLastKnownValid, true, `${label}: the record is kept`);
      const shown = codexOf(pass.step([result.codex as SourceCandidate], atMs));
      assert.equal(shown?.session, undefined, `${label}: no expired 5h value shown`);
      assert.equal(shown?.weekly, undefined, `${label}: no expired weekly value shown`);
      assert.equal(shown?.unavailableReason, 'native_window_reset_pending', label);
    };
    const windows = (atMs: number | undefined, session: number, weekly: number) =>
      reply(atMs, { used: session, resetMs: at(70) }, { used: weekly, resetMs: at(80) });

    const h = instantGate();
    h.step(at(0), [windows(at(0), 60, 30)]);
    for (const seconds of [90, 105, 400]) {
      const out = h.step(at(seconds), []);
      assertExcluded(out, at(seconds), `${seconds} s`);
      assert.equal(out.codex?.producedAtMs, at(0), `${seconds} s: the oldest held evidence`);
    }
    const supported = h.step(at(420), [windows(at(420), 65, 30)]);
    assertExcluded(supported, at(420), 'same-window support after expiry');
    assert.equal(supported.codex?.producedAtMs, at(420));

    const unknown = instantGate();
    unknown.step(at(0), [windows(undefined, 60, 30)]);
    for (const seconds of [90, 105]) {
      const out = unknown.step(at(seconds), []);
      assertExcluded(out, at(seconds), `unknown ${seconds} s`);
      assert.ok(!('producedAtMs' in (out.codex as SourceCandidate)), 'unknown stays unknown');
    }
    const mixed = instantGate();
    mixed.step(at(0), [windows(at(0), 60, 30)]);
    mixed.step(at(30), [windows(undefined, 50, 30)]);
    for (const seconds of [90, 105]) {
      const out = mixed.step(at(seconds), []);
      assertExcluded(out, at(seconds), `mixed ${seconds} s`);
      assert.ok(!('producedAtMs' in (out.codex as SourceCandidate)), 'one unknown omits it');
    }
  });

  test('A newer-window reply already expired at the instant replaces the hold, stays excluded and never reads current', () => {
    const pass = createCockpitStabilizationPass();
    const assertReplaced = (result: StepResult, atMs: number, label: string): void => {
      assert.equal(result.codex?.session?.usedPct, 5, `${label}: replaced as before`);
      assert.equal(result.codex?.session?.resetsAt, isoAt(at(250)), `${label}: its own reset`);
      assert.equal(result.codex?.producedAtMs, at(300), `${label}: internal evidence`);
      assert.equal(result.codex?.unavailableReason, undefined, label);
      assert.equal(result.diag.lastStepRuleId, 'codex_retention_held_stale', `${label}: step`);
      assert.equal(result.diag.freshnessTier, 'stale', `${label}: tier`);
      assert.equal(result.diag.lastAppliedReason, 'native_window_reset_pending', label);
      const shown = codexOf(pass.step([result.codex as SourceCandidate], atMs));
      assert.equal(shown?.session, undefined, `${label}: the expired value is not shown`);
      assert.equal(shown?.unavailableReason, 'native_window_reset_pending', label);
    };

    const h = instantGate();
    h.step(at(0), [reply(at(0), { used: 60, resetMs: at(200) }, undefined)]);
    const expiredNewer = reply(at(300), { used: 5, resetMs: at(250) }, undefined);
    assertReplaced(h.step(at(300), [expiredNewer]), at(300), 'newer window already expired');
    assertReplaced(h.step(at(315), []), at(315), 'later no-probe poll');
    assertHeld(
      h.step(at(360), [sessionReply(at(360), 7)]),
      fresh(at(360), { session: 7 }, 'codex_retention_accepted_fresh'),
      'a current window',
    );
  });

  test('A newer-window reply already expired never displaces the other window held value', () => {
    const pass = createCockpitStabilizationPass();
    const shownOf = (result: StepResult, atMs: number) =>
      codexOf(pass.step([result.codex as SourceCandidate], atMs));
    for (const metric of ['session', 'weekly'] as const) {
      const other = metric === 'session' ? 'weekly' : 'session';
      const keptResetMs = metric === 'session' ? WEEKLY_RESET_MS : SESSION_RESET_MS;
      const kept: WindowSpec = { used: 30, resetMs: keptResetMs };
      const lowerKept: WindowSpec = { ...kept, used: 25 };
      const build = (atMs: number, expiring: WindowSpec, held: WindowSpec) =>
        metric === 'session' ? reply(atMs, expiring, held) : reply(atMs, held, expiring);
      const values = (expiring: number, held: number) =>
        metric === 'session'
          ? { session: expiring, weekly: held }
          : { session: held, weekly: expiring };

      const h = instantGate();
      h.step(at(0), [build(at(0), { used: 60, resetMs: at(200) }, kept)]);
      h.step(at(120), [build(at(120), { used: 60, resetMs: at(200) }, kept)]);
      const healthy = h.step(at(240), [build(at(240), { used: 5, resetMs: at(230) }, lowerKept)]);
      assertHeld(healthy, fresh(at(120), values(5, 30)), `${metric}: healthy`);
      assert.equal(healthy.codex?.[other]?.resetsAt, isoAt(keptResetMs), metric);
      assert.equal(shownOf(healthy, at(240))?.[metric], undefined, `${metric}: expired hidden`);
      assert.equal(shownOf(healthy, at(240))?.[other]?.usedPct, 30, `${metric}: other kept`);

      const l = instantGate();
      l.step(at(0), [build(at(0), { used: 60, resetMs: at(100) }, kept)]);
      l.step(at(60), [failure('codex_probe_timeout', at(60))]);
      const latched = l.step(at(120), [build(at(120), { used: 5, resetMs: at(110) }, lowerKept)]);
      assertHeld(latched, stale(at(0), values(5, 30)), `${metric}: latch kept`);
      assert.equal(shownOf(latched, at(120))?.[metric], undefined, `${metric}: expired hidden`);
      assert.equal(shownOf(latched, at(120))?.[other]?.usedPct, 30, `${metric}: other kept`);
      assertHeld(l.step(at(135), []), stale(at(0), values(5, 30)), `${metric}: later poll`);
    }
  });

  test('A newer window takes the reply even when lower, and reads fresh only with usable evidence', () => {
    const newer = (atMs: number | undefined) =>
      reply(atMs, undefined, { used: 40, resetMs: WEEKLY_RESET_MS + SECOND });
    const h = instantGate();
    h.step(at(0), [reply(at(0), undefined, { used: 60, resetMs: WEEKLY_RESET_MS })]);
    const taken = h.step(at(60), [newer(at(60))]);
    assertHeld(taken, fresh(at(60), { weekly: 40 }, 'codex_retention_accepted_fresh'), 'newer');
    assert.equal(taken.codex?.weekly?.resetsAt, isoAt(WEEKLY_RESET_MS + SECOND));
    for (const evidence of UNUSABLE_EVIDENCE) {
      const g = instantGate();
      g.step(at(0), [reply(at(0), undefined, { used: 60, resetMs: WEEKLY_RESET_MS })]);
      assertHeld(
        g.step(at(60), [newer(evidence.evidenceAt(at(60)))]),
        stale(evidence.emitted(at(60)), { weekly: 40 }),
        evidence.name,
      );
    }
  });

  test('A manual refresh clears the hold and judges its reply as a first observation', () => {
    const h = instantGate();
    h.step(at(0), [sessionReply(at(0), 93)]);
    assertHeld(
      h.step(at(30), [sessionReply(at(30), 77)], { manual: true }),
      fresh(at(30), { session: 77 }, 'codex_retention_accepted_fresh'),
      'manual success',
    );
    for (const evidence of UNUSABLE_EVIDENCE) {
      const g = instantGate();
      g.step(at(0), [sessionReply(at(0), 93)]);
      assertHeld(
        g.step(at(30), [sessionReply(evidence.evidenceAt(at(30)), 77)], { manual: true }),
        stale(evidence.emitted(at(30)), { session: 77 }),
        evidence.name,
      );
    }
  });

  test('A manual refresh that fails shows the exact reason and holds nothing', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0))]);
    const failed = h.step(at(30), [failure('codex_probe_failed', at(30))], { manual: true });
    assert.equal(failed.codex?.sourceTier, 'unknown');
    assert.equal(failed.codex?.unavailableReason, 'codex_probe_failed');
    assert.equal(failed.codex?.session, undefined);
    assert.equal(failed.diag.lastStepRuleId, 'codex_retention_passed_blocker');
    assert.equal(failed.diag.freshnessTier, 'none');
    assert.equal(failed.diag.hasLastKnownValid, false);
  });

  test('A manual refresh with the probe disabled shows codex_probe_disabled and holds nothing', () => {
    const off = instantGate(false).step(at(0), [failure('codex_probe_disabled', at(0))], {
      attempted: false,
    });
    assert.equal(off.codex?.unavailableReason, 'codex_probe_disabled');
    assert.equal(off.diag.lastStepRuleId, 'codex_retention_passed_blocker');
    assert.equal(off.diag.freshnessTier, 'none');

    const turnedOff = instantGate();
    turnedOff.step(at(0), [bothReply(at(0))]);
    const cleared = turnedOff.step(at(30), [failure('codex_probe_disabled', at(30))], {
      attempted: false,
    });
    assert.equal(cleared.codex?.unavailableReason, 'codex_probe_disabled');
    assert.equal(cleared.codex?.session, undefined);
    assert.equal(cleared.diag.hasLastKnownValid, false);
    assert.equal(cleared.diag.freshnessTier, 'none');
  });

  test('Recovery needs a supporting probe with usable evidence for every applicable metric', () => {
    const h = instantGate();
    h.step(at(0), [bothReply(at(0), 10, 60)]);
    h.step(at(60), [failure('codex_probe_timeout', at(60))]);
    assertHeld(
      h.step(at(120), [bothReply(at(120), 10, 60)]),
      fresh(at(120), { session: 10, weekly: 60 }, 'codex_retention_accepted_fresh'),
      'recovery',
    );
    for (const evidence of UNUSABLE_EVIDENCE) {
      const g = instantGate();
      g.step(at(0), [bothReply(at(0), 10, 60)]);
      g.step(at(60), [failure('codex_probe_timeout', at(60))]);
      assertHeld(
        g.step(at(120), [bothReply(evidence.evidenceAt(at(120)), 10, 60)]),
        stale(evidence.emitted(at(120)), { session: 10, weekly: 60 }),
        evidence.name,
      );
    }
  });

  test('A step with an evaluation instant never reads the gate clock', () => {
    let armed = false;
    const gate = createCodexProbeRetentionGate({
      probeEnabled: true,
      now: () => {
        if (armed) throw new Error('the step read the gate clock');
        return new Date(START_MS);
      },
    });
    armed = true;
    gate.step([], { evaluatedAtMs: at(0), probeAttempted: false });
    gate.step([], { evaluatedAtMs: at(1), probeAttempted: true });
    gate.step([bothReply(at(2))], { evaluatedAtMs: at(2), probeAttempted: true });
    gate.step([], { evaluatedAtMs: at(17), probeAttempted: false });
    gate.step([failure('codex_probe_timeout', at(62))], {
      evaluatedAtMs: at(62),
      probeAttempted: true,
    });
    gate.step([], { evaluatedAtMs: at(400), probeAttempted: false });
    const out = gate.step([bothReply(at(410), 9, 9)], {
      evaluatedAtMs: at(410),
      probeAttempted: true,
      resetRetainedProbeState: true,
    });
    assert.equal(codexOf(out)?.session?.usedPct, 9);
  });
});

// The research scenarios replayed at the gate: the same probe schedule and replies,
// each reply stamped with the wall time of its probe. Each tick expects
// "<5h> <weekly> <evidence s> <step> <tier> <reason>" after the stabilization pass,
// and the 5h/weekly values the pre-change gate displayed for the same ticks.
const SCENARIO_T0 = Date.parse('2026-12-17T10:00:00Z');
const FIVE_HOURS_S = 5 * 3600;
const THREE_DAYS_S = 3 * 86400;

type Slot = readonly [used: number, resetOffsetS: number | null] | null;
type PlanStep = readonly [session: Slot, weekly: Slot] | 'fail' | 'drift' | 'throw';
type ProbeMark = '-' | 'p' | 'm';
type ScenarioTick = readonly [atS: number, probe: ProbeMark, expected: string, before: string];

interface Scenario {
  readonly title: string;
  readonly plan: readonly PlanStep[];
  readonly ticks: readonly ScenarioTick[];
}

function slotSpec(slot: Slot): WindowSpec | undefined {
  if (slot === null) return undefined;
  const [used, resetOffsetS] = slot;
  return resetOffsetS === null ? { used } : { used, resetMs: SCENARIO_T0 + resetOffsetS * SECOND };
}

function scenarioReply(step: PlanStep, atMs: number): readonly SourceCandidate[] {
  if (step === 'fail') return [failure('codex_cli_not_found', atMs)];
  if (step === 'drift') return [failure('codex_protocol_drift', atMs)];
  // The probe threw: the loop merges no codex candidate after an attempted probe.
  if (step === 'throw') return [];
  return [reply(atMs, slotSpec(step[0]), slotSpec(step[1]))];
}

function shownValue(value: number | undefined): string {
  return value === undefined ? '-' : String(value);
}

interface ReplayedTick {
  readonly row: string;
  readonly shown: string;
}

function replay(scenario: Scenario): ReplayedTick[] {
  let instantMs = SCENARIO_T0;
  const gate = createCodexProbeRetentionGate({
    probeEnabled: true,
    now: () => new Date(instantMs),
  });
  const pass = createCockpitStabilizationPass();
  let probes = 0;
  const nextReply = (): PlanStep =>
    scenario.plan[Math.min(probes++, scenario.plan.length - 1)] as PlanStep;
  const run = (atMs: number, probe: ProbeMark): ReplayedTick => {
    instantMs = atMs;
    const candidates = probe === '-' ? [] : scenarioReply(nextReply(), atMs);
    const out = gate.step(candidates, {
      evaluatedAtMs: atMs,
      probeAttempted: probe !== '-',
      resetRetainedProbeState: probe === 'm',
    });
    const emitted = codexOf(out);
    const shown = codexOf(pass.step(out, atMs));
    const diag = gate.diagnosticsSnapshot();
    const evidence =
      emitted?.producedAtMs === undefined
        ? 'unknown'
        : String((emitted.producedAtMs - SCENARIO_T0) / SECOND);
    const values = `${shownValue(shown?.session?.usedPct)} ${shownValue(shown?.weekly?.usedPct)}`;
    const step = diag.lastStepRuleId.replace('codex_retention_', '');
    const reason = diag.lastAppliedReason ?? '-';
    return { row: `${values} ${evidence} ${step} ${diag.freshnessTier} ${reason}`, shown: values };
  };
  // The startup refresh probes at once.
  run(SCENARIO_T0, 'p');
  return scenario.ticks.map(([atS, probe]) => run(SCENARIO_T0 + atS * SECOND, probe));
}

const W = THREE_DAYS_S;
const S = FIVE_HOURS_S;
const TEMP = 'retained_degraded retained codex_probe_temporarily_unavailable';
const STALE = 'held_stale stale codex_probe_stale';

const SCENARIOS: readonly Scenario[] = [
  {
    title: 'weekly-only value through a failure, no-probe polls, a repeated failure and recovery',
    plan: [[null, [30, W]], 'fail', 'fail', [null, [30, W]]],
    ticks: [
      [15, '-', '- 30 0 held_fresh fresh -', '- 30'],
      [60, 'p', `- 30 0 ${TEMP}`, '- 30'],
      [75, '-', `- 30 0 ${TEMP}`, '- 30'],
      [105, '-', `- 30 0 ${TEMP}`, '- 30'],
      [120, 'p', `- 30 0 ${TEMP}`, '- 30'],
      [135, '-', `- 30 0 ${TEMP}`, '- 30'],
      [180, 'p', '- 30 180 accepted_fresh fresh -', '- 30'],
      [195, '-', '- 30 180 held_fresh fresh -', '- 30'],
    ],
  },
  {
    title: 'lower-only successes while healthy until the evidence passes 5 min',
    plan: [
      [[60, S], null],
      [[50, S], null],
    ],
    ticks: [
      [60, 'p', '60 - 0 held_fresh fresh -', '60 -'],
      [75, '-', '60 - 0 held_fresh fresh -', '60 -'],
      [120, 'p', '60 - 0 held_fresh fresh -', '60 -'],
      [180, 'p', '60 - 0 held_fresh fresh -', '60 -'],
      [240, 'p', '60 - 0 held_fresh fresh -', '60 -'],
      [285, '-', '60 - 0 held_fresh fresh -', '60 -'],
      [300, 'p', '60 - 0 held_fresh fresh -', '60 -'],
      [315, '-', `60 - 0 ${STALE}`, '60 -'],
      [360, 'p', `60 - 0 ${STALE}`, '60 -'],
    ],
  },
  {
    title: 'lower-only success after a failure never restores fresh; a higher one does',
    plan: [[[60, S], null], 'fail', [[50, S], null], [[50, S], null], [[61, S], null]],
    ticks: [
      [60, 'p', `60 - 0 ${TEMP}`, '60 -'],
      [75, '-', `60 - 0 ${TEMP}`, '60 -'],
      [120, 'p', `60 - 0 ${STALE}`, '60 -'],
      [135, '-', `60 - 0 ${STALE}`, '60 -'],
      [180, 'p', `60 - 0 ${STALE}`, '60 -'],
      [240, 'p', '61 - 240 accepted_fresh fresh -', '61 -'],
    ],
  },
  {
    title: 'session confirmed and weekly lower after a failure, then the reverse',
    plan: [
      [
        [10, S],
        [60, W],
      ],
      'fail',
      [
        [12, S],
        [40, W],
      ],
      [
        [5, S],
        [60, W],
      ],
      [
        [13, S],
        [61, W],
      ],
    ],
    ticks: [
      [60, 'p', `10 60 0 ${TEMP}`, '10 60'],
      [120, 'p', `12 60 0 ${STALE}`, '12 60'],
      [135, '-', `12 60 0 ${STALE}`, '12 60'],
      [180, 'p', '12 60 120 held_fresh fresh -', '12 60'],
      [240, 'p', '13 61 240 accepted_fresh fresh -', '13 61'],
    ],
  },
  {
    title: 'a metric omitted while degraded is dropped and the confirmed one reads fresh',
    plan: [
      [
        [10, S],
        [60, W],
      ],
      'fail',
      [[12, S], null],
    ],
    ticks: [
      [60, 'p', `10 60 0 ${TEMP}`, '10 60'],
      [120, 'p', '12 - 120 accepted_fresh fresh -', '12 -'],
      [135, '-', '12 - 120 held_fresh fresh -', '12 -'],
    ],
  },
  {
    title: 'an exception and protocol drift are failures',
    plan: [[null, [30, W]], 'throw', 'drift', [null, [31, W]]],
    ticks: [
      [60, 'p', `- 30 0 ${TEMP}`, '- 30'],
      [75, '-', `- 30 0 ${TEMP}`, '- 30'],
      [120, 'p', '- 30 0 retained_degraded retained codex_probe_parse_failed_after_valid', '- 30'],
      [135, '-', '- 30 0 retained_degraded retained codex_probe_parse_failed_after_valid', '- 30'],
      [180, 'p', '- 31 180 accepted_fresh fresh -', '- 31'],
    ],
  },
  {
    title: 'the only window expires after a failure, then a newer window',
    plan: [[[60, 70], null], 'fail', [[2, S], null]],
    ticks: [
      [60, 'p', `60 - 0 ${TEMP}`, '60 -'],
      [75, '-', '- - 0 held_stale stale native_window_reset_pending', '- -'],
      [120, 'p', '2 - 120 accepted_fresh fresh -', '2 -'],
    ],
  },
  {
    title: 'an older-window reply whose own reset passed, then a supporting reply',
    plan: [
      [[60, S], null],
      [[90, 30], null],
      [[60, S], null],
    ],
    ticks: [
      [60, 'p', '60 - 0 held_fresh fresh -', '- -'],
      [75, '-', '60 - 0 held_fresh fresh -', '- -'],
      [120, 'p', '60 - 120 accepted_fresh fresh -', '60 -'],
    ],
  },
  {
    title: 'an older window one second earlier with a higher value is never taken',
    plan: [
      [null, [60, W]],
      [null, [70, W - 1]],
    ],
    ticks: [
      [60, 'p', '- 60 0 held_fresh fresh -', '- 60'],
      [120, 'p', '- 60 0 held_fresh fresh -', '- 60'],
      [180, 'p', '- 60 0 held_fresh fresh -', '- 60'],
      [240, 'p', '- 60 0 held_fresh fresh -', '- 60'],
      [300, 'p', '- 60 0 held_fresh fresh -', '- 60'],
      [315, '-', `- 60 0 ${STALE}`, '- 60'],
    ],
  },
  {
    title: 'a window one second later is newer and taken even when lower',
    plan: [
      [null, [60, W]],
      [null, [40, W + 1]],
    ],
    ticks: [[60, 'p', '- 40 60 accepted_fresh fresh -', '- 40']],
  },
  {
    title: 'future evidence stays unknown while the clock catches up without support',
    plan: [[null, [30, W]], 'fail'],
    ticks: [
      [-3585, '-', `- 30 unknown ${STALE}`, '- 30'],
      [10, '-', `- 30 unknown ${STALE}`, '- 30'],
      [20, '-', `- 30 unknown ${STALE}`, '- 30'],
    ],
  },
  {
    title: 'manual refresh failure, a no-probe poll, then a lower manual success',
    plan: [[null, [30, W]], 'fail', [null, [5, W]]],
    ticks: [
      [10, 'm', '- - 10 passed_blocker none codex_cli_not_found', '- -'],
      [25, '-', '- - 25 injected_pending none codex_cli_not_found', '- -'],
      [40, 'm', '- 5 40 accepted_fresh fresh -', '- 5'],
      [55, '-', '- 5 40 held_fresh fresh -', '- 5'],
    ],
  },
  {
    title: 'never valid: a failure, then no-probe polls',
    plan: ['fail', 'fail'],
    ticks: [
      [15, '-', '- - 15 injected_pending none codex_cli_not_found', '- -'],
      [60, 'p', '- - 60 passed_blocker none codex_cli_not_found', '- -'],
    ],
  },
  {
    title: 'a reset time first reported later is not adopted by the held value',
    plan: [
      [null, [80, null]],
      [null, [81, 600]],
      [null, [2, 7 * 86400]],
    ],
    ticks: [
      [60, 'p', '- 81 60 accepted_fresh fresh -', '- 81'],
      [660, 'p', `- 81 60 ${STALE}`, '- 81'],
      [675, '-', `- 81 60 ${STALE}`, '- 81'],
    ],
  },
  {
    title: 'evidence older than 5 min stays last known when the wall clock steps back 4 min',
    plan: [
      [[60, S], null],
      [[50, S], null],
    ],
    ticks: [
      [60, 'p', '60 - 0 held_fresh fresh -', '60 -'],
      [120, 'p', '60 - 0 held_fresh fresh -', '60 -'],
      [180, 'p', '60 - 0 held_fresh fresh -', '60 -'],
      [240, 'p', '60 - 0 held_fresh fresh -', '60 -'],
      [300, 'p', '60 - 0 held_fresh fresh -', '60 -'],
      [305, '-', `60 - 0 ${STALE}`, '60 -'],
      [75, '-', `60 - 0 ${STALE}`, '60 -'],
    ],
  },
];

suite('CodexProbeRetentionGate — research scenarios at the gate', () => {
  for (const scenario of SCENARIOS) {
    test(`Reproduces: ${scenario.title}`, () => {
      const replayed = replay(scenario);
      scenario.ticks.forEach(([atS, , expected], index) => {
        assert.equal(replayed[index]?.row, expected, `t=${atS}`);
      });
    });
  }

  test('Displayed values match the pre-change gate except where an applicable held value stays visible', () => {
    const differing: string[] = [];
    for (const scenario of SCENARIOS) {
      replay(scenario).forEach((tick, index) => {
        const [atS, , , before] = scenario.ticks[index] as ScenarioTick;
        if (tick.shown !== before) differing.push(`${scenario.title} t=${atS}: ${tick.shown}`);
      });
    }
    assert.deepEqual(differing, [
      'an older-window reply whose own reset passed, then a supporting reply t=60: 60 -',
      'an older-window reply whose own reset passed, then a supporting reply t=75: 60 -',
    ]);
  });
});
