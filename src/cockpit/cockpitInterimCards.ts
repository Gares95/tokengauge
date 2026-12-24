// The cards shown while the cockpit loop is being replaced or after its setup
// failed, so the obsolete cards never look current. Built from the current
// settings only: a hidden card stays hidden and no value of either provider is
// carried over, because a kept value would keep the reset countdown and risk of
// a window that may already have reset, and nothing replaces the cards after a
// failed setup. An empty list is posted only when both cards are hidden; with a
// card visible it would show the first-run screen.

import type { SourceCandidate } from '../core/cockpit/SourcePriorityResolver';
import type { DiagnosticsEntryInput } from '../core/diagnostics/DiagnosticsService';
import { classifyActivationFailure } from '../core/diagnostics/errors';
import { buildGaugeCardViewModels, type GaugeCardViewModel } from './GaugeCardViewModel';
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

export interface BuildInterimCardsOptions {
  readonly settings: InterimCardSettings;
  readonly setupFailed: boolean;
  readonly now: () => Date;
}

export function buildInterimCards(options: BuildInterimCardsOptions): GaugeCardViewModel[] {
  const { settings, setupFailed } = options;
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
  return buildGaugeCardViewModels({
    candidates: blockers,
    configuredAgents: visibleAgentsForCardVisibility(cardVisibility),
    now: options.now,
  });
}

export interface InterimCardHandlerOptions {
  readonly readSettings: () => InterimCardSettings;
  readonly post: (cards: GaugeCardViewModel[]) => void;
  readonly diagnostics: { record(entry: DiagnosticsEntryInput): void };
  readonly now: () => Date;
}

export interface InterimCardHandlers {
  onInvalidated(): void;
  onSetupFailed(error: unknown): void;
}

export function createInterimCardHandlers(options: InterimCardHandlerOptions): InterimCardHandlers {
  const postInterim = (setupFailed: boolean): void => {
    options.post(
      buildInterimCards({ settings: options.readSettings(), setupFailed, now: options.now }),
    );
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
