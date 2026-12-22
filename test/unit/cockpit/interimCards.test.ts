// The cards shown while the cockpit loop is replaced or after its setup failed,
// one test per row of the interim-card table. They are built the way
// extension.ts builds them: blocker candidates for the cards visible under the
// current settings through buildGaugeCardViewModels, plus Claude's last value
// re-marked by markCardsTemporarilyUnavailable when Claude is still visible and
// read from the same snapshot setting.

import * as assert from 'node:assert/strict';
import {
  buildGaugeCardViewModels,
  type GaugeCardViewModel,
  type GaugeViewModel,
  markCardsTemporarilyUnavailable,
} from '../../../src/cockpit/GaugeCardViewModel';
import {
  codexProbeVisibleForCockpit,
  type ProviderCardVisibility,
  visibleAgentsForCardVisibility,
} from '../../../src/cockpit/providerCardVisibility';
import type { CockpitFieldReason } from '../../../src/core/cockpit/CockpitState';
import type { SourceCandidate } from '../../../src/core/cockpit/SourcePriorityResolver';
import {
  formatCockpitStatusBarText,
  NEUTRAL_STATUS_BAR_TEXT,
} from '../../../src/status/StatusBarUsageItem';

const NOW = new Date('2026-06-12T12:00:00.000Z');
const now = (): Date => NOW;
const SNAPSHOT_SETTING = 'statusline-snapshot.json';
const BOTH: ProviderCardVisibility = { claude: true, codex: true };
const CLAUDE_ONLY: ProviderCardVisibility = { claude: true, codex: false };
const CODEX_ONLY: ProviderCardVisibility = { claude: false, codex: true };
const NONE: ProviderCardVisibility = { claude: false, codex: false };

interface Interim {
  readonly visibility: ProviderCardVisibility;
  readonly probeSetting: boolean;
  readonly setupFailed: boolean;
  readonly claudeSnapshotPath: unknown;
  readonly previous?: {
    readonly cards: readonly GaugeCardViewModel[];
    readonly claudeSnapshotPath: unknown;
  };
}

function blocker(agent: 'claude-code' | 'codex', reason: CockpitFieldReason): SourceCandidate {
  return {
    sourceTier: 'unknown',
    producedAtMs: 0,
    scope: { provider: agent === 'codex' ? 'openai' : 'anthropic', agent },
    unavailableReason: reason,
  };
}

function hasValue(card: GaugeCardViewModel): boolean {
  return [card.session, card.weekly, card.context].some((gauge) => gauge.usedPct !== undefined);
}

function interimCards(input: Interim): GaugeCardViewModel[] {
  const { visibility } = input;
  const probeEnabled = codexProbeVisibleForCockpit(input.probeSetting, visibility);
  const blockers: SourceCandidate[] = [];
  if (visibility.codex) {
    blockers.push(
      blocker(
        'codex',
        !probeEnabled
          ? 'codex_probe_disabled'
          : input.setupFailed
            ? 'codex_native_status_unavailable'
            : 'codex_probe_pending',
      ),
    );
  }
  if (visibility.claude) {
    const path = input.claudeSnapshotPath;
    blockers.push(
      blocker(
        'claude-code',
        typeof path === 'string' && path.length > 0
          ? 'no_candidate'
          : 'statusline_snapshot_not_configured',
      ),
    );
  }
  const cards = buildGaugeCardViewModels({
    candidates: blockers,
    configuredAgents: visibleAgentsForCardVisibility(visibility),
    now,
  });
  const previous = input.previous;
  const keptClaude =
    visibility.claude &&
    previous !== undefined &&
    previous.claudeSnapshotPath === input.claudeSnapshotPath
      ? previous.cards.find((card) => card.agent === 'claude-code' && hasValue(card))
      : undefined;
  return keptClaude === undefined
    ? cards
    : cards.map((card) =>
        card.agent === 'claude-code' ? markCardsTemporarilyUnavailable([keptClaude])[0] : card,
      );
}

// What a working loop posted before the change: both cards with values.
function postedWithValues(): GaugeCardViewModel[] {
  return buildGaugeCardViewModels({
    candidates: [
      {
        sourceTier: 'statusline_snapshot',
        producedAtMs: NOW.getTime(),
        scope: { provider: 'anthropic', agent: 'claude-code', model: 'claude-opus-4' },
        confidence: 'high',
        session: { usedPct: 42 },
        weekly: { usedPct: 40 },
        context: { usedPct: 30 },
        model: 'claude-opus-4',
      },
      {
        sourceTier: 'codex_status_snapshot',
        producedAtMs: NOW.getTime(),
        scope: { provider: 'openai', agent: 'codex' },
        confidence: 'high',
        session: { usedPct: 12 },
        weekly: { usedPct: 5 },
      },
    ],
    configuredAgents: ['claude-code', 'codex'],
    now,
  });
}

function card(cards: readonly GaugeCardViewModel[], agent: string): GaugeCardViewModel {
  const found = cards.find((candidate) => candidate.agent === agent);
  assert.ok(found, `expected a ${agent} card`);
  return found;
}

function gauges(c: GaugeCardViewModel): GaugeViewModel[] {
  return [c.session, c.weekly, c.context];
}

function assertNoValue(c: GaugeCardViewModel): void {
  for (const gauge of gauges(c)) {
    assert.equal(gauge.usedPct, undefined, `${c.agent} carries a value`);
    assert.equal(gauge.leftPct, undefined, `${c.agent} carries a value`);
  }
}

const FAILED_AND_REBUILDING = [false, true] as const;

suite('Interim cards after invalidation and after a failed setup', () => {
  test('IC-1 Codex consent off: codex_probe_disabled and `Codex off`, rebuilding and failed', () => {
    for (const setupFailed of FAILED_AND_REBUILDING) {
      const cards = interimCards({
        visibility: BOTH,
        probeSetting: false,
        setupFailed,
        claudeSnapshotPath: SNAPSHOT_SETTING,
      });
      const codex = card(cards, 'codex');
      assert.equal(codex.reason, 'codex_probe_disabled', `setupFailed=${setupFailed}`);
      assert.equal(codex.freshness, 'unavailable');
      assert.match(formatCockpitStatusBarText(cards), / · Codex off$/);
    }
  });

  test('IC-2 Codex consent on: codex_probe_pending while rebuilding, codex_native_status_unavailable after a failed setup', () => {
    const rebuilding = interimCards({
      visibility: BOTH,
      probeSetting: true,
      setupFailed: false,
      claudeSnapshotPath: SNAPSHOT_SETTING,
    });
    assert.equal(card(rebuilding, 'codex').reason, 'codex_probe_pending');
    assert.match(formatCockpitStatusBarText(rebuilding), / · Codex pending$/);

    const failed = interimCards({
      visibility: BOTH,
      probeSetting: true,
      setupFailed: true,
      claudeSnapshotPath: SNAPSHOT_SETTING,
    });
    assert.equal(card(failed, 'codex').reason, 'codex_native_status_unavailable');
    assert.match(formatCockpitStatusBarText(failed), / · Codex n\/a$/);
  });

  test('IC-3 Codex hidden: no Codex card, also when the previous list had one', () => {
    const previous = { cards: postedWithValues(), claudeSnapshotPath: SNAPSHOT_SETTING };
    assert.ok(previous.cards.some((c) => c.agent === 'codex'));
    for (const probeSetting of [false, true]) {
      for (const setupFailed of FAILED_AND_REBUILDING) {
        const cards = interimCards({
          visibility: CLAUDE_ONLY,
          probeSetting,
          setupFailed,
          claudeSnapshotPath: SNAPSHOT_SETTING,
          previous,
        });
        assert.deepEqual(
          cards.map((c) => c.agent),
          ['claude-code'],
        );
        assert.ok(!formatCockpitStatusBarText(cards).includes('Codex'));
      }
    }
  });

  test('IC-4 Claude visible, same snapshot setting, previous value: kept and marked last-known', () => {
    const previous = { cards: postedWithValues(), claudeSnapshotPath: SNAPSHOT_SETTING };
    for (const setupFailed of FAILED_AND_REBUILDING) {
      const cards = interimCards({
        visibility: CLAUDE_ONLY,
        probeSetting: false,
        setupFailed,
        claudeSnapshotPath: SNAPSHOT_SETTING,
        previous,
      });
      const claude = card(cards, 'claude-code');
      assert.deepEqual(
        gauges(claude).map((gauge) => [gauge.usedPct, gauge.state, gauge.reason]),
        [
          [42, 'degraded', 'native_temporarily_unavailable'],
          [40, 'degraded', 'native_temporarily_unavailable'],
          [30, 'degraded', 'native_temporarily_unavailable'],
        ],
      );
      assert.equal(claude.freshness, 'degraded');
      assert.equal(claude.reason, 'native_temporarily_unavailable');
      assert.equal(formatCockpitStatusBarText(cards), 'TG: Claude 42% 5h (last known)');

      const withCodex = interimCards({
        visibility: BOTH,
        probeSetting: true,
        setupFailed,
        claudeSnapshotPath: SNAPSHOT_SETTING,
        previous,
      });
      assert.match(formatCockpitStatusBarText(withCodex), /^TG: Claude 42% 5h \(last known\) · /);
    }
  });

  test('IC-5 Claude otherwise: statusline_snapshot_not_configured without a path, else no_candidate', () => {
    const previous = { cards: postedWithValues(), claudeSnapshotPath: SNAPSHOT_SETTING };
    for (const setupFailed of FAILED_AND_REBUILDING) {
      for (const claudeSnapshotPath of [undefined, '']) {
        const cards = interimCards({
          visibility: BOTH,
          probeSetting: false,
          setupFailed,
          claudeSnapshotPath,
          previous,
        });
        const claude = card(cards, 'claude-code');
        assert.equal(claude.reason, 'statusline_snapshot_not_configured');
        assertNoValue(claude);
      }
      const changedPath = interimCards({
        visibility: BOTH,
        probeSetting: false,
        setupFailed,
        claudeSnapshotPath: 'other-snapshot.json',
        previous,
      });
      assert.equal(card(changedPath, 'claude-code').reason, 'no_candidate');
      assertNoValue(card(changedPath, 'claude-code'));
      const noPrevious = interimCards({
        visibility: BOTH,
        probeSetting: false,
        setupFailed,
        claudeSnapshotPath: SNAPSHOT_SETTING,
      });
      assert.equal(card(noPrevious, 'claude-code').reason, 'no_candidate');
      assertNoValue(card(noPrevious, 'claude-code'));
      assert.match(formatCockpitStatusBarText(noPrevious), /^TG: Claude — · Codex off$/);
    }
  });

  test('IC-6 never an empty list while a card is visible; one visible card gives exactly that card', () => {
    const previousLists = [
      undefined,
      { cards: postedWithValues(), claudeSnapshotPath: SNAPSHOT_SETTING },
    ];
    for (const previous of previousLists) {
      for (const probeSetting of [false, true]) {
        for (const setupFailed of FAILED_AND_REBUILDING) {
          for (const claudeSnapshotPath of [undefined, SNAPSHOT_SETTING]) {
            const base = { probeSetting, setupFailed, claudeSnapshotPath, previous };
            const both = interimCards({ ...base, visibility: BOTH });
            assert.deepEqual(
              both.map((c) => c.agent),
              ['claude-code', 'codex'],
            );
            const claude = interimCards({ ...base, visibility: CLAUDE_ONLY });
            assert.deepEqual(
              claude.map((c) => c.agent),
              ['claude-code'],
            );
            const codex = interimCards({ ...base, visibility: CODEX_ONLY });
            assert.deepEqual(
              codex.map((c) => c.agent),
              ['codex'],
            );
            for (const cards of [both, claude, codex]) {
              assert.notEqual(formatCockpitStatusBarText(cards), NEUTRAL_STATUS_BAR_TEXT);
            }
          }
        }
      }
    }
  });

  test('IC-7 Claude hidden by the change: the previous Claude value is not re-marked into view', () => {
    const previous = { cards: postedWithValues(), claudeSnapshotPath: SNAPSHOT_SETTING };
    for (const probeSetting of [false, true]) {
      for (const setupFailed of FAILED_AND_REBUILDING) {
        const cards = interimCards({
          visibility: CODEX_ONLY,
          probeSetting,
          setupFailed,
          claudeSnapshotPath: SNAPSHOT_SETTING,
          previous,
        });
        assert.deepEqual(
          cards.map((c) => c.agent),
          ['codex'],
        );
        assertNoValue(card(cards, 'codex'));
      }
    }
  });

  test('IC-8 both cards hidden: the interim list is [], the same no-cards list a loop posts for these settings', () => {
    const previous = { cards: postedWithValues(), claudeSnapshotPath: SNAPSHOT_SETTING };
    const loopList = buildGaugeCardViewModels({
      candidates: [],
      configuredAgents: visibleAgentsForCardVisibility(NONE),
      now,
    });
    assert.deepEqual(loopList, []);
    for (const probeSetting of [false, true]) {
      for (const setupFailed of FAILED_AND_REBUILDING) {
        const cards = interimCards({
          visibility: NONE,
          probeSetting,
          setupFailed,
          claudeSnapshotPath: SNAPSHOT_SETTING,
          previous,
        });
        assert.deepEqual(cards, loopList);
        assert.equal(formatCockpitStatusBarText(cards), NEUTRAL_STATUS_BAR_TEXT);
      }
    }
  });

  test('IC-9 consent withdrawn or superseded after a Codex value: the interim Codex card carries no value', () => {
    const previous = { cards: postedWithValues(), claudeSnapshotPath: SNAPSHOT_SETTING };
    assert.equal(card(previous.cards, 'codex').session.usedPct, 12, 'a Codex value was shown');
    const cases = [
      { probeSetting: false, setupFailed: false, hint: 'Codex off' },
      { probeSetting: false, setupFailed: true, hint: 'Codex off' },
      { probeSetting: true, setupFailed: false, hint: 'Codex pending' },
      { probeSetting: true, setupFailed: true, hint: 'Codex n/a' },
    ];
    for (const { probeSetting, setupFailed, hint } of cases) {
      for (const visibility of [BOTH, CODEX_ONLY]) {
        const cards = interimCards({
          visibility,
          probeSetting,
          setupFailed,
          claudeSnapshotPath: SNAPSHOT_SETTING,
          previous,
        });
        const codex = card(cards, 'codex');
        assertNoValue(codex);
        assert.equal(codex.freshness, 'unavailable');
        const bar = formatCockpitStatusBarText(cards);
        assert.ok(!/Codex \d+%/.test(bar), `a Codex percentage in "${bar}"`);
        if (visibility === BOTH) assert.ok(bar.endsWith(` · ${hint}`), bar);
      }
    }
  });
});
