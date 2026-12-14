// The NATIVE-first status bar surface.
//
// This is the single source path permitted to call
// `vscode.window.createStatusBarItem` (enforced by
// tools/check-no-stray-ui-surfaces.mjs). Under the default native cockpit the
// bar is driven by the sanitized GaugeCardViewModel[] the cockpit loop posts —
// NOT by the log-derived aggregator. Honesty invariants for the native path:
//   - the text reflects the card's PRIMARY limit window + risk, using the same
//     promotion rule as the card (`primaryLimitWindow`): the 5h window, or the
//     weekly window when the short one is absent. The window is always NAMED so a
//     promoted weekly value is never read as a 5h value. A degraded/collision
//     card keeps its value and is marked `(last known)`; a card with no limit
//     value renders `—`. It NEVER renders "no usage yet" or any log-derived
//     source string while a native card is present.
//   - the compact Codex hint says `off` ONLY for codex_probe_disabled; other
//     absences read `pending` / `n/a` so the bar never contradicts the user's
//     probe setting.
// - risk warning/critical maps to the status-bar warning background.
//   - the tooltip is PLAIN-LANGUAGE and user-facing, and covers EVERY visible
//     card (not just the primary one): per agent its model, one line per REPORTED
//     limit window with its used% and reset time, and that agent's "reported by
//     <tool>; not an official billing total" honesty cue, then the "Click to open
//     the TokenGauge Cockpit." action. An unreported window produces no line at
//     all (never 0%, never a guess); a retained value is marked "(last known)" on
//     the window itself. Cost and context are deliberately omitted — they are the
//     technical details the cards hide by default. Raw internal taxonomy
//     (sourceTier / accuracyLabel / confidence / freshness ids, and the
//     "billing-authoritative" jargon) is NOT surfaced here — it stays in the
//     card's technical details and Cockpit Diagnostics. It never carries "local
//     logs / last sync never / accuracy unknown".
//   - clicking focuses the native cockpit view (the auto-provided focus command),
//     never the legacy log-derived surface.
//
// No raw log path, project path, JSONL content, prompt/completion text, stack
// trace, env value, session id, or credential ever reaches this surface.

import * as vscode from 'vscode';
import type {
  CardFreshness,
  CardRisk,
  GaugeCardViewModel,
  LimitWindowKind,
} from '../cockpit/GaugeCardViewModel';
import { primaryLimitWindow } from '../cockpit/GaugeCardViewModel';
import type { CockpitFieldReason } from '../core/cockpit/CockpitState';

// VS Code auto-provides `<viewId>.focus` for a contributed view, so focusing the
// cockpit needs no bespoke command (the plan's Option A).
export const COCKPIT_STATUS_COMMAND = 'tokenGauge.views.cockpit.focus';

// Shown before the cockpit loop has posted any card. Neutral and honest — never
// the legacy log-derived empty-state copy.
export const NEUTRAL_STATUS_BAR_TEXT = 'TG: open cockpit';

function claudeCard(cards: readonly GaugeCardViewModel[]): GaugeCardViewModel | undefined {
  return cards.find((c) => c.agent === 'claude-code') ?? cards[0];
}

// Compact window suffix. The card labels these "5-hour window" / "Weekly"; the
// bar shortens them but must still NAME the window, so a promoted weekly value
// can never be misread as a 5h value.
const WINDOW_SUFFIX: Record<LimitWindowKind, string> = {
  session: '5h',
  weekly: 'weekly',
};

// Compact copy for a Codex card carrying NO limit value. `off` is reserved for
// the one reason that actually means the probe is off — every other absence
// (pending, CLI missing, timeout, unrecognized response, reset pending) reads as
// unavailable rather than falsely reporting the user's setting as disabled.
function codexAbsenceHint(reason: CockpitFieldReason | undefined): string {
  if (reason === 'codex_probe_disabled') return 'Codex off';
  if (reason === 'codex_probe_pending') return 'Codex pending';
  return 'Codex n/a';
}

// A value is "retained" when the card shows a last-known number instead of a live
// one: degraded, or stale (including unknown freshness). The bar must mark it
// rather than presenting it as current.
function isRetainedValue(card: GaugeCardViewModel, gaugeState: CardFreshness): boolean {
  return (
    gaugeState === 'degraded' ||
    gaugeState === 'stale' ||
    card.freshness === 'degraded' ||
    card.freshness === 'stale'
  );
}

function codexHint(cards: readonly GaugeCardViewModel[]): string | undefined {
  const codex = cards.find((c) => c.agent === 'codex');
  if (codex === undefined) {
    return undefined;
  }
  // Mirror the CARD's promoted primary window (weekly when the short window is
  // absent) instead of reading `session` directly — otherwise a weekly-only
  // Codex account renders a live gauge in the cockpit and a false "Codex off"
  // here.
  const primary = primaryLimitWindow(codex);
  if (primary === undefined) {
    return codexAbsenceHint(codex.reason ?? codex.session.reason);
  }
  const suffix = WINDOW_SUFFIX[primary.kind];
  const retained = isRetainedValue(codex, primary.gauge.state) ? ' (last known)' : '';
  return `Codex ${primary.gauge.usedPct}% ${suffix}${retained}`;
}

// Map a native card to glanceable status-bar text. A fresh card shows its
// primary limit window (5h, or the promoted weekly window when the short window
// is absent); a degraded or stale card keeps the value and flags `(last known)`;
// an unavailable card shows a `—` — never "no usage yet".
export function formatCockpitStatusBarText(cards: readonly GaugeCardViewModel[]): string {
  const card = claudeCard(cards);
  if (card === undefined) {
    return NEUTRAL_STATUS_BAR_TEXT;
  }
  const label = card.agentLabel.replace(/\s+code$/i, '');
  const primary = primaryLimitWindow(card);
  let head: string;
  if (primary === undefined) {
    head = `TG: ${label} —`;
  } else if (isRetainedValue(card, primary.gauge.state)) {
    // Plain-language "retained value" cue — never the raw `degraded` taxonomy.
    head = `TG: ${label} ${primary.gauge.usedPct}% ${WINDOW_SUFFIX[primary.kind]} (last known)`;
  } else {
    head = `TG: ${label} ${primary.gauge.usedPct}% ${WINDOW_SUFFIX[primary.kind]}`;
  }
  const hint = card.agent === 'codex' ? undefined : codexHint(cards);
  return hint !== undefined ? `${head} · ${hint}` : head;
}

// Warning/critical risk → warning background. `ok`/`unavailable` carry
// no background so an unavailable card is not painted as a risk.
export function cockpitStatusIsWarning(cards: readonly GaugeCardViewModel[]): boolean {
  const risk: CardRisk | undefined = claudeCard(cards)?.risk;
  return risk === 'warning' || risk === 'critical';
}

// Native source tiers whose `proxy_reported` accuracy is "agent/native-reported"
// — honest, but NEVER billing truth. Local mirror of the card-footer rule so the
// extension-host status bar pulls in no webview/React code.
const NATIVE_SOURCE_TIERS: ReadonlySet<string> = new Set([
  'statusline_snapshot',
  'codex_status_snapshot',
  'stats_cache_snapshot',
]);

// Plain-language honesty cue for a native proxy value. The non-billing qualifier
// is MANDATORY (the cardinal rule) so the number never reads as an official
// billing total — but it is phrased for a normal user ("not an official billing
// total", named by the reporting tool) rather than the internal "Native-reported
// · not billing-authoritative" jargon. The raw accuracy id never reaches here.
function reportedByLine(card: GaugeCardViewModel): string | undefined {
  if (card.accuracyLabel === 'proxy_reported' && NATIVE_SOURCE_TIERS.has(card.sourceTier)) {
    return `Reported by ${card.agentLabel}; not an official billing total.`;
  }
  return undefined;
}

// Plain-language state cue for a card with NO limit value — never a raw
// freshness/sourceTier id. A card that HAS a value needs no such line: the window
// lines carry the value, and a retained one is marked "(last known)" in place.
function plainAbsenceLine(card: GaugeCardViewModel): string {
  return card.freshness === 'unavailable'
    ? 'No usage window is available yet.'
    : 'Some values are currently unavailable.';
}

// Full tooltip labels for the two limit windows. The bar text is compact ("5h");
// the hover has room for the card's own vocabulary.
const WINDOW_TOOLTIP_LABEL: Record<LimitWindowKind, string> = {
  session: '5-hour',
  weekly: 'Weekly',
};

// The gauge sublabel reads "12% left · resets 17:30 · in 2h 15m". The reset tail
// is the most actionable fact on a hover (especially at 100% used), so lift it
// verbatim from the ONE shared reset formatter rather than re-deriving it here.
// Mirrors the card's own resetText helper.
function resetTail(subLabel: string | undefined): string | undefined {
  if (subLabel === undefined) return undefined;
  const index = subLabel.indexOf('resets ');
  return index >= 0 ? subLabel.slice(index) : undefined;
}

// One indented "<window>: N% used, resets …" line. Absent windows produce no
// line at all: an unreported window is never shown as 0% or as a guess.
function windowLine(
  card: GaugeCardViewModel,
  kind: LimitWindowKind,
  gauge: GaugeCardViewModel['session'],
): string | undefined {
  if (gauge.usedPct === undefined) {
    return undefined;
  }
  const tail = resetTail(gauge.subLabel);
  const reset = tail !== undefined ? `, ${tail}` : '';
  const retained = isRetainedValue(card, gauge.state) ? ' (last known)' : '';
  return `  ${WINDOW_TOOLTIP_LABEL[kind]}: ${gauge.usedPct}% used${reset}${retained}`;
}

// One block per visible card: the agent (with its model when known), a line per
// reported window, and the agent's own non-billing attribution. Cost and context
// are deliberately absent — they are the "technical details" the cards hide by
// default, so surfacing them here would contradict that default.
function cardTooltipLines(card: GaugeCardViewModel): readonly string[] {
  const lines: string[] = [
    card.model !== undefined ? `${card.agentLabel} (${card.model})` : card.agentLabel,
  ];
  const session = windowLine(card, 'session', card.session);
  const weekly = windowLine(card, 'weekly', card.weekly);
  if (session !== undefined) {
    lines.push(session);
  }
  if (weekly !== undefined) {
    lines.push(weekly);
  }
  if (session === undefined && weekly === undefined) {
    lines.push(`  ${plainAbsenceLine(card)}`);
  }
  const accuracy = reportedByLine(card);
  if (accuracy !== undefined) {
    lines.push(`  ${accuracy}`);
  }
  return lines;
}

// Plain-language, user-facing tooltip. It covers EVERY visible card, not just the
// primary one, because the bar text names them all and a hover is the only place
// with room for the per-window numbers and reset times. It keeps the honesty
// signals (native vs billing, last-known vs live, unavailable) in readable copy;
// raw internal taxonomy stays in the card's technical details and Cockpit
// Diagnostics.
export function buildCockpitStatusTooltip(cards: readonly GaugeCardViewModel[]): string {
  if (cards.length === 0) {
    return ['TokenGauge', 'No native status yet.', 'Click to open the TokenGauge Cockpit.'].join(
      '\n',
    );
  }
  const lines: string[] = ['TokenGauge'];
  for (const card of cards) {
    lines.push(...cardTooltipLines(card));
  }
  lines.push('Click to open the TokenGauge Cockpit.');
  lines.push('For technical details, run TokenGauge: Cockpit Diagnostics.');
  return lines.join('\n');
}

// Owns exactly one native status bar item. The class is intentionally thin —
// all honesty logic lives in the pure formatters above so it is unit-testable
// without booting VS Code. It is fed exclusively by the native cockpit; the
// legacy log-derived supervisor feed was removed (no released
// users, so the unused path is deleted rather than deprecated).
export class StatusBarUsageItem implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  public constructor(priority = 100) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, priority);
    this.item.command = COCKPIT_STATUS_COMMAND;
    this.item.text = NEUTRAL_STATUS_BAR_TEXT;
    this.item.tooltip = buildCockpitStatusTooltip([]);
  }

  public get text(): string {
    return this.item.text;
  }

  // Drive the bar from the native cockpit's sanitized GaugeCardViewModel[]. The
  // cockpit loop calls this on every refresh (extension.ts buildCockpitLoop post).
  public updateFromCockpit(cards: readonly GaugeCardViewModel[]): void {
    this.item.text = formatCockpitStatusBarText(cards);
    this.item.tooltip = buildCockpitStatusTooltip(cards);
    this.item.backgroundColor = cockpitStatusIsWarning(cards)
      ? new vscode.ThemeColor('statusBarItem.warningBackground')
      : undefined;
  }

  public show(): void {
    this.item.show();
  }

  public dispose(): void {
    this.item.dispose();
  }
}
