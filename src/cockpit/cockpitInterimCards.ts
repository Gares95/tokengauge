// The cards shown while the cockpit loop is being replaced or after its setup
// failed, so the obsolete cards never look current. Built from the current
// settings only: a hidden card stays hidden, no Codex value is carried over,
// and Claude's last value is kept, marked last-known, only while Claude is
// visible and read from the same snapshot setting. An empty list is posted only
// when both cards are hidden; with a card visible it would show the first-run
// screen.

import type { SourceCandidate } from '../core/cockpit/SourcePriorityResolver';
import type { DiagnosticsEntryInput } from '../core/diagnostics/DiagnosticsService';
import { classifyActivationFailure } from '../core/diagnostics/errors';
import {
  buildGaugeCardViewModels,
  type GaugeCardViewModel,
  markCardsTemporarilyUnavailable,
} from './GaugeCardViewModel';
import {
  codexProbeVisibleForCockpit,
  resolveProviderCardVisibility,
  visibleAgentsForCardVisibility,
} from './providerCardVisibility';

export interface InterimCardSettings {
  readonly 'tokenGauge.display.cards.claude.visible': unknown;
  readonly 'tokenGauge.display.cards.codex.visible': unknown;
  readonly 'tokenGauge.providers.codex.nativeStatusProbe': unknown;
  readonly 'tokenGauge.claude.statuslineSnapshotPath': unknown;
}

export interface PostedCockpitCards {
  readonly cards: readonly GaugeCardViewModel[];
  readonly claudeSnapshotPath: unknown;
}

export interface BuildInterimCardsOptions {
  readonly settings: InterimCardSettings;
  readonly setupFailed: boolean;
  readonly now: () => Date;
  readonly previous?: PostedCockpitCards;
}

export function buildInterimCards(options: BuildInterimCardsOptions): GaugeCardViewModel[] {
  const { settings, setupFailed, previous } = options;
  const cardVisibility = resolveProviderCardVisibility({
    claude: settings['tokenGauge.display.cards.claude.visible'],
    codex: settings['tokenGauge.display.cards.codex.visible'],
  });
  const probeEnabled = codexProbeVisibleForCockpit(
    settings['tokenGauge.providers.codex.nativeStatusProbe'] === true,
    cardVisibility,
  );
  const claudeSnapshotPath = settings['tokenGauge.claude.statuslineSnapshotPath'];
  const blockers: SourceCandidate[] = [];
  if (cardVisibility.codex) {
    blockers.push({
      sourceTier: 'unknown',
      producedAtMs: 0,
      scope: { provider: 'openai', agent: 'codex' },
      unavailableReason: !probeEnabled
        ? 'codex_probe_disabled'
        : setupFailed
          ? 'codex_native_status_unavailable'
          : 'codex_probe_pending',
    });
  }
  if (cardVisibility.claude) {
    blockers.push({
      sourceTier: 'unknown',
      producedAtMs: 0,
      scope: { provider: 'anthropic', agent: 'claude-code' },
      unavailableReason:
        typeof claudeSnapshotPath === 'string' && claudeSnapshotPath.length > 0
          ? 'no_candidate'
          : 'statusline_snapshot_not_configured',
    });
  }
  const cards = buildGaugeCardViewModels({
    candidates: blockers,
    configuredAgents: visibleAgentsForCardVisibility(cardVisibility),
    now: options.now,
  });
  const keptClaude =
    cardVisibility.claude &&
    previous !== undefined &&
    previous.claudeSnapshotPath === claudeSnapshotPath
      ? previous.cards.find(
          (card) =>
            card.agent === 'claude-code' &&
            [card.session, card.weekly, card.context].some((gauge) => gauge.usedPct !== undefined),
        )
      : undefined;
  return keptClaude === undefined
    ? cards
    : cards.map((card) =>
        card.agent === 'claude-code' ? markCardsTemporarilyUnavailable([keptClaude])[0] : card,
      );
}

export interface InterimCardHandlerOptions {
  readonly readSettings: () => InterimCardSettings;
  readonly post: (cards: GaugeCardViewModel[], claudeSnapshotPath: unknown) => void;
  readonly diagnostics: { record(entry: DiagnosticsEntryInput): void };
  readonly now: () => Date;
  readonly previous?: () => PostedCockpitCards | undefined;
}

export interface InterimCardHandlers {
  onInvalidated(): void;
  onSetupFailed(error: unknown): void;
}

export function createInterimCardHandlers(options: InterimCardHandlerOptions): InterimCardHandlers {
  const postInterim = (setupFailed: boolean): void => {
    const settings = options.readSettings();
    const cards = buildInterimCards({
      settings,
      setupFailed,
      now: options.now,
      previous: options.previous?.(),
    });
    options.post(cards, settings['tokenGauge.claude.statuslineSnapshotPath']);
  };
  return {
    onInvalidated: () => postInterim(false),
    onSetupFailed: (error) => {
      options.diagnostics.record({
        ruleId: 'cockpit-rebuild-failed',
        status: 'error',
        severity: 'error',
        details: { phase: 'settings-rebuild', code: classifyActivationFailure(error) },
      });
      postInterim(true);
    },
  };
}
