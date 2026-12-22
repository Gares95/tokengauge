// Pins how Claude presents an expired rate-limit window today, through the real
// refresh loop, Claude stability gate, stabilization pass, card builder and
// status-bar text, composed as the extension composes them. The literals record
// the existing presentation; changing any of them is a separate decision, never
// a side effect of Codex work.
//
// Only an expired window carries a reset time, so no literal depends on the
// local time zone or date format.

import * as assert from 'node:assert/strict';
import { createClaudeSnapshotStabilityGate } from '../../../src/cockpit/ClaudeSnapshotStabilityGate';
import { createCockpitStabilizationPass } from '../../../src/cockpit/CockpitStabilizationPass';
import type { GaugeCardViewModel } from '../../../src/cockpit/GaugeCardViewModel';
import { createNativeStatusRefreshLoop } from '../../../src/cockpit/NativeStatusRefreshLoop';
import type { SourceCandidate } from '../../../src/core/cockpit/SourcePriorityResolver';
import {
  buildCockpitStatusTooltip,
  formatCockpitStatusBarText,
} from '../../../src/status/StatusBarUsageItem';

const NOW_MS = Date.parse('2026-06-11T12:00:00.000Z');
const SECOND = 1000;
const MINUTE = 60 * SECOND;

interface LimitWindow {
  readonly usedPct: number;
  readonly leftPct: number;
  readonly resetsAt?: string;
}

interface Tick {
  readonly atMs: number;
  readonly candidates: readonly SourceCandidate[];
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function statusline(
  producedAtMs: number,
  session: LimitWindow,
  weekly: LimitWindow,
): SourceCandidate {
  return {
    sourceTier: 'statusline_snapshot',
    producedAtMs,
    scope: { provider: 'anthropic', agent: 'claude-code', model: 'claude-opus-4' },
    confidence: 'high',
    session,
    weekly,
    model: 'claude-opus-4',
  };
}

async function presentClaude(ticks: readonly Tick[]): Promise<GaugeCardViewModel[]> {
  const [first] = ticks;
  assert.ok(first !== undefined, 'at least one tick');
  let clockMs = first.atMs;
  let current = first.candidates;
  const now = (): Date => new Date(clockMs);
  const gate = createClaudeSnapshotStabilityGate({ now });
  const pass = createCockpitStabilizationPass({ now });
  const posts: GaugeCardViewModel[][] = [];
  const loop = createNativeStatusRefreshLoop({
    snapshotPaths: [],
    configuredAgents: ['claude-code'],
    gatherCandidates: async () => gate.step(current),
    probeEnabled: false,
    transformCandidates: (merged, context) =>
      pass.step(gate.settle(merged, context.evaluatedAtMs), context.evaluatedAtMs),
    pollIntervalSeconds: 15,
    post: (viewModels) => {
      posts.push(viewModels);
    },
    now,
    setIntervalFn: () => ({}),
    clearIntervalFn: () => {},
  });
  for (const tick of ticks) {
    clockMs = tick.atMs;
    current = tick.candidates;
    await loop.refresh('poll');
  }
  loop.dispose();
  const cards = posts.at(-1);
  assert.ok(cards !== undefined, 'the loop posted no cards');
  return cards;
}

interface Expected {
  readonly freshness: GaugeCardViewModel['freshness'];
  readonly reason: GaugeCardViewModel['reason'];
  readonly session: Pick<GaugeCardViewModel['session'], 'state' | 'reason'>;
  readonly weekly: Pick<GaugeCardViewModel['weekly'], 'state' | 'reason'>;
  readonly bar: string;
  readonly tooltip: readonly string[];
}

function assertPresentation(cards: GaugeCardViewModel[], expected: Expected): void {
  const card = cards.find((c) => c.agent === 'claude-code');
  assert.ok(card !== undefined, 'no Claude card');
  assert.equal(card.freshness, expected.freshness);
  assert.equal(card.reason, expected.reason);
  assert.deepEqual({ state: card.session.state, reason: card.session.reason }, expected.session);
  assert.deepEqual({ state: card.weekly.state, reason: card.weekly.reason }, expected.weekly);
  assert.equal(formatCockpitStatusBarText(cards), expected.bar);
  assert.equal(buildCockpitStatusTooltip(cards), expected.tooltip.join('\n'));
}

const TOOLTIP_FOOTER = [
  'Click to open the TokenGauge Cockpit.',
  'For technical details, run TokenGauge: Cockpit Diagnostics.',
];

suite('Claude window expiry — pinned presentation', () => {
  test('CL-1 weekly window expired, session fresh', async () => {
    const cards = await presentClaude([
      {
        atMs: NOW_MS,
        candidates: [
          statusline(
            NOW_MS - 10 * SECOND,
            { usedPct: 42, leftPct: 58 },
            { usedPct: 70, leftPct: 30, resetsAt: isoAt(NOW_MS - 60 * MINUTE) },
          ),
        ],
      },
    ]);
    assertPresentation(cards, {
      freshness: 'fresh',
      reason: undefined,
      session: { state: 'fresh', reason: undefined },
      weekly: { state: 'unavailable', reason: 'native_window_reset_pending' },
      bar: 'TG: Claude 42% 5h',
      tooltip: [
        'TokenGauge',
        'Claude Code (claude-opus-4)',
        '  5-hour: 42% used',
        '  Reported by Claude Code; not an official billing total.',
        ...TOOLTIP_FOOTER,
      ],
    });
  });

  test('CL-2 session window expired, weekly fresh', async () => {
    const cards = await presentClaude([
      {
        atMs: NOW_MS,
        candidates: [
          statusline(
            NOW_MS - 10 * SECOND,
            { usedPct: 80, leftPct: 20, resetsAt: isoAt(NOW_MS - 60 * MINUTE) },
            { usedPct: 30, leftPct: 70 },
          ),
        ],
      },
    ]);
    assertPresentation(cards, {
      freshness: 'unavailable',
      reason: 'native_window_reset_pending',
      session: { state: 'unavailable', reason: 'native_window_reset_pending' },
      weekly: { state: 'fresh', reason: undefined },
      bar: 'TG: Claude —',
      tooltip: [
        'TokenGauge',
        'Claude Code (claude-opus-4)',
        '  Weekly: 30% used',
        ...TOOLTIP_FOOTER,
      ],
    });
  });

  test('CL-3 value held after the statusLine disappears, on the tick the weekly window expires', async () => {
    const cards = await presentClaude([
      {
        atMs: NOW_MS,
        candidates: [
          statusline(
            NOW_MS - 5 * SECOND,
            { usedPct: 60, leftPct: 40 },
            { usedPct: 70, leftPct: 30, resetsAt: isoAt(NOW_MS + 30 * SECOND) },
          ),
        ],
      },
      // Past the absent-read grace, so the gate holds the value as
      // native_temporarily_unavailable.
      { atMs: NOW_MS + 60 * SECOND, candidates: [] },
    ]);
    assertPresentation(cards, {
      freshness: 'fresh',
      reason: undefined,
      session: { state: 'fresh', reason: undefined },
      weekly: { state: 'unavailable', reason: 'native_window_reset_pending' },
      bar: 'TG: Claude 60% 5h',
      tooltip: [
        'TokenGauge',
        'Claude Code (claude-opus-4)',
        '  5-hour: 60% used',
        '  Reported by Claude Code; not an official billing total.',
        ...TOOLTIP_FOOTER,
      ],
    });
  });

  test('CL-4 evidence older than 5 minutes, weekly window expired', async () => {
    const cards = await presentClaude([
      {
        atMs: NOW_MS,
        candidates: [
          statusline(
            NOW_MS - 6 * MINUTE,
            { usedPct: 50, leftPct: 50 },
            { usedPct: 70, leftPct: 30, resetsAt: isoAt(NOW_MS - 60 * MINUTE) },
          ),
        ],
      },
    ]);
    assertPresentation(cards, {
      freshness: 'stale',
      reason: 'native_status_stale',
      session: { state: 'stale', reason: 'native_status_stale' },
      weekly: { state: 'unavailable', reason: 'native_window_reset_pending' },
      bar: 'TG: Claude 50% 5h (last known)',
      tooltip: [
        'TokenGauge',
        'Claude Code (claude-opus-4)',
        '  5-hour: 50% used (last known)',
        '  Reported by Claude Code; not an official billing total.',
        ...TOOLTIP_FOOTER,
      ],
    });
  });

  test('CL-5 every window expired', async () => {
    const cards = await presentClaude([
      {
        atMs: NOW_MS,
        candidates: [
          statusline(
            NOW_MS - 10 * SECOND,
            { usedPct: 80, leftPct: 20, resetsAt: isoAt(NOW_MS - 120 * MINUTE) },
            { usedPct: 70, leftPct: 30, resetsAt: isoAt(NOW_MS - 60 * MINUTE) },
          ),
        ],
      },
    ]);
    assertPresentation(cards, {
      freshness: 'unavailable',
      reason: 'native_window_reset_pending',
      session: { state: 'unavailable', reason: 'native_window_reset_pending' },
      weekly: { state: 'unavailable', reason: 'native_window_reset_pending' },
      bar: 'TG: Claude —',
      tooltip: [
        'TokenGauge',
        'Claude Code (claude-opus-4)',
        '  No usage window is available yet.',
        ...TOOLTIP_FOOTER,
      ],
    });
  });
});
