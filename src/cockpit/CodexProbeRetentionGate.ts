// the Codex probe valid→degraded RETENTION gate, applied as a PER-TICK candidate
// list transform.
//
// MIRROR of the Claude after-valid retention (ClaudeSnapshotStabilityGate)
// applied to the Codex app-server probe. CONFIRMED ROOT CAUSE (do not re-derive):
// the Codex probe runs on a ~60s cadence floor, but the refresh loop polls every
// 10-15s. On the intervening no-probe poll ticks, when the probe is ENABLED the
// gatherer emits NO codex candidate at all, so the merged candidate set has ZERO
// codex entries → the builder resolves the codex card to emptyCockpitState →
// "No data source configured". The earlier gate only ran INSIDE runProbe (probe
// ticks only), so retention was bypassed on every no-probe tick → the flicker
//.
//
// FIX: the gate is a PER-TICK list transform wired via the loop's
// transformCandidates seam. It runs on EVERY refresh tick — probe
// and no-probe alike — operating ONLY on the codex slot and passing every other
// candidate through unchanged.
//
// CONTRACT (per tick, codex slot only):
//   - a VALID codex candidate present (codex_status_snapshot with a session/weekly
//     value) → ACCEPT it unchanged, REMEMBER it as the last-known value;
//   - a codex FAILURE / blocker candidate present AFTER a valid one → REPLACE it
//     with the retained last-known candidate marked degraded with a precise closed
//     reason (NOT the not-configured/blocker reason):
//       * miss / timeout / run-failure / cli-not-found  →
//         codex_probe_temporarily_unavailable
//       * protocol/parse drift                          →
//         codex_probe_parse_failed_after_valid
//       * an empty/valueless VALID result               →
//         codex_probe_no_data_after_valid
//   - a codex blocker present but NO valid result ever seen → pass it THROUGH
//     unchanged (codex_probe_disabled when off; an exact probe-failed reason when
//     on-but-never-succeeded) so the honest unavailable/disabled card stands;
//   - NO codex candidate present this tick (the no-probe poll tick — the bug):
//       * if a last-known valid exists → INJECT the retained last-known marked
//         degraded (codex_probe_temporarily_unavailable) so the card NEVER
//         collapses to not-configured across the no-probe cadence;
//       * else if the probe is ENABLED but never-valid → inject a stable honest
//         candidate carrying the last emitted unavailable reason, or
//         codex_probe_pending if none — NOT no_source/"No data source configured";
//       * else (probe DISABLED) → inject NOTHING. The gatherer already emits
//         codex_probe_disabled on every tick when disabled, so a disabled tick
//         always has a codex blocker present and never reaches this branch; the
//         gate must never fabricate a codex card while disabled (zero-spawn posture).
//
// The gate is PURE (no I/O, no spawn, no host API) and STATEFUL across refreshes.
// extension.ts builds ONE instance per loop lifetime and resets it on
// rebuild/config-change. It NEVER reads any prompt/transcript/log and carries NO
// raw path/account/session — only the already-sanitized probe candidate fields
// (hashed/medium-confidence). It NEVER fabricates a gauge: retention only
// ever re-surfaces a value that was already produced by a real valid probe.

import type { CockpitFieldReason } from '../core/cockpit/CockpitState';
import { FRESHNESS_LIMIT_MS, type SourceCandidate } from '../core/cockpit/SourcePriorityResolver';
import { WRITER_CLOCK_SKEW_TOLERANCE_MS } from '../core/cockpit/writerTimestampFreshness';
import { isWindowExpired } from './CockpitStabilizationPass';
import { PROBE_MIN_INTERVAL_MS } from './NativeStatusRefreshLoop';

// How long since the last successful probe a held value may go unchallenged. It
// measures time since a successful probe and never creates freshness: past it the
// probe is overdue and every held metric reads last known until a probe supports
// it again. A held metric is only as fresh as the probe that last supported it;
// that evidence age is judged separately against the 5 min FRESHNESS_LIMIT_MS.
// Twice the 60 s probe floor, so a normal cadence never reaches it.
export const CODEX_FRESH_TTL_MS = 120_000;

// The GRACE margin added on top of the probe cadence
// floor when deciding the fresh→stale boundary. It absorbs poll jitter, debounce,
// and probe execution latency so a probe that lands a little late on a normal
// cadence still keeps the card fresh. Equal to one cadence interval, which lands the
// boundary at 2× the floor (= CODEX_FRESH_TTL_MS) — the same retention window.
export const CODEX_FRESH_GRACE_MS = PROBE_MIN_INTERVAL_MS;

// The user-visible sample-freshness bound, made
// CADENCE-COMPATIBLE. REGRESSION being fixed here: the old bound was
// 30_000 ms — HALF the 60s PROBE_MIN_INTERVAL_MS probe floor — so with the probe
// ENABLED and no agent activity, a held sample inevitably aged past 30s before the
// next 60s probe arrived, flapping the Codex card fresh → stale → fresh on every
// cadence boundary while idle. A normal no-probe interval is NOT a failure.
//
// The bound MUST be >= PROBE_MIN_INTERVAL_MS + CODEX_FRESH_GRACE_MS so a held
// sample stays FRESH across a normal probe interval; the card only degrades to
// stale when a probe is genuinely OVERDUE (beyond cadence+grace), fails,
// resetAt-expires, collides, or the source is disabled/unavailable. It
// aligns with CODEX_FRESH_TTL_MS so there is a SINGLE fresh→stale boundary at the
// retention window — no second, tighter boundary that flaps mid-cadence. Honesty
// is preserved: a real probe failure degrades immediately (the blocker path), and
// a sample overdue beyond the boundary surfaces the precise `codex_probe_stale`
// reason (value KEPT, never blanked) instead of bare fresh.
export const CODEX_SAMPLE_FRESH_MS = PROBE_MIN_INTERVAL_MS + CODEX_FRESH_GRACE_MS;

// A rule-id/boolean-ONLY diagnostics surface for the
// bounded Cockpit Diagnostics command. EVERY field is a closed-set rule id or a
// boolean — NEVER a raw path / account / session / thread / prompt / log / value.
export interface CodexProbeRetentionDiagnosticsSnapshot {
  // Whether the probe is effectively enabled after user opt-in and
  // card-visibility gates.
  readonly probeEnabled: boolean;
  // Whether a last-known VALID Codex value is currently held (a boolean — never
  // the value itself, never session/weekly numbers).
  readonly hasLastKnownValid: boolean;
  // The rule id the gate emitted for the codex slot on the most recent tick
  // (e.g. accepted-fresh / retained-degraded / injected-pending / passed-blocker),
  // or 'codex_retention_idle' before the first step.
  readonly lastStepRuleId: CodexRetentionStepRuleId;
  // The closed reason the gate last applied to the codex slot (a closed-set rule
  // id), or undefined when the last step accepted a fresh value.
  readonly lastAppliedReason: CockpitFieldReason | undefined;
  // The freshness CLARITY block. Every field below is a
  // bucketed age, a closed-set tier/window enum, or a boolean — NEVER a raw value,
  // account, session, path, or reset timestamp. These let a user (and the Cockpit
  // Report) decide WHY a Codex card vs inline-statusline mismatch occurs — probe
  // lag, retained sample, stale sample, wrong window, or rejected-lower — WITHOUT
  // scraping anything.
  //
  // The age of the last accepted app-server probe, BUCKETED to whole seconds
  // (Math.round). Undefined before the first valid probe. A coarse age — never a
  // precise timestamp, never the probe payload.
  readonly lastProbeAgeBucketSeconds: number | undefined;
  // The freshness tier the last step decided: `fresh` only when the card may read
  // fresh; `retained` while a failed attempt's reason keeps the value last known;
  // `stale` for every other last-known case, including every held window expired;
  // `none` while no value is held.
  readonly freshnessTier: CodexFreshnessTier;
  // Which limit window the held sample carries a value for — `session-5h`,
  // `weekly`, `both`, or `none`. A boolean-grade enum; never the used% itself.
  readonly windowUsed: CodexWindowUsed;
  // Whether the held sample's window(s) carry a parseable resetsAt (a boolean —
  // never the timestamp). Lets diagnostics distinguish "we know the reset" from
  // "no reset known" without leaking the reset instant.
  readonly resetAtPresent: boolean;
  // Whether the conservative per-window reducer has REJECTED a lower in-window
  // probe at least once (a lagging sample reported a lower used% that was held
  // back). A boolean — never the rejected value. Distinguishes "the card is high
  // because a lower lagging sample was correctly rejected" from a conversion bug.
  readonly reducerRejectedLower: boolean;
}

// Closed labels and booleans only. Retained is what the gate holds; published
// is whether the cards last handed to the cockpit view and the status bar carry
// a Codex value.
export function codexRetentionDiagnosticsLines(
  snapshot: CodexProbeRetentionDiagnosticsSnapshot | undefined,
  valuePublished: boolean,
): string[] {
  return [
    `- codex retention probe enabled: ${snapshot?.probeEnabled ?? false}`,
    `- codex value retained internally: ${snapshot?.hasLastKnownValid ?? false}`,
    `- codex value published for display: ${valuePublished}`,
    `- codex retention last step: ${snapshot?.lastStepRuleId ?? 'codex_retention_idle'}`,
    `- codex retention last reason: ${snapshot?.lastAppliedReason ?? 'none'}`,
  ];
}

// The freshness tier of the held Codex sample. `fresh`
// == a recent app-server probe within the sample-age bound; `stale` == a held
// value past the bound (kept, but no longer current); `retained` == held + degraded
// by a non-age after-valid reason; `none` == no valid probe ever accepted.
export type CodexFreshnessTier = 'fresh' | 'retained' | 'stale' | 'none';

// Which limit window the held sample has a value for (closed enum).
export type CodexWindowUsed = 'session-5h' | 'weekly' | 'both' | 'none';

// Closed-set rule ids describing what the gate did with the codex slot on a tick.
export type CodexRetentionStepRuleId =
  | 'codex_retention_idle'
  | 'codex_retention_accepted_fresh'
  | 'codex_retention_retained_degraded'
  | 'codex_retention_injected_retained'
  // A no-probe poll tick with a held value WITHIN the
  // freshness TTL re-emits the last-known value AS FRESH (no degraded reason); a
  // tick beyond the TTL re-emits it RETAINED-STALE (codex_probe_stale).
  | 'codex_retention_held_fresh'
  | 'codex_retention_held_stale'
  | 'codex_retention_injected_pending'
  | 'codex_retention_passed_blocker'
  | 'codex_retention_passed_through';

export interface CodexProbeRetentionGate {
  // Run one refresh's full candidate list through the gate. Returns the list with
  // the codex slot normalised (accepted / retained-degraded / injected / passed
  // through); every non-codex candidate is returned unchanged in place.
  step(
    candidates: readonly SourceCandidate[],
    options?: CodexProbeRetentionStepOptions,
  ): readonly SourceCandidate[];
  // Rule-id/boolean-only snapshot for the Cockpit Diagnostics command. No values.
  diagnosticsSnapshot(): CodexProbeRetentionDiagnosticsSnapshot;
}

export interface CodexProbeRetentionStepOptions {
  // Manual Refresh intentionally behaves like the owner-validated
  // disable→enable workaround without writing settings: clear process-local Codex
  // retention before interpreting this manual probe result, so a current lower
  // in-window sample can replace a stale conservative hold.
  readonly resetRetainedProbeState?: boolean;
  // The refresh's single evaluation instant. Every freshness, overdue and expiry
  // decision of the step is taken at it; absent, the gate reads its own clock.
  readonly evaluatedAtMs?: number;
  // True only when this refresh ran a probe to its end. With no Codex candidate
  // that probe failed (it threw before producing one); false on no-probe polls.
  readonly probeAttempted?: boolean;
}

export interface CodexProbeRetentionGateOptions {
  // Mirrors the effective Codex probe permission. Decides the never-valid
  // no-candidate injection: when the probe is ENABLED an empty codex
  // slot is filled with codex_probe_pending (or the last unavailable reason); when
  // DISABLED the gate never injects (the gatherer's codex_probe_disabled stands).
  readonly probeEnabled: boolean;
  // The gate's clock, read only when a step carries no evaluation instant and for
  // the diagnostics age. Defaults to a real clock; tests inject a controllable one.
  readonly now?: () => Date;
}

function isCodex(candidate: SourceCandidate): boolean {
  return candidate.scope.agent === 'codex';
}

// Per-window conservative hold (mirror of the Claude
// conservative reducer). Within a window (keyed by resetsAt) usedPct only moves UP and
// leftPct only moves DOWN; a genuine reset (a NEWER resetsAt) is the only path
// that may lower the gauge. A probe sample lagging the live native status can
// report a stale LOWER reading — that must never pull the gauge down.
type CodexMetric = 'session' | 'weekly';

interface CodexMetricHold {
  // The hold's own window, recorded on its first observation or a newer window and
  // emitted with the value; a later reply never re-labels it.
  readonly resetMs: number | undefined;
  readonly resetsAt: string | undefined;
  usedPct: number;
  leftPct: number | undefined;
  // When the probe that last supported this value acquired it; undefined is unknown.
  evidenceAtMs: number | undefined;
  // One-way: set by a failure, an overdue probe or evidence that is too old or too
  // far ahead; only evidence supporting this metric or a legitimate clear removes it.
  lastKnown: boolean;
}

type Observation = 'supported' | 'rejected' | 'omitted';

function resetMsOf(window: { resetsAt?: string } | undefined): number | undefined {
  const resetsAt = window?.resetsAt;
  if (typeof resetsAt !== 'string' || resetsAt.length === 0) {
    return undefined;
  }
  const ms = Date.parse(resetsAt);
  return Number.isNaN(ms) ? undefined : ms;
}

// A value-bearing codex candidate: the native snapshot tier carrying a real
// session OR weekly used-percent. A snapshot with neither (a future valueless
// mapping) is treated as "no data" rather than a value-bearer.
function isValidCodexValue(candidate: SourceCandidate): boolean {
  return (
    candidate.sourceTier === 'codex_status_snapshot' &&
    (candidate.session?.usedPct !== undefined || candidate.weekly?.usedPct !== undefined)
  );
}

// A codex blocker: the unknown tier carrying a closed unavailable reason (no
// value). Produced by the gatherer (disabled) or runProbe (probe failure).
function isCodexBlocker(candidate: SourceCandidate): boolean {
  return candidate.sourceTier === 'unknown' && candidate.unavailableReason !== undefined;
}

// Map a blocker's reason to the precise after-valid retention reason. Drift/parse
// → parse_failed_after_valid; everything else (timeout, run failure, cli-not-found,
// generic unavailable) → temporarily_unavailable. A valueless VALID result is
// handled separately (no_data_after_valid) before this is called.
function retentionReasonFor(blockerReason: CockpitFieldReason | undefined): CockpitFieldReason {
  if (blockerReason === 'codex_protocol_drift') {
    return 'codex_probe_parse_failed_after_valid';
  }
  return 'codex_probe_temporarily_unavailable';
}

function windowOf(hold: CodexMetricHold | undefined): SourceCandidate['session'] {
  if (hold === undefined) {
    return undefined;
  }
  return {
    usedPct: hold.usedPct,
    ...(hold.leftPct !== undefined ? { leftPct: hold.leftPct } : {}),
    ...(hold.resetsAt !== undefined ? { resetsAt: hold.resetsAt } : {}),
  };
}

export function createCodexProbeRetentionGate(
  options: CodexProbeRetentionGateOptions,
): CodexProbeRetentionGate {
  const { probeEnabled } = options;
  const now = options.now ?? ((): Date => new Date());
  let holds: Partial<Record<CodexMetric, CodexMetricHold>> = {};
  // The latest valid candidate; its non-window fields travel with the held value.
  let base: SourceCandidate | undefined;
  // The evaluation instant of the last successful probe; the overdue clock.
  let lastSuccessAtMs: number | undefined;
  // The after-valid reason of the last completed attempt when it failed; kept on
  // every later poll until another attempt succeeds.
  let failureReason: CockpitFieldReason | undefined;
  // The last unavailable reason actually emitted while never-valid — so an empty
  // codex slot before any valid result re-surfaces the precise reason rather than
  // flickering to a generic one.
  let lastUnavailableReason: CockpitFieldReason | undefined;
  // Sticky boolean — set once the conservative reducer
  // has held back a lower in-window probe. A boolean only; never the value.
  let reducerRejectedLower = false;
  // Rule-id/boolean-only diagnostics state. Records WHAT the gate did on
  // the most recent tick — never any value. Starts idle until the first step.
  let lastStepRuleId: CodexRetentionStepRuleId = 'codex_retention_idle';
  let lastAppliedReason: CockpitFieldReason | undefined;
  let lastTier: CodexFreshnessTier = 'none';

  const held = (): CodexMetricHold[] =>
    [holds.session, holds.weekly].filter((hold): hold is CodexMetricHold => hold !== undefined);

  function clearHeldState(reason: CockpitFieldReason | undefined): void {
    holds = {};
    base = undefined;
    lastSuccessAtMs = undefined;
    failureReason = undefined;
    lastUnavailableReason = reason;
    reducerRejectedLower = false;
  }

  // Evidence more than the writer skew ahead of the instant is unknown for good,
  // and an unknown, too old or overdue value is last known until supported again.
  function age(atMs: number): void {
    const overdue =
      lastSuccessAtMs !== undefined &&
      (atMs - lastSuccessAtMs > CODEX_FRESH_TTL_MS ||
        lastSuccessAtMs - atMs > WRITER_CLOCK_SKEW_TOLERANCE_MS);
    for (const hold of held()) {
      if (
        hold.evidenceAtMs !== undefined &&
        hold.evidenceAtMs - atMs > WRITER_CLOCK_SKEW_TOLERANCE_MS
      ) {
        hold.evidenceAtMs = undefined;
      }
      if (
        overdue ||
        hold.evidenceAtMs === undefined ||
        atMs - hold.evidenceAtMs > FRESHNESS_LIMIT_MS
      ) {
        hold.lastKnown = true;
      }
    }
  }

  // Same window (equal or unparseable reset) → a higher-or-equal used% supports the
  // hold; a NEWER reset → accept incoming as the new window, even when lower; an
  // OLDER reset or a lower in-window reading changes nothing. An omitted metric in a
  // valid probe clears that metric's hold — absence is real source state, not a cue
  // to retain a stale window. Only support moves the evidence time.
  function observe(metric: CodexMetric, candidate: SourceCandidate): Observation {
    const window = candidate[metric];
    if (window === undefined || window.usedPct === undefined) {
      delete holds[metric];
      return 'omitted';
    }
    const hold = holds[metric];
    const incomingResetMs = resetMsOf(window);
    const bothTimed = incomingResetMs !== undefined && hold?.resetMs !== undefined;
    if (
      hold === undefined ||
      (bothTimed && (incomingResetMs as number) > (hold.resetMs as number))
    ) {
      holds[metric] = {
        resetMs: incomingResetMs,
        resetsAt: window.resetsAt,
        usedPct: window.usedPct,
        leftPct: window.leftPct,
        evidenceAtMs: candidate.producedAtMs,
        lastKnown: false,
      };
      return 'supported';
    }
    if (bothTimed && (incomingResetMs as number) < (hold.resetMs as number)) {
      return 'rejected';
    }
    if (window.usedPct < hold.usedPct) {
      reducerRejectedLower = true;
      return 'rejected';
    }
    hold.usedPct = window.usedPct;
    if (window.leftPct !== undefined) {
      hold.leftPct =
        hold.leftPct === undefined ? window.leftPct : Math.min(hold.leftPct, window.leftPct);
    }
    hold.evidenceAtMs = candidate.producedAtMs;
    hold.lastKnown = false;
    return 'supported';
  }

  // The held value as one candidate: its own windows and reset times, the oldest
  // evidence of the metrics whose own window still applies (omitted when any of them
  // is unknown), and a reason only while one of them is last known. With no window
  // applying, the card shows no value and the oldest held evidence stays attached.
  function emitHeld(atMs: number, acceptedEvery: boolean): SourceCandidate {
    const all = held();
    const applicable = all.filter((hold) => !isWindowExpired(windowOf(hold), atMs));
    const counted = applicable.length > 0 ? applicable : all;
    const evidence = counted.map((hold) => hold.evidenceAtMs);
    const producedAtMs = evidence.every((at): at is number => at !== undefined)
      ? Math.min(...evidence)
      : undefined;
    const latched = applicable.some((hold) => hold.lastKnown);
    const latchedReason = failureReason ?? 'codex_probe_stale';
    if (applicable.length === 0) {
      lastStepRuleId = 'codex_retention_held_stale';
      lastAppliedReason = 'native_window_reset_pending';
      lastTier = 'stale';
    } else if (latched && failureReason !== undefined) {
      lastStepRuleId = 'codex_retention_retained_degraded';
      lastAppliedReason = failureReason;
      lastTier = 'retained';
    } else if (latched) {
      lastStepRuleId = 'codex_retention_held_stale';
      lastAppliedReason = 'codex_probe_stale';
      lastTier = 'stale';
    } else if (acceptedEvery) {
      lastStepRuleId = 'codex_retention_accepted_fresh';
      lastAppliedReason = undefined;
      lastTier = 'fresh';
    } else {
      lastStepRuleId = 'codex_retention_held_fresh';
      lastAppliedReason = undefined;
      lastTier = 'fresh';
    }
    const {
      session: _session,
      weekly: _weekly,
      producedAtMs: _producedAtMs,
      unavailableReason: _reason,
      ...rest
    } = base as SourceCandidate;
    const session = windowOf(holds.session);
    const weekly = windowOf(holds.weekly);
    return {
      ...rest,
      ...(producedAtMs !== undefined ? { producedAtMs } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(weekly !== undefined ? { weekly } : {}),
      ...(latched ? { unavailableReason: latchedReason, lastKnown: true as const } : {}),
    };
  }

  function injectedPending(reason: CockpitFieldReason, atMs: number): SourceCandidate {
    return {
      sourceTier: 'unknown',
      producedAtMs: atMs,
      scope: { provider: 'openai', agent: 'codex' },
      unavailableReason: reason,
    };
  }

  return {
    step(
      candidates: readonly SourceCandidate[],
      stepOptions: CodexProbeRetentionStepOptions = {},
    ): readonly SourceCandidate[] {
      const atMs = stepOptions.evaluatedAtMs ?? now().getTime();
      const codex = candidates.filter(isCodex);
      const others = candidates.filter((c) => !isCodex(c));

      if (stepOptions.resetRetainedProbeState === true) {
        clearHeldState(undefined);
      }

      // A DISABLED probe is AUTHORITATIVE. If any codex candidate
      //    this tick is the codex_probe_disabled blocker, the probe is off — drop ALL
      //    retained state (last value, freshness anchor, conservative holds, remembered
      //    reason) so a prior timeout/valid can NEVER surface as the disabled card, and
      //    pass the honest disabled blocker through unchanged. Zero spawn is enforced
      //    upstream by the loop's probeDue gate; this gate never spawns.
      const disabled = codex.find((c) => c.unavailableReason === 'codex_probe_disabled');
      if (disabled !== undefined) {
        clearHeldState('codex_probe_disabled');
        lastStepRuleId = 'codex_retention_passed_blocker';
        lastAppliedReason = 'codex_probe_disabled';
        lastTier = 'none';
        return [...others, disabled];
      }

      age(atMs);

      // 1) A valid codex result this tick: each metric it supports takes its value
      //    and evidence; a lower or older-window reading confirms nothing.
      const valid = codex.find(isValidCodexValue);
      if (valid !== undefined) {
        const session = observe('session', valid);
        const weekly = observe('weekly', valid);
        base = valid;
        lastSuccessAtMs = atMs;
        failureReason = undefined;
        age(atMs);
        const acceptedEvery = session !== 'rejected' && weekly !== 'rejected';
        return [...others, emitHeld(atMs, acceptedEvery)];
      }

      // 2) A failed attempt: a blocker, a valueless result, or a probe that ran to
      //    its end without producing a codex candidate.
      const blocker = codex.find(isCodexBlocker);
      const valueless = blocker === undefined && codex.length > 0;
      const attemptedWithoutCandidate = codex.length === 0 && stepOptions.probeAttempted === true;
      if (held().length > 0 && (blocker !== undefined || valueless || attemptedWithoutCandidate)) {
        failureReason =
          blocker !== undefined
            ? retentionReasonFor(blocker.unavailableReason)
            : valueless
              ? 'codex_probe_no_data_after_valid'
              : 'codex_probe_temporarily_unavailable';
        for (const hold of held()) {
          hold.lastKnown = true;
        }
        return [...others, emitHeld(atMs, false)];
      }
      if (blocker !== undefined) {
        // Never had a value — pass the honest blocker through unchanged and
        // remember its reason for any later no-candidate tick.
        lastUnavailableReason = blocker.unavailableReason;
        lastStepRuleId = 'codex_retention_passed_blocker';
        lastAppliedReason = blocker.unavailableReason;
        lastTier = 'none';
        return [...others, blocker];
      }
      if (attemptedWithoutCandidate) {
        // Never valid and the attempt failed: never report it as not yet run.
        lastUnavailableReason = 'codex_probe_failed';
      }

      // 3) No probe this tick (or a never-valid failure without a blocker): the held
      //    value is re-emitted at its own evidence time, never the read time.
      if (held().length > 0) {
        return [...others, emitHeld(atMs, false)];
      }
      if (probeEnabled) {
        // Enabled but never-valid → inject an honest pending/last-unavailable
        // candidate, NOT a not-configured blank.
        const reason = lastUnavailableReason ?? 'codex_probe_pending';
        lastStepRuleId = 'codex_retention_injected_pending';
        lastAppliedReason = reason;
        lastTier = 'none';
        return [...others, injectedPending(reason, atMs)];
      }
      // Probe disabled and no codex candidate — never fabricate (the gatherer's
      // codex_probe_disabled is the authoritative disabled card). Pass through.
      lastStepRuleId = 'codex_retention_passed_through';
      lastAppliedReason = undefined;
      lastTier = 'none';
      return candidates;
    },
    diagnosticsSnapshot(): CodexProbeRetentionDiagnosticsSnapshot {
      const hasValid = held().length > 0;
      const lastProbeAgeBucketSeconds =
        lastSuccessAtMs === undefined
          ? undefined
          : Math.round((now().getTime() - lastSuccessAtMs) / 1000);
      const hasSession = holds.session !== undefined;
      const hasWeekly = holds.weekly !== undefined;
      const windowUsed: CodexWindowUsed =
        hasSession && hasWeekly
          ? 'both'
          : hasSession
            ? 'session-5h'
            : hasWeekly
              ? 'weekly'
              : 'none';
      return {
        probeEnabled,
        hasLastKnownValid: hasValid,
        lastStepRuleId,
        lastAppliedReason,
        lastProbeAgeBucketSeconds,
        // The tier the last step decided, so diagnostics agree with the card.
        freshnessTier: hasValid ? lastTier : 'none',
        windowUsed,
        resetAtPresent: held().some((hold) => hold.resetMs !== undefined),
        reducerRejectedLower,
      };
    },
  };
}
