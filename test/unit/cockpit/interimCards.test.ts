// The cards shown while the cockpit loop is replaced or after its setup failed,
// one test per row of the interim-card table, built by the production
// buildInterimCards from the settings each row names. `previous` is what a loop
// had posted before; the builder never sees it, so nothing it held can return.

import * as assert from 'node:assert/strict';
import {
  buildInterimCards,
  type InterimCardSettings,
} from '../../../src/cockpit/cockpitInterimCards';
import {
  buildGaugeCardViewModels,
  cardsCarryCodexValue,
  type GaugeCardViewModel,
  type GaugeViewModel,
} from '../../../src/cockpit/GaugeCardViewModel';
import {
  type ProviderCardVisibility,
  visibleAgentsForCardVisibility,
} from '../../../src/cockpit/providerCardVisibility';
import {
  cockpitStatusIsWarning,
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

function settingsOf(input: Interim): InterimCardSettings {
  return {
    'tokenGauge.display.cards.claude.visible': input.visibility.claude,
    'tokenGauge.display.cards.codex.visible': input.visibility.codex,
    'tokenGauge.providers.codex.nativeStatusProbe': input.probeSetting,
    'tokenGauge.claude.statuslineSnapshotPath': input.claudeSnapshotPath,
  };
}

function interim(input: Interim): GaugeCardViewModel[] {
  return buildInterimCards({ settings: settingsOf(input), setupFailed: input.setupFailed, now });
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

// A Claude value near its limit, with a reset two hours ahead: the card's
// subLabel carries a countdown and its risk paints the status bar warning.
function postedNearLimit(): GaugeCardViewModel[] {
  return buildGaugeCardViewModels({
    candidates: [
      {
        sourceTier: 'statusline_snapshot',
        producedAtMs: NOW.getTime(),
        scope: { provider: 'anthropic', agent: 'claude-code', model: 'claude-opus-4' },
        confidence: 'high',
        session: { usedPct: 85, resetsAt: new Date(NOW.getTime() + 2 * 3_600_000).toISOString() },
        model: 'claude-opus-4',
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

function assertNoClaudeValue(cards: readonly GaugeCardViewModel[]): void {
  const claude = card(cards, 'claude-code');
  assertNoValue(claude);
  assert.equal(claude.reason, 'no_candidate');
  assert.equal(claude.risk, 'unavailable');
  for (const gauge of gauges(claude)) assert.equal(gauge.subLabel, undefined, 'a reset label');
  const bar = formatCockpitStatusBarText(cards);
  assert.ok(!/Claude \d+%/.test(bar), `a Claude percentage in "${bar}"`);
  assert.equal(cockpitStatusIsWarning(cards), false, 'the warning background is on');
}

const FAILED_AND_REBUILDING = [false, true] as const;

suite('Interim cards after invalidation and after a failed setup', () => {
  test('IC-1 Codex consent off: codex_probe_disabled and `Codex off`, rebuilding and failed', () => {
    for (const setupFailed of FAILED_AND_REBUILDING) {
      const cards = interim({
        visibility: BOTH,
        probeSetting: false,
        setupFailed,
        claudeSnapshotPath: SNAPSHOT_SETTING,
      });
      const codex = card(cards, 'codex');
      assert.equal(codex.reason, 'codex_probe_disabled', `setupFailed=${setupFailed}`);
      assert.equal(codex.freshness, 'unavailable');
      assert.match(formatCockpitStatusBarText(cards), / · Codex off$/);
      assert.equal(cardsCarryCodexValue(cards), false);
    }
  });

  test('IC-2 Codex consent on: codex_probe_pending while rebuilding, codex_native_status_unavailable after a failed setup', () => {
    const rebuilding = interim({
      visibility: BOTH,
      probeSetting: true,
      setupFailed: false,
      claudeSnapshotPath: SNAPSHOT_SETTING,
    });
    assert.equal(card(rebuilding, 'codex').reason, 'codex_probe_pending');
    assert.match(formatCockpitStatusBarText(rebuilding), / · Codex pending$/);

    const failed = interim({
      visibility: BOTH,
      probeSetting: true,
      setupFailed: true,
      claudeSnapshotPath: SNAPSHOT_SETTING,
    });
    assert.equal(card(failed, 'codex').reason, 'codex_native_status_unavailable');
    assert.match(formatCockpitStatusBarText(failed), / · Codex n\/a$/);
    assert.equal(cardsCarryCodexValue(rebuilding), false);
    assert.equal(cardsCarryCodexValue(failed), false);
  });

  test('IC-3 Codex hidden: no Codex card, also when the previous list had one', () => {
    const previous = { cards: postedWithValues(), claudeSnapshotPath: SNAPSHOT_SETTING };
    assert.ok(previous.cards.some((c) => c.agent === 'codex'));
    for (const probeSetting of [false, true]) {
      for (const setupFailed of FAILED_AND_REBUILDING) {
        const cards = interim({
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

  test('IC-4′ a replacement after a Claude value with a countdown and a warning risk: no Claude value, no countdown, no warning', () => {
    const previous = { cards: postedNearLimit(), claudeSnapshotPath: SNAPSHOT_SETTING };
    const shown = card(previous.cards, 'claude-code');
    assert.equal(shown.session.usedPct, 85);
    assert.match(shown.session.subLabel ?? '', /resets .* · in /);
    assert.equal(shown.risk, 'warning');
    assert.equal(cockpitStatusIsWarning(previous.cards), true);
    for (const visibility of [BOTH, CLAUDE_ONLY]) {
      const cards = interim({
        visibility,
        probeSetting: true,
        setupFailed: false,
        claudeSnapshotPath: SNAPSHOT_SETTING,
        previous,
      });
      assertNoClaudeValue(cards);
    }
  });

  test('IC-4″ the same after a failed setup, and unchanged on a later read', () => {
    const previous = { cards: postedNearLimit(), claudeSnapshotPath: SNAPSHOT_SETTING };
    for (const visibility of [BOTH, CLAUDE_ONLY]) {
      const input = {
        visibility,
        probeSetting: true,
        setupFailed: true,
        claudeSnapshotPath: SNAPSHOT_SETTING,
        previous,
      };
      const cards = interim(input);
      assertNoClaudeValue(cards);
      const later = buildInterimCards({
        settings: settingsOf(input),
        setupFailed: true,
        now: () => new Date(NOW.getTime() + 6 * 3_600_000),
      });
      assert.deepEqual(later, cards, 'the failed-setup interim depends on no clock');
    }
  });

  test('IC-5 Claude otherwise: statusline_snapshot_not_configured without a path, else no_candidate', () => {
    const previous = { cards: postedWithValues(), claudeSnapshotPath: SNAPSHOT_SETTING };
    for (const setupFailed of FAILED_AND_REBUILDING) {
      for (const claudeSnapshotPath of [undefined, '']) {
        const cards = interim({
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
      const changedPath = interim({
        visibility: BOTH,
        probeSetting: false,
        setupFailed,
        claudeSnapshotPath: 'other-snapshot.json',
        previous,
      });
      assert.equal(card(changedPath, 'claude-code').reason, 'no_candidate');
      assertNoValue(card(changedPath, 'claude-code'));
      const noPrevious = interim({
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
            const both = interim({ ...base, visibility: BOTH });
            assert.deepEqual(
              both.map((c) => c.agent),
              ['claude-code', 'codex'],
            );
            const claude = interim({ ...base, visibility: CLAUDE_ONLY });
            assert.deepEqual(
              claude.map((c) => c.agent),
              ['claude-code'],
            );
            const codex = interim({ ...base, visibility: CODEX_ONLY });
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
        const cards = interim({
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
        const cards = interim({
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
        const cards = interim({
          visibility,
          probeSetting,
          setupFailed,
          claudeSnapshotPath: SNAPSHOT_SETTING,
          previous,
        });
        const codex = card(cards, 'codex');
        assertNoValue(codex);
        assert.equal(codex.freshness, 'unavailable');
        assert.equal(cardsCarryCodexValue(cards), false);
        const bar = formatCockpitStatusBarText(cards);
        assert.ok(!/Codex \d+%/.test(bar), `a Codex percentage in "${bar}"`);
        if (visibility === BOTH) assert.ok(bar.endsWith(` · ${hint}`), bar);
      }
    }
  });
});
