/**
 * activate() must complete in <200ms. DO NOT add top-level imports of
 * heavyweight modules. Defer with `await import(...)` inside command handlers.
 *
 * The activation marker `[tokengauge] activation ready: Xms (budget: 200ms)` is
 * parsed by Plan 04 integration tests. Do not change the format without
 * updating those tests.
 *
 * TEST API RETURN VALUE: normal production activation returns no supported API.
 * Integration tests run under `ExtensionMode.Test`; only that mode receives
 * the internal test seam used to inspect sanitized extension-host state.
 */
import * as vscode from 'vscode';
import {
  codexProbeDiagnosticsLines,
  createCodexProbeAttemptRecorder,
} from './adapters/codex/CodexProbeAttemptRecorder';
import { createCockpitLoopLifecycle } from './cockpit/CockpitLoopLifecycle';
import type { CockpitRuntime } from './cockpit/CockpitRuntime';
import {
  buildGaugeCardViewModels,
  cardsCarryCodexValue,
  type GaugeCardViewModel,
  markCardsTemporarilyUnavailable,
} from './cockpit/GaugeCardViewModel';
import {
  GaugeCockpitViewProvider as GaugeCockpitViewProviderClass,
  type GaugeCockpitViewProviderTestState,
  registerGaugeCockpitViewProvider,
} from './cockpit/GaugeCockpitViewProvider';
import {
  codexProbeVisibleForCockpit,
  resolveProviderCardVisibility,
  visibleAgentsForCardVisibility,
} from './cockpit/providerCardVisibility';
import { notifyCommandResult } from './commands/nativeUiSeams';
import { ConfigService } from './config/ConfigService';
import type { EffectiveConfig } from './config/keys';
import type { SourceCandidate } from './core/cockpit/SourcePriorityResolver';
import type { DiagnosticsEntry } from './core/diagnostics/DiagnosticsService';
import { DiagnosticsService } from './core/diagnostics/DiagnosticsService';
import { classifyActivationFailure } from './core/diagnostics/errors';
import { IdHasher } from './security/IdHasher';
import { SecretManager } from './security/SecretManager';
import { StatusBarUsageItem } from './status/StatusBarUsageItem';

const ACTIVATION_BUDGET_MS = 200 as const;

let outputChannel: vscode.OutputChannel | undefined;
let configService: ConfigService | undefined;
let secretManager: SecretManager | undefined;
let lastActivationMs: number | undefined;

// Every Codex app-server spawn ATTEMPT increments this. With
// the default profile (nativeStatusProbe=false) the loop never invokes runProbe,
// so this stays 0 — the integration test reads it via the test API to prove the
// consent gate spawns no codex process. Module-scope so it survives across the
// activate() return value closure.
let cockpitCodexSpawnCount = 0;

export interface TokenGaugeTestApi {
  readonly configService: ConfigService | undefined;
  readonly secretManager: SecretManager | undefined;
  readonly saltReady: Promise<void>;
  getLastActivationMs(): number | undefined;
  globalStoragePath(): string;
  // Sanitized end-to-end surface. Each returns aggregate/operational data only —
  // never raw secrets, raw store internals, or watched paths.
  statusBarText(): string | undefined;
  diagnosticsEntries(): readonly DiagnosticsEntry[];
  cockpitViewProviderState(): GaugeCockpitViewProviderTestState;
  // Count of Codex app-server spawn ATTEMPTS since
  // activation. The default profile (nativeStatusProbe=false) keeps this 0.
  codexProbeSpawnCountForTest(): number;
  // Drive a single explicit cockpit refresh end-to-end (build the loop if
  // needed, then refresh('manual')) so the integration test can assert the
  // posted card set without a flaky headless webview reveal.
  refreshCockpitForTest(): Promise<void>;
  // Drive the REAL resolveWebviewView path with a fake visible view
  // so the integration test proves that view RESOLUTION alone (no manual
  // refresh command) builds the loop and posts both cards with zero codex
  // spawns. Returns once the resolution-triggered refresh has settled.
  resolveCockpitViewForTest(): Promise<void>;
}

export function activate(context: vscode.ExtensionContext): TokenGaugeTestApi | undefined {
  const t0 = performance.now();

  outputChannel = vscode.window.createOutputChannel('TokenGauge');
  context.subscriptions.push(outputChannel);

  configService = new ConfigService();
  context.subscriptions.push(configService);
  const cfg = configService as ConfigService;

  secretManager = new SecretManager(context.secrets);

  // One sanitized diagnostics recorder is shared by the cockpit loop, the Codex
  // probe seam, and the diagnostics command so every component appends into the
  // same redacted entry log.
  const diagnostics = new DiagnosticsService({ outputChannel });

  // Kick off install-salt initialization but do not await it inside activate()
  // — the salt must be available before any hashing, not before
  // activation completes. Tests await `saltReady` when they need the salt
  // visible in SecretStorage. The promise discards its resolved value so the
  // raw salt never reaches the test API.
  const saltReady = secretManager.getOrCreateInstallSalt().then(() => undefined);

  // The native status bar surface is the single approved native usage surface
  //; it is fed by the cockpit loop and created lazily on the first
  // cockpit build so activation pays nothing.
  let statusBar: StatusBarUsageItem | undefined;
  let lastStatusBarText: string | undefined;

  // The single native status bar surface, fed by the cockpit loop.
  // Created lazily on the first cockpit build so activation pays nothing and the
  // bar never shows the legacy log-derived text. It focuses the cockpit on click.
  function getOrBuildStatusBar(): StatusBarUsageItem {
    if (statusBar === undefined) {
      statusBar = new StatusBarUsageItem();
      context.subscriptions.push(statusBar);
      statusBar.show();
      lastStatusBarText = statusBar.text;
    }
    return statusBar;
  }

  // The sidebar cockpit + its live
  // native-status refresh loop. Registration is synchronous and cheap (Pitfall
  // 10); the loop and every cockpit module are dynamic-imported lazily inside
  // the requestRefresh seam / command handler, so activation never pays for
  // chokidar or the candidate readers. The Codex probe seam records every
  // spawn ATTEMPT into a module counter so the default-profile integration test
  // can prove ZERO spawns without touching the real codex binary.
  let cockpitProvider:
    | import('./cockpit/GaugeCockpitViewProvider').GaugeCockpitViewProvider
    | undefined;
  // One per session, shared by every loop: a replaced loop's late events cannot
  // overwrite the attempt of the loop that replaced it.
  const codexProbeAttempts = createCodexProbeAttemptRecorder({ now: () => new Date() });

  // Snapshot the cockpit-sensitive config so the loop is rebuilt on change of any
  // of these (the supervisor-rebuild-on-config-change precedent above).
  const COCKPIT_SENSITIVE_KEYS = [
    'tokenGauge.providers.codex.nativeStatusProbe',
    'tokenGauge.claude.statuslineSnapshotPath',
    'tokenGauge.pollIntervalSeconds',
    'tokenGauge.display.cards.claude.visible',
    'tokenGauge.display.cards.codex.visible',
  ] as const satisfies readonly (keyof EffectiveConfig)[];

  // The cards last handed to the view and the status bar, with the snapshot
  // setting they were read under, so interim cards can keep a Claude value.
  let lastPostedCards:
    | { readonly cards: readonly GaugeCardViewModel[]; readonly claudeSnapshotPath: unknown }
    | undefined;

  // Every card set reaches the view and the status bar through
  // postCockpitCards, so this follows what is published, never retention.
  let codexValuePublished = false;

  function postCockpitCards(cards: GaugeCardViewModel[], claudeSnapshotPath: unknown): void {
    lastPostedCards = { cards, claudeSnapshotPath };
    codexValuePublished = cardsCarryCodexValue(cards);
    cockpitProvider?.setLatestViewModels(cards);
    // The status bar mirrors the native cockpit cards (Claude
    // session gauge + risk color) and focuses the cockpit on click — never
    // the legacy log-derived surface.
    const bar = getOrBuildStatusBar();
    bar.updateFromCockpit(cards);
    lastStatusBarText = bar.text;
  }

  // Shown while the loop is being replaced or after its setup failed, so the
  // obsolete cards never look current. Built from the current settings only: a
  // hidden card stays hidden, no Codex value is carried over, and Claude's last
  // value is kept, marked last-known, only while Claude is visible and read
  // from the same snapshot setting. An empty list is posted only when both
  // cards are hidden; with a card visible it would show the first-run screen.
  function postInterimCards(setupFailed: boolean): void {
    const snapshot = cfg.snapshot();
    const cardVisibility = resolveProviderCardVisibility({
      claude: snapshot['tokenGauge.display.cards.claude.visible'],
      codex: snapshot['tokenGauge.display.cards.codex.visible'],
    });
    const probeEnabled = codexProbeVisibleForCockpit(
      snapshot['tokenGauge.providers.codex.nativeStatusProbe'] === true,
      cardVisibility,
    );
    const claudeSnapshotPath = snapshot['tokenGauge.claude.statuslineSnapshotPath'];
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
      now: () => new Date(),
    });
    const previous = lastPostedCards;
    const keptClaude =
      cardVisibility.claude &&
      previous !== undefined &&
      previous.claudeSnapshotPath === claudeSnapshotPath
        ? previous.cards.find(
            (card) =>
              card.agent === 'claude-code' &&
              [card.session, card.weekly, card.context].some(
                (gauge) => gauge.usedPct !== undefined,
              ),
          )
        : undefined;
    postCockpitCards(
      keptClaude === undefined
        ? cards
        : cards.map((card) =>
            card.agent === 'claude-code' ? markCardsTemporarilyUnavailable([keptClaude])[0] : card,
          ),
      claudeSnapshotPath,
    );
  }

  // All the asynchronous setup, with the settings read once it is done; the
  // returned factory builds (and thereby starts) the loop synchronously.
  async function prepareCockpitRuntime(): Promise<(() => CockpitRuntime) | undefined> {
    if (cockpitProvider === undefined) {
      return undefined;
    }
    const [
      {
        gatherNativeCockpitCandidates,
        resolveStatuslineSnapshotPath,
        MAX_SNAPSHOT_FILES,
        SNAPSHOT_FILE_PATTERN,
      },
      { createCockpitRuntime },
      { createCodexProbeRun },
      { homedir },
      { join },
      { readFileSync, readdirSync, statSync },
    ] = await Promise.all([
      import('./cockpit/gatherNativeCockpitCandidates.js'),
      import('./cockpit/CockpitRuntime.js'),
      import('./adapters/codex/codexProbeRun.js'),
      import('node:os'),
      import('node:path'),
      import('node:fs'),
    ]);

    const sm = secretManager as SecretManager;
    const salt = await sm.getOrCreateInstallSalt();
    const hasher = new IdHasher(salt);

    const snapshot = (configService as ConfigService).snapshot();
    const cardVisibility = resolveProviderCardVisibility({
      claude: snapshot['tokenGauge.display.cards.claude.visible'],
      codex: snapshot['tokenGauge.display.cards.codex.visible'],
    });
    const visibleAgents = visibleAgentsForCardVisibility(cardVisibility);
    const probeEnabled = snapshot['tokenGauge.providers.codex.nativeStatusProbe'] === true;
    const cockpitProbeEnabled = codexProbeVisibleForCockpit(probeEnabled, cardVisibility);
    const claudeSnapshotPath = snapshot['tokenGauge.claude.statuslineSnapshotPath'];

    const statuslinePath = cardVisibility.claude
      ? resolveStatuslineSnapshotPath({
          statuslineSnapshotPath: snapshot['tokenGauge.claude.statuslineSnapshotPath'],
          join,
          // R3: expand a configured leading `~` so the real snapshot file is
          // readable (Node fs does not expand tildes).
          homedir,
        })
      : undefined;
    const statsCachePath = join(homedir(), '.claude', 'stats-cache.json');

    return () =>
      createCockpitRuntime({
        snapshotPaths: statuslinePath !== undefined ? [statuslinePath] : [],
        configuredAgents: visibleAgents,
        gather: () =>
          gatherNativeCockpitCandidates({
            claudeVisible: cardVisibility.claude,
            codexVisible: cardVisibility.codex,
            statuslineSnapshotPath: statuslinePath,
            statsCachePath,
            hasher,
            now: () => new Date(),
            readFile: (p) => readFileSync(p, 'utf8'),
            // Per-session directory mode: the SAME setting may point at a
            // TokenGauge-owned snapshot directory (one file per session). The
            // lister reads ONLY that directory, non-recursively, pattern-filters
            // the hash-derived names BEFORE stat'ing, and caps the count — no
            // broad scanning by construction. A missing/unreadable path is
            // simply "not a directory" (single-file mode decides the rest).
            isDirectory: (p) => {
              try {
                return statSync(p).isDirectory();
              } catch {
                return false;
              }
            },
            listDir: (p) => {
              const out: Array<{ name: string; mtimeMs: number }> = [];
              for (const name of readdirSync(p)) {
                if (!SNAPSHOT_FILE_PATTERN.test(name)) continue;
                if (out.length >= MAX_SNAPSHOT_FILES) break;
                try {
                  const st = statSync(join(p, name));
                  if (st.isFile()) out.push({ name, mtimeMs: st.mtimeMs });
                } catch {
                  // per-file races (deleted mid-list) fail closed for that file
                }
              }
              return out;
            },
            join,
            diagnostics,
            codexProbeEnabled: cockpitProbeEnabled,
          }),
        // The gated Codex probe: when cockpitProbeEnabled is false the loop NEVER
        // invokes runProbe — provably zero spawn — and the codex card resolves to
        // codex_probe_disabled. Every spawn attempt is counted so the
        // default-profile test can assert zero spawns.
        runProbe: createCodexProbeRun({
          probeEnabled: () => cockpitProbeEnabled,
          extensionVersion: context.extension?.packageJSON?.version ?? '0.0.0',
          homedir,
          now: () => new Date(),
          diagnostics,
          onSpawnAttempt: () => {
            cockpitCodexSpawnCount += 1;
          },
          recorder: codexProbeAttempts,
        }),
        probeEnabled: cockpitProbeEnabled,
        pollIntervalSeconds: ((): number => {
          // Mirrors the manifest default (15); the loop additionally clamps to
          // its 10-15s file-poll bounds, so a bad type can never widen the cadence.
          const raw = snapshot['tokenGauge.pollIntervalSeconds'];
          return typeof raw === 'number' ? raw : 15;
        })(),
        post: (viewModels) => {
          postCockpitCards(viewModels, claudeSnapshotPath);
        },
        diagnostics,
        now: () => new Date(),
      });
  }

  // The view's first resolution (or a command) builds the loop once;
  // createNativeStatusRefreshLoop runs an immediate refresh('poll') so the cards
  // paint with no command and zero spawns by default. A cockpit setting change
  // stops the old loop at once and rebuilds; a failed setup is retried by the
  // next caller with the then-current settings.
  const cockpitLifecycle = createCockpitLoopLifecycle<CockpitRuntime>({
    prepare: prepareCockpitRuntime,
    onInvalidated: () => {
      postInterimCards(false);
    },
    onSetupFailed: (error) => {
      diagnostics.record({
        ruleId: 'cockpit-rebuild-failed',
        status: 'error',
        severity: 'error',
        details: { phase: 'settings-rebuild', code: classifyActivationFailure(error) },
      });
      postInterimCards(true);
    },
  });

  // The scope that supplies the EFFECTIVE Codex probe value, shared
  // by Configure Cockpit and the cockpit one-click CTA so both route to the scope
  // that actually controls the toggle. Scope label only — no raw path/account.
  const codexProbeScopeOf = (): 'default' | 'user' | 'workspace' | 'workspaceFolder' => {
    const ins = vscode.workspace
      .getConfiguration('tokenGauge')
      .inspect<boolean>('providers.codex.nativeStatusProbe');
    if (ins?.workspaceFolderValue !== undefined) return 'workspaceFolder';
    if (ins?.workspaceValue !== undefined) return 'workspace';
    if (ins?.globalValue !== undefined) return 'user';
    return 'default';
  };

  cockpitProvider = registerGaugeCockpitViewProvider(context, {
    requestRefresh: async (): Promise<void> => {
      const runtime = await cockpitLifecycle.ensure();
      await runtime?.loop.refresh('manual');
    },
    diagnostics,
    // Plumb the NON-SENSITIVE display setting to
    // the webview so the default card stays simple (technical trust metadata hidden).
    showTechnicalDetails: (): boolean =>
      (configService as ConfigService).snapshot()['tokenGauge.display.showTechnicalDetails'] ===
      true,
    cardVisibility: () => {
      const snapshot = (configService as ConfigService).snapshot();
      return resolveProviderCardVisibility({
        claude: snapshot['tokenGauge.display.cards.claude.visible'],
        codex: snapshot['tokenGauge.display.cards.codex.visible'],
      });
    },
    codexProbeScope: codexProbeScopeOf,
    remoteName: () => vscode.env.remoteName,
    showInfo: (message) => {
      notifyCommandResult('info', message);
    },
  });
  context.subscriptions.push({ dispose: () => cockpitLifecycle.dispose() });

  // A clear native primary that reveals the cockpit view. VS Code
  // auto-provides `<viewId>.focus`; this command gives the palette a discoverable
  // "TokenGauge: Open Cockpit" entry that routes to the native cockpit (never the
  // legacy log-derived surface) and warms the loop so it paints immediately.
  context.subscriptions.push(
    vscode.commands.registerCommand('tokenGauge.openCockpit', async () => {
      await vscode.commands.executeCommand('tokenGauge.views.cockpit.focus');
      await cockpitLifecycle.ensure();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('tokenGauge.refreshNativeStatus', async () => {
      const runtime = await cockpitLifecycle.ensure();
      await runtime?.loop.refresh('manual');
    }),
  );

  // A SAFE, rule-id-only cockpit diagnostics surface. It
  // composes the loop's and the provider's diagnostics snapshots — every field
  // is a boolean, a timestamp, or a closed-set rule id / trigger. NEVER a raw
  // path, id, prompt, transcript, log line, email, or secret. It records the
  // composed snapshot to the sanitized diagnostics sink and opens a read-only
  // rule-id-only summary document.
  context.subscriptions.push(
    vscode.commands.registerCommand('tokenGauge.cockpitDiagnostics', async () => {
      // A failed setup is already recorded; the report still opens, with the
      // loop lines at their not-built values.
      const runtime = await cockpitLifecycle.ensure().catch(() => undefined);
      const loopSnap = runtime?.loop.diagnosticsSnapshot();
      const viewSnap = cockpitProvider?.diagnosticsSnapshot();
      // Rule-id/boolean-only Codex retention fields.
      const codexSnap = runtime?.codexRetention.diagnosticsSnapshot();
      // Which SCOPE supplies the EFFECTIVE Codex probe value,
      // so a User-vs-Workspace/Folder override (why a tester sees "off" in User
      // settings yet the probe runs) is diagnosable. Scope LABEL only — never the
      // raw value, a path, an account, or a session id.
      const codexProbeScope = codexProbeScopeOf();
      const codexAttempt = codexProbeAttempts.snapshot();
      const { codexRetentionDiagnosticsLines } = await import(
        './cockpit/CodexProbeRetentionGate.js'
      );
      diagnostics.record({
        ruleId: 'cockpit-diagnostics',
        status: loopSnap?.lastRefreshRuleId ?? 'cockpit-refresh-pending',
        severity: 'info',
        details: {
          lastRefreshTrigger: loopSnap?.lastRefreshTrigger ?? 'none',
          pollActive: loopSnap?.pollActive ?? false,
          watchActive: loopSnap?.watchActive ?? false,
          probeEnabled: loopSnap?.probeEnabled ?? false,
          claudeCardVisible: cfg.snapshot()['tokenGauge.display.cards.claude.visible'] === true,
          codexCardVisible: cfg.snapshot()['tokenGauge.display.cards.codex.visible'] === true,
          viewResolved: viewSnap?.resolved ?? false,
          viewVisible: viewSnap?.visible ?? false,
          codexProbeEnabled: codexSnap?.probeEnabled ?? false,
          codexProbeEffectiveScope: codexProbeScope,
          codexProbeLastStage: codexAttempt.stage,
          codexProbeLastIoStage: codexAttempt.ioStage,
          codexProbeSawStderr: codexAttempt.sawStderr,
          codexProbeStdoutChunks: codexAttempt.stdoutChunks,
          codexProbeExitBucket: codexAttempt.exitBucket,
          codexProbeCwd: codexAttempt.cwdLabel,
          codexCliResolver: codexAttempt.cliResolver,
          codexCliResolverStage: codexAttempt.cliResolverStage,
          codexValueRetainedInternally: codexSnap?.hasLastKnownValid ?? false,
          codexValuePublished,
          codexRetentionStep: codexSnap?.lastStepRuleId ?? 'codex_retention_idle',
          codexRetentionReason: codexSnap?.lastAppliedReason ?? 'none',
          // The Codex freshness clarity block. Bucketed
          // age / closed-set tier+window enums / booleans only — no raw values.
          codexLastProbeAgeSeconds: codexSnap?.lastProbeAgeBucketSeconds ?? 'n/a',
          codexFreshnessTier: codexSnap?.freshnessTier ?? 'none',
          codexWindowUsed: codexSnap?.windowUsed ?? 'none',
          codexResetAtPresent: codexSnap?.resetAtPresent ?? false,
          codexReducerRejectedLower: codexSnap?.reducerRejectedLower ?? false,
          codexManualRefreshForcedProbe: loopSnap?.manualRefreshForcedProbe ?? false,
        },
      });
      const lines = [
        '# TokenGauge: Cockpit Diagnostics',
        '',
        'Rule-id-only. No raw paths, ids, prompts, logs, emails, or secrets.',
        '',
        `- last refresh rule: ${loopSnap?.lastRefreshRuleId ?? 'cockpit-refresh-pending'}`,
        `- last refresh trigger: ${loopSnap?.lastRefreshTrigger ?? 'none'}`,
        `- last cockpit update (ms): ${loopSnap?.lastRefreshAtMs ?? 'n/a'}`,
        `- last webview post by loop (ms): ${loopSnap?.lastPostAtMs ?? 'n/a'}`,
        `- last webview post by provider (ms): ${viewSnap?.lastPostAtMs ?? 'n/a'}`,
        `- poll loop active: ${loopSnap?.pollActive ?? false}`,
        `- watch loop active: ${loopSnap?.watchActive ?? false}`,
        `- codex probe enabled: ${loopSnap?.probeEnabled ?? false}`,
        `- claude card visible: ${cfg.snapshot()['tokenGauge.display.cards.claude.visible'] === true}`,
        `- codex card visible: ${cfg.snapshot()['tokenGauge.display.cards.codex.visible'] === true}`,
        `- codex probe effective scope: ${codexProbeScope}`,
        ...codexProbeDiagnosticsLines(codexAttempt),
        `- codex probe env: HOME=${process.env.HOME !== undefined} XDG_RUNTIME_DIR=${process.env.XDG_RUNTIME_DIR !== undefined} LANG=${process.env.LANG !== undefined} SHELL=${process.env.SHELL !== undefined} PATH=${(process.env.PATH ?? '').length > 0}`,
        `- cockpit view resolved: ${viewSnap?.resolved ?? false}`,
        `- cockpit view visible: ${viewSnap?.visible ?? false}`,
        ...codexRetentionDiagnosticsLines(codexSnap, codexValuePublished),
        // Codex freshness clarity — decide a card-vs-
        // inline-statusline mismatch (probe lag / retained / stale / wrong window /
        // rejected-lower) WITHOUT scraping. Bucketed age / closed enums / booleans.
        `- codex last app-server probe age (s, bucketed): ${codexSnap?.lastProbeAgeBucketSeconds ?? 'n/a'}`,
        `- codex freshness tier: ${codexSnap?.freshnessTier ?? 'none'}`,
        `- codex window used: ${codexSnap?.windowUsed ?? 'none'}`,
        `- codex resetAt present: ${codexSnap?.resetAtPresent ?? false}`,
        `- codex conservative reducer rejected lower: ${codexSnap?.reducerRejectedLower ?? false}`,
        `- codex manual refresh forced probe: ${loopSnap?.manualRefreshForcedProbe ?? false}`,
        '',
        '## Claude snapshot setup checks',
        '',
        '- If the snapshot JSON file does not exist, Claude Code has not run the writer successfully yet.',
        '- Claude Code `statusLine.command` must invoke the writer command, for example `node .../claude-statusline-writer.mjs`.',
        '- TokenGauge `tokenGauge.claude.statuslineSnapshotPath` must point to the snapshot JSON file or snapshot directory, not the writer script.',
        '- If the recorded status is `statusline_snapshot_missing_rate_limits` or `snapshot_dir_missing_rate_limits`, TokenGauge read the snapshot but Claude Code did not report 5h/weekly rate-limit fields. This is not a path problem, and TokenGauge will not guess a usage window.',
        '- Validate the recommended Node writer with `node --check .../claude-statusline-writer.mjs`.',
        '- Only custom shell writers need executable-bit and LF-line-ending checks.',
        '- In WSL, Remote-SSH, or Dev Container windows, set TokenGauge values in the Remote or Workspace settings for the extension host. Local User settings may not affect this window.',
        '',
        '## Native Source Doctor',
        '',
        '- Run `TokenGauge: Run Source Doctor` for a provider-neutral setup health report with sanitized next actions.',
        '',
        '## Recorded diagnostics (bounded, counted)',
        '',
        ...(() => {
          // Finite per-ruleId rollup — counts + latest only. This
          // is the bounded surface that replaces the unbounded per-tick stream.
          const summary = diagnostics.summary();
          if (summary.rules.length === 0) {
            return ['- (none recorded yet)'];
          }
          return [
            `- total recorded (bounded to ${diagnostics.entries().length}): ${summary.total}`,
            ...summary.rules.map(
              (r) =>
                `- ${r.ruleId}: count=${r.count}, latest=${r.latestStatus}/${r.latestSeverity} @ ${r.latestTimestamp}`,
            ),
          ];
        })(),
      ];
      const doc = await vscode.workspace.openTextDocument({
        content: lines.join('\n'),
        language: 'markdown',
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
  );

  // Any cockpit-sensitive key change (probe consent, snapshot path, poll
  // cadence, card visibility) stops the old loop in this turn, before its
  // replacement is prepared, so withdrawn consent never waits on a rebuild. A
  // rebuild follows whenever a build was ever requested, also during or after a
  // failed first one.
  let lastCockpitInputs: Record<string, unknown> = Object.fromEntries(
    COCKPIT_SENSITIVE_KEYS.map((key) => [key, cfg.snapshot()[key]]),
  );
  context.subscriptions.push(
    configService.onDidChange((next) => {
      const nextInputs: Record<string, unknown> = Object.fromEntries(
        COCKPIT_SENSITIVE_KEYS.map((key) => [key, next[key]]),
      );
      const changed = COCKPIT_SENSITIVE_KEYS.some(
        (key) => nextInputs[key] !== lastCockpitInputs[key],
      );
      lastCockpitInputs = nextInputs;
      if (changed) {
        cockpitLifecycle.settingsChanged();
      }
    }),
  );

  // Re-post card presentation state. Technical details do not require a loop
  // rebuild. Visibility also rebuilds the loop above to gate provider
  // reads/probes, but the webview needs the displayConfig update to distinguish
  // a deliberate both-hidden empty state from the first-run welcome.
  const COCKPIT_DISPLAY_CONFIG_KEYS = [
    'tokenGauge.display.showTechnicalDetails',
    'tokenGauge.display.cards.claude.visible',
    'tokenGauge.display.cards.codex.visible',
  ] as const satisfies readonly (keyof EffectiveConfig)[];
  let lastDisplayConfigInputs: Record<string, unknown> = Object.fromEntries(
    COCKPIT_DISPLAY_CONFIG_KEYS.map((key) => [key, cfg.snapshot()[key]]),
  );
  context.subscriptions.push(
    configService.onDidChange((next) => {
      const nextInputs: Record<string, unknown> = Object.fromEntries(
        COCKPIT_DISPLAY_CONFIG_KEYS.map((key) => [key, next[key]]),
      );
      const changed = COCKPIT_DISPLAY_CONFIG_KEYS.some(
        (key) => nextInputs[key] !== lastDisplayConfigInputs[key],
      );
      if (changed) {
        lastDisplayConfigInputs = nextInputs;
        cockpitProvider?.refreshDisplayConfig();
      }
    }),
  );

  // ── Command workflows ──────────────────────────────────────────────────
  // Commands are registered synchronously so they appear in the Command
  // Palette immediately, but each handler dynamically imports its module
  // (filesystem/process/QuickPick logic) only when invoked — activation
  // never pays for them. The real VS Code native-UI/file seams
  // are supplied here; the command modules stay gate-clean.
  context.subscriptions.push(
    // A READ-ONLY first-run guidance entry point that
    // opens exactly ONE surface — a quick pick of essential setup actions. Only
    // the chosen action then opens Settings (filtered) or routes to an existing
    // command; it never opens Settings AND a quick pick at once, and never
    // writes or flips any tokenGauge.* value. Reachable from the command
    // palette, the cockpit view title, and the empty-state button — all route
    // through this single flow.
    vscode.commands.registerCommand('tokenGauge.configureCockpit', async () => {
      const { runConfigureCockpit } = await import('./commands/configureCockpit.js');
      return runConfigureCockpit({
        executeCommand: (command, ...args) =>
          Promise.resolve(vscode.commands.executeCommand(command, ...args)),
        showActionPick: async (options) => {
          const items = options.map((option) => ({
            label: option.label,
            detail: option.detail,
          }));
          const chosen = await vscode.window.showQuickPick(items, {
            title: 'Configure Cockpit',
            placeHolder:
              'TokenGauge is private by default (native-only, logs off). Pick one; nothing is enabled for you.',
            matchOnDetail: true,
          });
          return chosen?.label;
        },
        // Shared effective-scope reader (also feeds the cockpit
        // one-click CTA) so the option routes to the scope that controls it.
        codexProbeScope: codexProbeScopeOf,
        remoteName: () => vscode.env.remoteName,
        showInfo: (message) => {
          notifyCommandResult('info', message);
        },
      });
    }),
    vscode.commands.registerCommand('tokenGauge.runNativeSourceDoctor', async () => {
      const [
        { runNativeSourceDoctor },
        { buildNativeSourceDoctorReportFromHost },
        { homedir },
        { join },
        fs,
      ] = await Promise.all([
        import('./commands/nativeSourceDoctor.js'),
        import('./commands/nativeSourceDoctorReportBuilder.js'),
        import('node:os'),
        import('node:path'),
        import('node:fs'),
      ]);
      return runNativeSourceDoctor({
        buildReport: async () =>
          buildNativeSourceDoctorReportFromHost({
            snapshot: () => cfg.snapshot(),
            getInstallSalt: () => (secretManager as SecretManager).getOrCreateInstallSalt(),
            remoteName: () => vscode.env.remoteName,
            inspectClaudeSnapshotScope: () =>
              vscode.workspace
                .getConfiguration('tokenGauge')
                .inspect<string>('claude.statuslineSnapshotPath'),
            inspectCodexProbeScope: () =>
              vscode.workspace
                .getConfiguration('tokenGauge')
                .inspect<boolean>('providers.codex.nativeStatusProbe'),
            codexProbeState: () => ({
              loop: cockpitLifecycle.current()?.loop.diagnosticsSnapshot(),
              retention: cockpitLifecycle.current()?.codexRetention.diagnosticsSnapshot(),
              valuePublished: codexValuePublished,
              attempt: codexProbeAttempts.snapshot(),
            }),
            now: () => new Date(),
            homedir,
            join,
            readFile: (location) => fs.readFileSync(location, 'utf8'),
            isDirectory: (location) => {
              try {
                return fs.statSync(location).isDirectory();
              } catch {
                return false;
              }
            },
            listDir: (location) => fs.readdirSync(location),
            fileMtimeMs: (location) => {
              try {
                return fs.statSync(location).mtimeMs;
              } catch {
                return undefined;
              }
            },
            isFile: (location) => {
              try {
                return fs.statSync(location).isFile();
              } catch {
                return false;
              }
            },
          }),
        renderReport: async (report) => {
          const doc = await vscode.workspace.openTextDocument({
            content: report.body,
            language: 'markdown',
          });
          await vscode.window.showTextDocument(doc, { preview: true });
        },
      });
    }),
    // The one-command Claude setup. It writes OUR writer and OUR
    // setting, then shows the user the exact line to paste. It never writes
    // ~/.claude/settings.json — that promise is public and guarded — and never
    // flips a privacy toggle. Every side effect is supplied here as a seam so the
    // command module stays gate-clean and unit-testable.
    vscode.commands.registerCommand('tokenGauge.setupClaudeStatusline', async () => {
      const [{ runSetupClaudeStatusline }, { homedir }, { join }, fs, { execFile }] =
        await Promise.all([
          import('./commands/setupClaudeStatusline.js'),
          import('node:os'),
          import('node:path'),
          import('node:fs/promises'),
          import('node:child_process'),
        ]);
      return runSetupClaudeStatusline({
        homeDir: homedir,
        join,
        // The canonical writer, copied into dist/ at build time by
        // tools/build-writer-asset.mjs. Read from the installed extension, never
        // reconstructed here: this project carries exactly one writer body.
        readCanonicalWriter: async () =>
          fs.readFile(
            vscode.Uri.joinPath(context.extensionUri, 'dist', 'claude-statusline-writer.mjs')
              .fsPath,
            'utf8',
          ),
        ensureDir: async (dir) => {
          await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        },
        writeFile: async (file, contents) => {
          await fs.writeFile(file, contents, { encoding: 'utf8', mode: 0o600 });
        },
        // Closed boolean only; node's stderr never reaches a surface.
        syntaxCheck: (file) =>
          new Promise<boolean>((resolve) => {
            execFile(process.execPath, ['--check', file], { timeout: 10_000 }, (error) => {
              resolve(error === null || error === undefined);
            });
          }),
        writeSnapshotPathSetting: async (value, scope) => {
          // Always User scope. The value is a MACHINE-SPECIFIC absolute path, and
          // Workspace scope would put it in the project's .vscode/settings.json:
          // a shared, committable file, where an absolute home path is wrong for
          // every other machine, and which may itself be under version control.
          // Writing a versioned project file is a close cousin of the
          // ~/.claude/settings.json boundary we refuse to cross.
          //
          // In a Remote/WSL/Dev Container window this may not be the scope the
          // extension host reads. That case is REPORTED rather than guessed
          // around: the report names the scope written and tells the user what to
          // check, which keeps the last step in their hands.
          const target =
            scope === 'workspace'
              ? vscode.ConfigurationTarget.Workspace
              : vscode.ConfigurationTarget.Global;
          await vscode.workspace
            .getConfiguration('tokenGauge')
            .update('claude.statuslineSnapshotPath', value, target);
        },
        targetScope: () => 'user',
        remoteName: () => vscode.env.remoteName,
        renderReport: async (markdown) => {
          const doc = await vscode.workspace.openTextDocument({
            content: markdown,
            language: 'markdown',
          });
          await vscode.window.showTextDocument(doc, { preview: true });
        },
        showInfo: (message) => {
          notifyCommandResult('info', message);
        },
        showError: (message) => {
          notifyCommandResult('error', message);
        },
      });
    }),
    vscode.commands.registerCommand('tokenGauge.openPrivacyReport', async () => {
      const { runOpenPrivacyReport } = await import('./commands/openPrivacyReport.js');
      return runOpenPrivacyReport({
        buildInput: async () => {
          const snapshot = cfg.snapshot();
          const cardVisibility = resolveProviderCardVisibility({
            claude: snapshot['tokenGauge.display.cards.claude.visible'],
            codex: snapshot['tokenGauge.display.cards.codex.visible'],
          });
          return {
            codexProbeEnabled: snapshot['tokenGauge.providers.codex.nativeStatusProbe'] === true,
            codexCardVisible: cardVisibility.codex,
            claudeCardVisible: cardVisibility.claude,
          };
        },
        renderReport: async (report) => {
          const doc = await vscode.workspace.openTextDocument({
            content: report.body,
            language: 'markdown',
          });
          await vscode.window.showTextDocument(doc, { preview: true });
        },
      });
    }),
  );

  // Show the native status bar immediately (neutral "open cockpit"
  // state, click → cockpit) and kick a deferred, idle cockpit-loop build so the
  // bar populates with native cards WITHOUT the user opening the view. The build
  // is fire-and-forget off the activation hot path; it spawns zero Codex process
  // by default (nativeStatusProbe=false) and stays lazy enough not to regress the
  // <200ms activation budget — the immediate refresh runs after activate()
  // returns. Failures route through the diagnostics seam.
  getOrBuildStatusBar();
  setTimeout(() => {
    void cockpitLifecycle.ensure().catch((error: unknown) => {
      diagnostics.record({
        ruleId: 'cockpit-deferred-build-failed',
        status: 'error',
        severity: 'error',
        details: { phase: 'deferred-activation', code: classifyActivationFailure(error) },
      });
    });
  }, 0);

  const elapsed = performance.now() - t0;
  lastActivationMs = elapsed;

  outputChannel.appendLine(
    `[tokengauge] activation ready: ${elapsed.toFixed(1)}ms (budget: ${ACTIVATION_BUDGET_MS}ms)`,
  );

  if (elapsed > ACTIVATION_BUDGET_MS) {
    outputChannel.appendLine(
      `[tokengauge] WARNING: activation exceeded budget by ${(elapsed - ACTIVATION_BUDGET_MS).toFixed(1)}ms`,
    );
  }

  if (context.extensionMode !== vscode.ExtensionMode.Test) {
    return undefined;
  }

  return {
    configService,
    secretManager,
    saltReady,
    getLastActivationMs: () => lastActivationMs,
    globalStoragePath: () => context.globalStorageUri.fsPath,
    statusBarText: (): string | undefined => lastStatusBarText,
    diagnosticsEntries: (): readonly DiagnosticsEntry[] => diagnostics.entries(),
    cockpitViewProviderState: (): GaugeCockpitViewProviderTestState =>
      GaugeCockpitViewProviderClass.testState(),
    codexProbeSpawnCountForTest: (): number => cockpitCodexSpawnCount,
    refreshCockpitForTest: async (): Promise<void> => {
      const runtime = await cockpitLifecycle.ensure();
      await runtime?.loop.refresh('manual');
    },
    resolveCockpitViewForTest: async (): Promise<void> => {
      // Drive the genuine provider.resolveWebviewView with a minimal visible
      // fake view. resolveWebviewView fires requestRefresh() fire-and-forget, so
      // afterwards we await the SAME build+refresh sequence to settle before the
      // test inspects the posted cards / spawn count (R2 regression guard).
      const noopDisposable: vscode.Disposable = { dispose: () => {} };
      const fakeView = {
        visible: true,
        webview: {
          options: {},
          html: '',
          cspSource: 'vscode-webview://test',
          asWebviewUri: (uri: vscode.Uri) => uri,
          postMessage: () => Promise.resolve(true),
          onDidReceiveMessage: () => noopDisposable,
        },
        onDidChangeVisibility: () => noopDisposable,
        onDidDispose: () => noopDisposable,
      } as unknown as vscode.WebviewView;
      cockpitProvider?.resolveWebviewView(
        fakeView,
        {} as vscode.WebviewViewResolveContext,
        {} as vscode.CancellationToken,
      );
      const runtime = await cockpitLifecycle.ensure();
      await runtime?.loop.refresh('manual');
    },
  };
}

export function deactivate(): void {
  /* Disposables are cleaned up via context.subscriptions automatically. */
}
