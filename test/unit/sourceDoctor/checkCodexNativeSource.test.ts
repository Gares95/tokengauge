import * as assert from 'node:assert/strict';
import type {
  CodexCliResolverLabel,
  CodexCliResolverStage,
  CodexProbeExitBucket,
  CodexProbeIoStage,
  CodexProbeStage,
} from '../../../src/adapters/codex/CodexAppServerProbe';
import {
  type CodexPreviousResult,
  type CodexProbeAttemptSnapshot,
  type CodexProbeOutcome,
  createCodexProbeAttemptRecorder,
} from '../../../src/adapters/codex/CodexProbeAttemptRecorder';
import type { CodexChildCleanup } from '../../../src/adapters/codex/spawnCodexAppServer';
import type {
  CodexFreshnessTier,
  CodexProbeRetentionDiagnosticsSnapshot,
  CodexRetentionStepRuleId,
  CodexWindowUsed,
} from '../../../src/cockpit/CodexProbeRetentionGate';
import { COCKPIT_FIELD_REASONS } from '../../../src/core/cockpit/CockpitState';
import type { CodexNativeSourceDoctorInput } from '../../../src/core/sourceDoctor/checkCodexNativeSource';
import { checkCodexNativeSource } from '../../../src/core/sourceDoctor/checkCodexNativeSource';
import type {
  NativeSourceDoctorFinding,
  NativeSourceDoctorSettingsScope,
} from '../../../src/core/sourceDoctor/types';

function attempt(overrides: Partial<CodexProbeAttemptSnapshot> = {}): CodexProbeAttemptSnapshot {
  return {
    stage: 'idle',
    ioStage: 'none',
    sawStderr: false,
    stdoutChunks: 0,
    exitBucket: 'none',
    outcome: 'never_run',
    childCleanup: 'not_started',
    previousResult: 'none',
    previousResultAgeSeconds: undefined,
    cliResolver: 'not_found',
    cliResolverStage: 'nvm_not_found',
    cwdLabel: 'unset',
    ...overrides,
  };
}

// Stage labels alone say how far an attempt got, not how it ended: they read as
// an attempt still in progress with no previous completed result.
function fromStageLabels(
  labels: Pick<CodexProbeAttemptSnapshot, 'stage' | 'ioStage'> &
    Partial<Pick<CodexProbeAttemptSnapshot, 'cliResolver' | 'cliResolverStage'>>,
): CodexProbeAttemptSnapshot {
  return attempt({ outcome: 'in_progress', previousResult: 'none', ...labels });
}

function input(
  overrides: Partial<CodexNativeSourceDoctorInput> = {},
): CodexNativeSourceDoctorInput {
  return {
    visible: true,
    configuredProbeEnabled: false,
    effectiveProbeEnabled: false,
    effectiveScope: 'user',
    codexValuePublished: false,
    attempt: attempt(),
    ...overrides,
  };
}

function ruleIds(report: ReturnType<typeof checkCodexNativeSource>): string[] {
  return report.findings.map((finding) => finding.ruleId);
}

suite('Native Source Doctor — Codex checks', () => {
  test('Hidden Codex card reports no-spawn posture', () => {
    const report = checkCodexNativeSource(input({ visible: false, configuredProbeEnabled: true }));

    assert.equal(report.visible, false);
    assert.deepEqual(ruleIds(report), ['doctor_codex_card_hidden']);
    assert.match(report.findings[0]?.message ?? '', /does not spawn/i);
  });

  test('Visible Codex card with probe off reports opt-in disabled state', () => {
    const report = checkCodexNativeSource(input());

    assert.deepEqual(ruleIds(report), ['doctor_codex_probe_disabled']);
    assert.equal(report.findings[0]?.severity, 'info');
    assert.deepEqual(
      report.findings[0]?.facts?.find((fact) => fact.name === 'effective scope')?.value,
      'user',
    );
  });

  test('Enabled Codex card consumes existing stage labels without running a probe', () => {
    const consumed = Object.freeze(
      fromStageLabels({
        stage: 'ratelimits_received',
        ioStage: 'response_matched',
        cliResolver: 'extension_path',
        cliResolverStage: 'extension_path_found',
      }),
    );
    const before = { ...consumed };
    const report = checkCodexNativeSource(
      input({
        configuredProbeEnabled: true,
        effectiveProbeEnabled: true,
        effectiveScope: 'workspace',
        loop: {
          lastRefreshAtMs: 1,
          lastPostAtMs: 2,
          lastRefreshTrigger: 'manual',
          lastRefreshRuleId: 'cockpit-refresh-ok',
          pollActive: true,
          watchActive: false,
          probeEnabled: true,
          manualRefreshForcedProbe: true,
        },
        attempt: consumed,
      }),
    );

    assert.deepEqual(ruleIds(report), [
      'doctor_codex_probe_enabled',
      'doctor_codex_probe_stage',
      'doctor_codex_probe_not_started',
    ]);
    // An attempt still in progress is info: the stage follows the outcome.
    assert.equal(report.findings[1]?.severity, 'info');
    assert.deepEqual(
      report.findings[1]?.facts?.find((fact) => fact.name === 'probe stage')?.value,
      'ratelimits_received',
    );
    assert.equal(
      report.findings[1]?.facts?.find((fact) => fact.name === 'attempt outcome')?.value,
      'in_progress',
    );
    assert.equal(
      report.findings[1]?.facts?.find((fact) => fact.name === 'previous completed result')?.value,
      'none',
    );
    assert.match(report.findings[0]?.message ?? '', /does not run a new Codex probe/);
    assert.deepEqual(consumed, before, 'the Doctor only reads the existing attempt record');
  });

  test('Retained fresh value reports recognized window state', () => {
    const report = checkCodexNativeSource(
      input({
        configuredProbeEnabled: true,
        effectiveProbeEnabled: true,
        retention: {
          probeEnabled: true,
          hasLastKnownValid: true,
          lastStepRuleId: 'codex_retention_accepted_fresh',
          lastAppliedReason: undefined,
          lastProbeAgeBucketSeconds: 5,
          freshnessTier: 'fresh',
          windowUsed: 'both',
          resetAtPresent: true,
          reducerRejectedLower: false,
        },
        attempt: fromStageLabels({ stage: 'completed', ioStage: 'response_matched' }),
      }),
    );

    assert.ok(ruleIds(report).includes('doctor_codex_last_known_value'));
    assert.equal(
      report.findings.find((finding) => finding.ruleId === 'doctor_codex_last_known_value')
        ?.severity,
      'ok',
    );
  });

  test('Fresh valid retained snapshot with no failure reason remains OK', () => {
    const report = checkCodexNativeSource(
      input({
        configuredProbeEnabled: true,
        effectiveProbeEnabled: true,
        retention: {
          probeEnabled: true,
          hasLastKnownValid: true,
          lastStepRuleId: 'codex_retention_accepted_fresh',
          lastAppliedReason: undefined,
          lastProbeAgeBucketSeconds: 5,
          freshnessTier: 'fresh',
          windowUsed: 'weekly',
          resetAtPresent: true,
          reducerRejectedLower: false,
        },
        attempt: fromStageLabels({ stage: 'ratelimits_received', ioStage: 'response_matched' }),
      }),
    );

    const retained = report.findings.find(
      (finding) => finding.ruleId === 'doctor_codex_last_known_value',
    );
    assert.ok(retained);
    assert.equal(retained.severity, 'ok');
  });

  for (const [reason, expectedAction] of [
    ['codex_probe_timeout', /refresh native status/i],
    ['codex_probe_temporarily_unavailable', /signed in/i],
    ['codex_probe_parse_failed_after_valid', /status response changed/i],
    ['codex_probe_no_data_after_valid', /recognized short or weekly/i],
  ] as const) {
    test(`Valid snapshot followed by ${reason} is a warning`, () => {
      const report = checkCodexNativeSource(
        input({
          configuredProbeEnabled: true,
          effectiveProbeEnabled: true,
          retention: {
            probeEnabled: true,
            hasLastKnownValid: true,
            lastStepRuleId: 'codex_retention_retained_degraded',
            lastAppliedReason: reason,
            lastProbeAgeBucketSeconds: 15,
            freshnessTier: 'retained',
            windowUsed: 'session-5h',
            resetAtPresent: true,
            reducerRejectedLower: false,
          },
          attempt: fromStageLabels({ stage: 'ratelimits_received', ioStage: 'response_matched' }),
        }),
      );

      const degraded = report.findings.find(
        (finding) => finding.ruleId === 'doctor_codex_probe_degraded',
      );
      assert.ok(degraded);
      assert.equal(degraded.severity, 'warning');
      assert.match(degraded.action ?? '', expectedAction);
      assert.equal(JSON.stringify(degraded).includes('62'), false);
    });
  }

  test('Stale retained snapshot is a warning', () => {
    const report = checkCodexNativeSource(
      input({
        configuredProbeEnabled: true,
        effectiveProbeEnabled: true,
        retention: {
          probeEnabled: true,
          hasLastKnownValid: true,
          lastStepRuleId: 'codex_retention_held_stale',
          lastAppliedReason: 'codex_probe_stale',
          lastProbeAgeBucketSeconds: 600,
          freshnessTier: 'stale',
          windowUsed: 'both',
          resetAtPresent: true,
          reducerRejectedLower: false,
        },
        attempt: fromStageLabels({ stage: 'completed', ioStage: 'response_matched' }),
      }),
    );

    const stale = report.findings.find((finding) => finding.ruleId === 'doctor_codex_probe_stale');
    assert.ok(stale);
    assert.equal(stale.severity, 'warning');
  });

  test('Provider summary severity reflects retained degradation', () => {
    const report = checkCodexNativeSource(
      input({
        configuredProbeEnabled: true,
        effectiveProbeEnabled: true,
        retention: {
          probeEnabled: true,
          hasLastKnownValid: true,
          lastStepRuleId: 'codex_retention_retained_degraded',
          lastAppliedReason: 'codex_probe_timeout',
          lastProbeAgeBucketSeconds: 10,
          freshnessTier: 'retained',
          windowUsed: 'both',
          resetAtPresent: true,
          reducerRejectedLower: false,
        },
        attempt: fromStageLabels({ stage: 'completed', ioStage: 'response_matched' }),
      }),
    );

    assert.ok(report.findings.some((finding) => finding.severity === 'warning'));
    assert.equal(
      report.findings.some((finding) => finding.severity === 'blocked'),
      false,
    );
  });

  test('Protocol drift is blocked and does not fabricate a window', () => {
    const report = checkCodexNativeSource(
      input({
        configuredProbeEnabled: true,
        effectiveProbeEnabled: true,
        retention: {
          probeEnabled: true,
          hasLastKnownValid: false,
          lastStepRuleId: 'codex_retention_passed_blocker',
          lastAppliedReason: 'codex_protocol_drift',
          lastProbeAgeBucketSeconds: undefined,
          freshnessTier: 'none',
          windowUsed: 'none',
          resetAtPresent: false,
          reducerRejectedLower: false,
        },
        attempt: fromStageLabels({ stage: 'ratelimits_received', ioStage: 'response_matched' }),
      }),
    );

    const drift = report.findings.find(
      (finding) => finding.ruleId === 'doctor_codex_protocol_drift',
    );
    assert.ok(drift);
    assert.equal(drift.severity, 'blocked');
    assert.deepEqual(drift.facts?.find((fact) => fact.name === 'window used')?.value, 'none');
  });
});

const RULE_IDS = [
  'doctor_codex_probe_not_started',
  'doctor_codex_protocol_drift',
  'doctor_codex_probe_stale',
  'doctor_codex_probe_degraded',
  'doctor_codex_last_known_value',
  'doctor_codex_no_last_known_value',
  'doctor_codex_card_hidden',
  'doctor_codex_probe_disabled',
  'doctor_codex_probe_enabled',
  'doctor_codex_probe_stage',
];

const T0 = Date.parse('2026-06-11T12:00:00.000Z');
const ENABLED = { configuredProbeEnabled: true, effectiveProbeEnabled: true } as const;

function retention(
  overrides: Partial<CodexProbeRetentionDiagnosticsSnapshot> = {},
): CodexProbeRetentionDiagnosticsSnapshot {
  return {
    probeEnabled: true,
    hasLastKnownValid: true,
    lastStepRuleId: 'codex_retention_accepted_fresh',
    lastAppliedReason: undefined,
    lastProbeAgeBucketSeconds: 5,
    freshnessTier: 'fresh',
    windowUsed: 'both',
    resetAtPresent: true,
    reducerRejectedLower: false,
    ...overrides,
  };
}

const HELD_STALE = retention({
  lastStepRuleId: 'codex_retention_held_stale',
  lastAppliedReason: 'codex_probe_stale',
  lastProbeAgeBucketSeconds: 130,
  freshnessTier: 'stale',
  reducerRejectedLower: true,
});

const WINDOW_RESET = retention({
  lastStepRuleId: 'codex_retention_held_stale',
  lastAppliedReason: 'native_window_reset_pending',
  lastProbeAgeBucketSeconds: 40,
  freshnessTier: 'stale',
});

// Attempt snapshots as the production recorder reports them.
type Recorder = ReturnType<typeof createCodexProbeAttemptRecorder>;

function recorded(steps: (recorder: Recorder) => void): CodexProbeAttemptSnapshot {
  let nowMs = T0;
  const recorder = createCodexProbeAttemptRecorder({ now: () => new Date(nowMs) });
  steps(recorder);
  nowMs = T0 + 75_000;
  return recorder.snapshot();
}

function succeedOnce(recorder: Recorder): void {
  const first = recorder.begin();
  first.childStarted();
  first.progress({
    stage: 'parsed',
    ioStage: 'response_matched',
    sawStderr: false,
    stdoutChunks: 2,
    exitBucket: 'none',
  });
  first.finish('succeeded', {
    stage: 'completed',
    ioStage: 'response_matched',
    sawStderr: false,
    stdoutChunks: 2,
    exitBucket: 'none',
  });
  first.cleanup('pending');
  first.cleanup('confirmed');
}

const CANCELLED_ATTEMPTS: Readonly<Record<string, CodexProbeAttemptSnapshot>> = {
  'before any start': recorded((recorder) => {
    succeedOnce(recorder);
    recorder.begin().cancel();
  }),
  'after the child started': recorded((recorder) => {
    succeedOnce(recorder);
    const second = recorder.begin();
    second.childStarted();
    second.cancel();
    second.cleanup('pending');
  }),
  'while waiting for rate limits': recorded((recorder) => {
    succeedOnce(recorder);
    const second = recorder.begin();
    second.childStarted();
    second.progress({
      stage: 'ratelimits_sent',
      ioStage: 'stdin_write_completed',
      sawStderr: false,
      stdoutChunks: 1,
      exitBucket: 'none',
    });
    second.cancel();
    second.cleanup('pending');
  }),
};

function findingOf(
  report: ReturnType<typeof checkCodexNativeSource>,
  ruleId: string,
): NativeSourceDoctorFinding {
  const found = report.findings.find((finding) => finding.ruleId === ruleId);
  assert.ok(found !== undefined, `no ${ruleId} finding`);
  return found;
}

function factOf(finding: NativeSourceDoctorFinding, name: string): unknown {
  return finding.facts?.find((fact) => fact.name === name)?.value;
}

function assertAttemptFacts(
  finding: NativeSourceDoctorFinding,
  expected: {
    outcome: string;
    previous: string;
    age: number | 'unknown';
    published: boolean;
    retained: boolean;
  },
): void {
  assert.equal(factOf(finding, 'attempt outcome'), expected.outcome);
  assert.equal(factOf(finding, 'previous completed result'), expected.previous);
  assert.equal(factOf(finding, 'previous completed age (s)'), expected.age);
  assert.equal(factOf(finding, 'value published for display'), expected.published);
  assert.equal(factOf(finding, 'value retained internally'), expected.retained);
  assert.ok(factOf(finding, 'child cleanup') !== undefined, 'child cleanup fact');
}

// Per-field closed-label contract of the Codex Doctor facts. Each Record must
// list every member of its union and nothing else, so a new label fails to
// compile here until it is reviewed.
const PROBE_STAGES: Record<CodexProbeStage, true> = {
  idle: true,
  spawn_attempted: true,
  cli_not_found: true,
  no_stdio: true,
  run_threw: true,
  spawned: true,
  initialize_sent: true,
  initialize_received: true,
  initialized_sent: true,
  ratelimits_sent: true,
  ratelimits_received: true,
  parsed: true,
  completed: true,
};
const IO_STAGES: Record<CodexProbeIoStage, true> = {
  none: true,
  stdin_write_started: true,
  stdin_write_completed: true,
  stdout_chunk_received: true,
  stdout_line_received: true,
  stdout_json_parsed: true,
  notification_received: true,
  response_matched: true,
};
const EXIT_BUCKETS: Record<CodexProbeExitBucket, true> = {
  none: true,
  zero: true,
  nonzero: true,
  signal: true,
};
const RESOLVERS: Record<CodexCliResolverLabel, true> = {
  extension_path: true,
  user_shell: true,
  user_bin: true,
  nvm: true,
  configured: true,
  not_found: true,
};
const RESOLVER_STAGES: Record<CodexCliResolverStage, true> = {
  extension_path_found: true,
  extension_path_not_found: true,
  user_shell_found: true,
  user_shell_not_found: true,
  user_bin_found: true,
  user_bin_not_found: true,
  nvm_found: true,
  nvm_not_found: true,
};
const NOT_REACHED = { not_reached: true } as const;
const OUTCOMES: Record<CodexProbeOutcome, true> = {
  never_run: true,
  in_progress: true,
  succeeded: true,
  failed: true,
  cancelled: true,
};
const CLEANUPS: Record<CodexChildCleanup, true> = {
  not_started: true,
  pending: true,
  confirmed: true,
  unconfirmed: true,
};
const PREVIOUS_RESULTS: Record<CodexPreviousResult, true> = {
  none: true,
  succeeded: true,
  failed: true,
};
const SCOPES: Record<NativeSourceDoctorSettingsScope, true> = {
  default: true,
  user: true,
  remote: true,
  userOrRemote: true,
  workspace: true,
  workspaceFolder: true,
};
const RETENTION_STEPS: Record<CodexRetentionStepRuleId, true> = {
  codex_retention_idle: true,
  codex_retention_accepted_fresh: true,
  codex_retention_retained_degraded: true,
  codex_retention_injected_retained: true,
  codex_retention_held_fresh: true,
  codex_retention_held_stale: true,
  codex_retention_injected_pending: true,
  codex_retention_passed_blocker: true,
  codex_retention_passed_through: true,
};
const FRESHNESS_TIERS: Record<CodexFreshnessTier, true> = {
  fresh: true,
  retained: true,
  stale: true,
  none: true,
};
const WINDOWS: Record<CodexWindowUsed, true> = {
  'session-5h': true,
  weekly: true,
  both: true,
  none: true,
};

type FactRule =
  | { readonly kind: 'label'; readonly labels: readonly string[] }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'count' }
  | { readonly kind: 'seconds' };

const closedLabels = (labels: Readonly<Record<string, true>>): FactRule => ({
  kind: 'label',
  labels: Object.keys(labels),
});
const BOOLEAN: FactRule = { kind: 'boolean' };

const FACT_RULES: Readonly<Record<string, FactRule>> = {
  'configured probe setting': BOOLEAN,
  'effective scope': closedLabels(SCOPES),
  'poll loop active': BOOLEAN,
  'watch loop active': BOOLEAN,
  'probe stage': closedLabels(PROBE_STAGES),
  'io stage': closedLabels(IO_STAGES),
  'stderr seen': BOOLEAN,
  'stdout chunks': { kind: 'count' },
  'child exit': closedLabels(EXIT_BUCKETS),
  'cli resolver': closedLabels({ ...RESOLVERS, ...NOT_REACHED }),
  'cli resolver stage': closedLabels({ ...RESOLVER_STAGES, ...NOT_REACHED }),
  'attempt outcome': closedLabels(OUTCOMES),
  'child cleanup': closedLabels(CLEANUPS),
  'previous completed result': closedLabels(PREVIOUS_RESULTS),
  'previous completed age (s)': { kind: 'seconds' },
  'value published for display': BOOLEAN,
  'value retained internally': BOOLEAN,
  'last step': closedLabels(RETENTION_STEPS),
  'last reason': { kind: 'label', labels: [...COCKPIT_FIELD_REASONS, 'none'] },
  'freshness tier': closedLabels(FRESHNESS_TIERS),
  'window used': closedLabels(WINDOWS),
  'reset present': BOOLEAN,
  'reducer rejected lower': BOOLEAN,
  'recognized window state': closedLabels(WINDOWS),
};

// Undefined when the value is allowed for that fact, else why it is not.
function closedFactViolation(name: string, value: unknown): string | undefined {
  const rule = Object.hasOwn(FACT_RULES, name) ? FACT_RULES[name] : undefined;
  if (rule === undefined) return `unknown fact ${name}`;
  switch (rule.kind) {
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'not a boolean';
    case 'count':
      return Number.isSafeInteger(value) && (value as number) >= 0 ? undefined : 'not a count';
    case 'seconds':
      if (value === 'unknown') return undefined;
      return Number.isSafeInteger(value) && (value as number) >= 0
        ? undefined
        : 'not a whole-second bucket';
    case 'label':
      return typeof value === 'string' && rule.labels.includes(value)
        ? undefined
        : 'not a closed label';
  }
}

suite('Native Source Doctor — Codex probe outcome apart from its stage', () => {
  test('DR-1 an attempt in progress is info with its outcome and the previous completed result', () => {
    const report = checkCodexNativeSource(
      input({
        ...ENABLED,
        retention: retention(),
        codexValuePublished: true,
        attempt: attempt({
          outcome: 'in_progress',
          stage: 'initialize_sent',
          previousResult: 'succeeded',
          previousResultAgeSeconds: 75,
        }),
      }),
    );
    const stage = findingOf(report, 'doctor_codex_probe_stage');
    assert.equal(stage.severity, 'info');
    assertAttemptFacts(stage, {
      outcome: 'in_progress',
      previous: 'succeeded',
      age: 75,
      published: true,
      retained: true,
    });
  });

  test('DR-2 a lower-only success held last known: the stage is never a warning; retention still reports stale', () => {
    const report = checkCodexNativeSource(
      input({
        ...ENABLED,
        retention: HELD_STALE,
        attempt: recorded((recorder) => {
          succeedOnce(recorder);
          succeedOnce(recorder);
        }),
      }),
    );
    const stage = findingOf(report, 'doctor_codex_probe_stage');
    assert.notEqual(stage.severity, 'warning');
    assert.ok(['ok', 'info'].includes(stage.severity), stage.severity);
    assert.equal(findingOf(report, 'doctor_codex_probe_stale').severity, 'warning');
  });

  test('DR-3 a failed attempt is a stage warning beside the retention finding', () => {
    const report = checkCodexNativeSource(
      input({
        ...ENABLED,
        retention: retention({
          lastStepRuleId: 'codex_retention_retained_degraded',
          lastAppliedReason: 'codex_probe_timeout',
          freshnessTier: 'retained',
        }),
        attempt: attempt({
          outcome: 'failed',
          stage: 'ratelimits_sent',
          previousResult: 'succeeded',
          previousResultAgeSeconds: 60,
        }),
      }),
    );
    assert.equal(findingOf(report, 'doctor_codex_probe_stage').severity, 'warning');
    assert.equal(findingOf(report, 'doctor_codex_probe_degraded').severity, 'warning');
  });

  for (const [when, cancelled] of Object.entries(CANCELLED_ATTEMPTS)) {
    test(`DR-4 an attempt cancelled ${when} with the probe still on is info and never spawn_attempted`, () => {
      const report = checkCodexNativeSource(input({ ...ENABLED, attempt: cancelled }));
      const stage = findingOf(report, 'doctor_codex_probe_stage');
      assert.equal(stage.severity, 'info');
      assert.notEqual(factOf(stage, 'probe stage'), 'spawn_attempted');
      assertAttemptFacts(stage, {
        outcome: 'cancelled',
        previous: 'succeeded',
        age: 75,
        published: false,
        retained: false,
      });
    });
  }

  test('DR-5 consent withdrawn after a success: disabled info with the outcome as it happened and no value held', () => {
    const outcomes = {
      cancelled: CANCELLED_ATTEMPTS['while waiting for rate limits'],
      succeeded: recorded((recorder) => {
        succeedOnce(recorder);
        succeedOnce(recorder);
      }),
    };
    for (const [outcome, snapshot] of Object.entries(outcomes)) {
      // Even a retention snapshot that still holds a value never reads as held.
      const report = checkCodexNativeSource(
        input({ configuredProbeEnabled: false, retention: retention(), attempt: snapshot }),
      );
      assert.deepEqual(ruleIds(report), ['doctor_codex_probe_disabled']);
      const disabled = findingOf(report, 'doctor_codex_probe_disabled');
      assert.equal(disabled.severity, 'info');
      assertAttemptFacts(disabled, {
        outcome,
        previous: 'succeeded',
        age: 75,
        published: false,
        retained: false,
      });
    }
  });

  test('DR-6 a hidden card reports the same facts with no value held', () => {
    const report = checkCodexNativeSource(
      input({
        visible: false,
        configuredProbeEnabled: true,
        retention: retention(),
        attempt: CANCELLED_ATTEMPTS['while waiting for rate limits'],
      }),
    );
    assert.deepEqual(ruleIds(report), ['doctor_codex_card_hidden']);
    const hidden = findingOf(report, 'doctor_codex_card_hidden');
    assert.equal(hidden.severity, 'info');
    assertAttemptFacts(hidden, {
      outcome: 'cancelled',
      previous: 'succeeded',
      age: 75,
      published: false,
      retained: false,
    });
  });

  test('DR-7 every held window expired: probe stale says the window reset and no value is shown', () => {
    const report = checkCodexNativeSource(
      input({
        ...ENABLED,
        retention: WINDOW_RESET,
        attempt: attempt({ outcome: 'succeeded', stage: 'completed', previousResult: 'succeeded' }),
      }),
    );
    const stale = findingOf(report, 'doctor_codex_probe_stale');
    assert.match(stale.message, /usage window has reset/);
    assert.match(stale.message, /no Codex value is shown/);
    assert.equal(
      JSON.stringify(report).includes('is showing a sanitized last-known Codex value'),
      false,
    );
  });

  test('DR-8 every fact value is a closed label of its field, boolean or whole-second bucket', () => {
    const waiting = CANCELLED_ATTEMPTS['while waiting for rate limits'];
    const started = CANCELLED_ATTEMPTS['after the child started'];
    const failed = recorded((recorder) => {
      succeedOnce(recorder);
      const second = recorder.begin();
      second.cliResolver('extension_path', 'extension_path_found');
      second.childStarted();
      second.progress({
        stage: 'initialize_sent',
        ioStage: 'stdout_chunk_received',
        sawStderr: true,
        stdoutChunks: 3,
        exitBucket: 'none',
      });
      second.childExit('nonzero');
      second.finish('failed');
      second.cleanup('pending');
    });
    const inputs: CodexNativeSourceDoctorInput[] = [
      input({
        ...ENABLED,
        effectiveScope: 'workspaceFolder',
        retention: retention({ windowUsed: 'session-5h' }),
        attempt: attempt({ outcome: 'in_progress' }),
      }),
      input({
        ...ENABLED,
        retention: { ...HELD_STALE, windowUsed: 'session-5h' },
        attempt: CANCELLED_ATTEMPTS['before any start'],
      }),
      input({ ...ENABLED, retention: WINDOW_RESET, attempt: started }),
      input({
        ...ENABLED,
        effectiveScope: 'workspaceFolder',
        retention: retention({
          lastStepRuleId: 'codex_retention_retained_degraded',
          lastAppliedReason: 'codex_probe_timeout',
          freshnessTier: 'retained',
          windowUsed: 'session-5h',
        }),
        attempt: failed,
      }),
      input({
        ...ENABLED,
        retention: retention({
          hasLastKnownValid: false,
          lastStepRuleId: 'codex_retention_passed_blocker',
          lastAppliedReason: 'codex_protocol_drift',
          freshnessTier: 'none',
          windowUsed: 'none',
          resetAtPresent: false,
        }),
        attempt: failed,
      }),
      input({
        ...ENABLED,
        retention: retention({
          hasLastKnownValid: false,
          lastStepRuleId: 'codex_retention_idle',
          freshnessTier: 'none',
          windowUsed: 'none',
        }),
        attempt: attempt(),
      }),
      input({ ...ENABLED, attempt: waiting }),
      input({ effectiveScope: 'workspaceFolder', retention: retention(), attempt: waiting }),
      input({ visible: false, attempt: waiting }),
    ];
    const seen = new Map<string, Set<unknown>>();
    for (const [index, candidate] of inputs.entries()) {
      const ageDigits = String(candidate.attempt.previousResultAgeSeconds ?? 0).length;
      for (const finding of checkCodexNativeSource(candidate).findings) {
        for (const fact of finding.facts ?? []) {
          const value = String(fact.value);
          const where = `input ${index} ${finding.ruleId} ${fact.name}: ${value}`;
          assert.match(value, /^[A-Za-z0-9_ ()-]+$/, where);
          assert.ok(!value.includes('/') && !value.includes('\\'), where);
          for (const run of value.match(/[0-9]+/g) ?? []) {
            assert.ok(run.length <= ageDigits, where);
          }
          assert.equal(closedFactViolation(fact.name, fact.value), undefined, where);
          const values = seen.get(fact.name) ?? new Set<unknown>();
          values.add(fact.value);
          seen.set(fact.name, values);
        }
      }
    }
    // The real existing labels with an uppercase letter or a hyphen were exercised.
    assert.ok(seen.get('window used')?.has('session-5h'), 'session-5h not exercised');
    assert.ok(seen.get('effective scope')?.has('workspaceFolder'), 'workspaceFolder not exercised');
    assert.deepEqual([...seen.keys()].sort(), Object.keys(FACT_RULES).sort());
  });

  test('DR-8 the closed-label contract rejects free text, paths, identifiers, output and secrets', () => {
    const rejected = [
      'Codex is signed in and ready',
      '/home/private-user/.codex/auth.json',
      'C:\\Users\\private-user\\.codex\\config.toml',
      '~/.codex/sessions',
      '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f',
      'pid 48213',
      'Error: spawn codex ENOENT',
      'codex-cli 0.177.4',
      '{"jsonrpc":"2.0","id":2,"result":{}}',
      'sk-proj-abc123SECRET',
      'Bearer eyJhbGciOiJIUzI1NiJ9',
      'user@example.com',
      'session-5h workspaceFolder',
    ];
    for (const name of Object.keys(FACT_RULES)) {
      for (const value of rejected) {
        assert.notEqual(closedFactViolation(name, value), undefined, `${name}: ${value}`);
      }
    }
    // Free text can pass the character check; the per-field contract is what refuses it.
    assert.match('Codex is signed in and ready', /^[A-Za-z0-9_ ()-]+$/);
    for (const [name, rule] of Object.entries(FACT_RULES)) {
      if (rule.kind !== 'label') continue;
      for (const allowed of rule.labels) {
        assert.match(allowed, /^[A-Za-z0-9_ ()-]+$/, `${name}: ${allowed}`);
        assert.equal(closedFactViolation(name, allowed), undefined, `${name}: ${allowed}`);
      }
    }
    assert.notEqual(closedFactViolation('window used', 'weekly-limit'), undefined);
    assert.notEqual(closedFactViolation('effective scope', 'workspacefolder'), undefined);
    assert.notEqual(closedFactViolation('value published for display', 'true'), undefined);
    assert.notEqual(closedFactViolation('value retained internally', 'false'), undefined);
    assert.notEqual(closedFactViolation('stdout chunks', -1), undefined);
    assert.notEqual(closedFactViolation('stdout chunks', 1.5), undefined);
    assert.notEqual(closedFactViolation('previous completed age (s)', 75.4), undefined);
    assert.notEqual(closedFactViolation('previous completed age (s)', -3), undefined);
    assert.notEqual(closedFactViolation('raw stderr', 'none'), undefined);
    assert.equal(closedFactViolation('previous completed age (s)', 'unknown'), undefined);
    for (const name of ['cli resolver', 'cli resolver stage']) {
      assert.equal(closedFactViolation(name, 'not_reached'), undefined, name);
      assert.notEqual(closedFactViolation(name, 'not reached'), undefined, name);
      assert.notEqual(closedFactViolation(name, 'not_reached yet'), undefined, name);
    }
  });

  test('DR-11 no current cockpit loop: retention not started describes the current loop and carries nothing over', () => {
    const report = checkCodexNativeSource(input({ ...ENABLED, attempt: attempt() }));
    const finding = findingOf(report, 'doctor_codex_probe_not_started');
    assert.equal(finding.severity, 'info');
    assert.match(finding.title, /current/i);
    assert.match(finding.message, /no cockpit loop is running right now/);
    assert.match(finding.message, /before the cockpit first starts/);
    assert.match(finding.message, /restarts after a settings change/);
    assert.match(finding.message, /after a failed setup until the cockpit is opened or refreshed/);
    assert.match(finding.message, /earlier cockpit loop are not carried over/);
  });

  test('DR-12 no valid value yet is scoped to the current cockpit loop', () => {
    const report = checkCodexNativeSource(
      input({
        ...ENABLED,
        retention: retention({
          hasLastKnownValid: false,
          lastStepRuleId: 'codex_retention_idle',
          freshnessTier: 'none',
          windowUsed: 'none',
        }),
        attempt: attempt(),
      }),
    );
    const finding = findingOf(report, 'doctor_codex_no_last_known_value');
    assert.equal(finding.severity, 'warning');
    assert.match(finding.message, /since the current cockpit loop started/);
  });

  test('DR-13 no Codex finding speaks of the extension-host session', () => {
    const noValue = retention({
      hasLastKnownValid: false,
      lastStepRuleId: 'codex_retention_idle',
      freshnessTier: 'none',
      windowUsed: 'none',
    });
    const outcomes = ['never_run', 'in_progress', 'succeeded', 'failed', 'cancelled'] as const;
    for (const held of [undefined, retention(), HELD_STALE, WINDOW_RESET, noValue]) {
      for (const outcome of outcomes) {
        for (const visible of [true, false]) {
          const report = checkCodexNativeSource(
            input({ ...ENABLED, visible, retention: held, attempt: attempt({ outcome }) }),
          );
          for (const finding of report.findings) {
            const text = `${finding.title} ${finding.message}`;
            assert.ok(!/extension-host session|in this session/i.test(text), text);
          }
        }
      }
    }
  });

  test('DR-14 a retained value that is not published is never described as shown', () => {
    const degraded = retention({
      lastStepRuleId: 'codex_retention_retained_degraded',
      lastAppliedReason: 'codex_probe_timeout',
      freshnessTier: 'retained',
    });
    for (const [held, ruleId] of [
      [HELD_STALE, 'doctor_codex_probe_stale'],
      [degraded, 'doctor_codex_probe_degraded'],
      [retention(), 'doctor_codex_last_known_value'],
    ] as const) {
      const shown = findingOf(
        checkCodexNativeSource(input({ ...ENABLED, retention: held, codexValuePublished: true })),
        ruleId,
      );
      const kept = findingOf(
        checkCodexNativeSource(input({ ...ENABLED, retention: held, codexValuePublished: false })),
        ruleId,
      );
      assert.equal(kept.severity, shown.severity, ruleId);
      assert.doesNotMatch(kept.message, /showing|has a sanitized Codex value/, ruleId);
      assert.match(kept.message, /cockpit cards and status bar carry no Codex value/, ruleId);
      assert.match(kept.message, /keeps a sanitized last-known Codex value internally/, ruleId);
    }
    for (const held of [HELD_STALE, degraded]) {
      const report = checkCodexNativeSource(
        input({ ...ENABLED, retention: held, codexValuePublished: true }),
      );
      assert.match(JSON.stringify(report), /is showing a sanitized last-known Codex value/);
    }
  });

  test('DR-15 the value facts are published for display and retained internally, never held or visible', () => {
    const inputs: CodexNativeSourceDoctorInput[] = [
      input({ ...ENABLED, retention: retention(), codexValuePublished: true }),
      input({ ...ENABLED, retention: WINDOW_RESET }),
      input({ ...ENABLED }),
      input({ retention: retention(), codexValuePublished: true }),
      input({ visible: false, retention: retention(), codexValuePublished: true }),
    ];
    for (const candidate of inputs) {
      for (const finding of checkCodexNativeSource(candidate).findings) {
        const names = (finding.facts ?? []).map((fact) => fact.name);
        assert.ok(!names.includes('value held'), finding.ruleId);
        assert.deepEqual(
          names.filter((name) => /visible|held/.test(name)),
          [],
          finding.ruleId,
        );
        if (names.includes('attempt outcome')) {
          assert.ok(names.includes('value published for display'), finding.ruleId);
          assert.ok(names.includes('value retained internally'), finding.ruleId);
        }
      }
    }
    const reset = findingOf(
      checkCodexNativeSource(input({ ...ENABLED, retention: WINDOW_RESET })),
      'doctor_codex_probe_stage',
    );
    assert.equal(factOf(reset, 'value published for display'), false);
    assert.equal(factOf(reset, 'value retained internally'), true);
    const noLoop = findingOf(
      checkCodexNativeSource(input({ ...ENABLED })),
      'doctor_codex_probe_stage',
    );
    assert.equal(factOf(noLoop, 'value retained internally'), false, 'no loop retains nothing');
  });

  test('DR-10 an attempt cancelled before resolution completed reports both resolver facts as not_reached', () => {
    const report = checkCodexNativeSource(
      input({
        ...ENABLED,
        retention: retention(),
        attempt: CANCELLED_ATTEMPTS['before any start'],
      }),
    );
    const stage = findingOf(report, 'doctor_codex_probe_stage');
    assert.equal(factOf(stage, 'attempt outcome'), 'cancelled');
    assert.equal(factOf(stage, 'cli resolver'), 'not_reached');
    assert.equal(factOf(stage, 'cli resolver stage'), 'not_reached');
  });

  test('DR-9 every input produces only the ten existing Codex rule IDs, and all of them', () => {
    const retentions: (CodexProbeRetentionDiagnosticsSnapshot | undefined)[] = [
      undefined,
      retention(),
      HELD_STALE,
      WINDOW_RESET,
      retention({
        lastStepRuleId: 'codex_retention_retained_degraded',
        lastAppliedReason: 'codex_probe_timeout',
        freshnessTier: 'retained',
      }),
      retention({
        hasLastKnownValid: false,
        lastStepRuleId: 'codex_retention_passed_blocker',
        lastAppliedReason: 'codex_protocol_drift',
        freshnessTier: 'none',
        windowUsed: 'none',
      }),
      retention({
        hasLastKnownValid: false,
        lastStepRuleId: 'codex_retention_passed_blocker',
        lastAppliedReason: 'codex_probe_timeout',
        freshnessTier: 'none',
        windowUsed: 'none',
      }),
      retention({
        hasLastKnownValid: false,
        lastStepRuleId: 'codex_retention_idle',
        freshnessTier: 'none',
        windowUsed: 'none',
      }),
    ];
    const outcomes = ['never_run', 'in_progress', 'succeeded', 'failed', 'cancelled'] as const;
    const seen = new Set<string>();
    for (const visible of [true, false]) {
      for (const effectiveProbeEnabled of [true, false]) {
        for (const held of retentions) {
          for (const outcome of outcomes) {
            const report = checkCodexNativeSource(
              input({
                visible,
                configuredProbeEnabled: effectiveProbeEnabled,
                effectiveProbeEnabled,
                retention: held,
                attempt: attempt({ outcome }),
              }),
            );
            for (const id of ruleIds(report)) seen.add(id);
          }
        }
      }
    }
    assert.deepEqual([...seen].sort(), [...RULE_IDS].sort());
  });
});
