// The Codex probe attempt record behind Cockpit Diagnostics and the Source
// Doctor: outcome apart from stage, previous completed result, child cleanup,
// and generation ownership, on a fake clock.

import * as assert from 'node:assert/strict';
import type { CodexProbeStage } from '../../../../src/adapters/codex/CodexAppServerProbe';
import {
  type CodexPreviousResult,
  type CodexProbeAttempt,
  type CodexProbeAttemptSnapshot,
  type CodexProbeOutcome,
  codexProbeDiagnosticsLines,
  createCodexProbeAttemptRecorder,
} from '../../../../src/adapters/codex/CodexProbeAttemptRecorder';
import type { CodexGatedProbeMarkers } from '../../../../src/adapters/codex/CodexStatusSource';
import type { CodexChildCleanup } from '../../../../src/adapters/codex/spawnCodexAppServer';

const T0 = Date.parse('2026-06-11T12:00:00.000Z');
const SECOND = 1000;

const OUTCOMES = ['never_run', 'in_progress', 'succeeded', 'failed', 'cancelled'] as const;
const PREVIOUS_RESULTS = ['none', 'succeeded', 'failed'] as const;
const CHILD_CLEANUPS = ['not_started', 'pending', 'confirmed', 'unconfirmed'] as const;

// Compiles only while the union and the literal array name the same values.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const outcomesExact: Same<CodexProbeOutcome, (typeof OUTCOMES)[number]> = true;
const previousExact: Same<CodexPreviousResult, (typeof PREVIOUS_RESULTS)[number]> = true;
const cleanupExact: Same<CodexChildCleanup, (typeof CHILD_CLEANUPS)[number]> = true;

const LINE = /^- codex (probe|cli) [a-z ()]+: [a-z0-9_]+$/;

function markers(
  stage: CodexProbeStage,
  overrides: Partial<CodexGatedProbeMarkers> = {},
): CodexGatedProbeMarkers {
  return {
    stage,
    ioStage: 'none',
    sawStderr: false,
    stdoutChunks: 0,
    exitBucket: 'none',
    ...overrides,
  };
}

function makeRecorder() {
  let nowMs = T0;
  const recorder = createCodexProbeAttemptRecorder({ now: () => new Date(nowMs) });
  return {
    recorder,
    at(ms: number): void {
      nowMs = ms;
    },
  };
}

function succeed(attempt: CodexProbeAttempt): void {
  attempt.progress(markers('parsed', { ioStage: 'response_matched', stdoutChunks: 2 }));
  attempt.finish(
    'succeeded',
    markers('completed', { ioStage: 'response_matched', stdoutChunks: 2 }),
  );
}

function except(snapshot: CodexProbeAttemptSnapshot, ...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !keys.includes(key)));
}

suite('Codex probe attempt recorder', () => {
  test('A-1 never_run, then begin: in progress at spawn_attempted with no previous result', () => {
    const { recorder } = makeRecorder();
    assert.deepEqual(recorder.snapshot(), {
      stage: 'idle',
      ioStage: 'none',
      sawStderr: false,
      stdoutChunks: 0,
      exitBucket: 'none',
      outcome: 'never_run',
      childCleanup: 'not_started',
      previousResult: 'none',
      previousResultAgeSeconds: undefined,
      cliResolver: 'not_reached',
      cliResolverStage: 'not_reached',
      cwdLabel: 'unset',
    });
    recorder.begin();
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.outcome, 'in_progress');
    assert.equal(snapshot.stage, 'spawn_attempted');
    assert.equal(snapshot.childCleanup, 'not_started');
    assert.equal(snapshot.previousResult, 'none');
    assert.equal(snapshot.previousResultAgeSeconds, undefined);
  });

  test('A-2 succeeded, then begin: that result and its time become the previous completed result', () => {
    const { recorder, at } = makeRecorder();
    succeed(recorder.begin());
    at(T0 + 75 * SECOND);
    recorder.begin();
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.outcome, 'in_progress');
    assert.equal(snapshot.stage, 'spawn_attempted');
    assert.equal(snapshot.previousResult, 'succeeded');
    assert.equal(snapshot.previousResultAgeSeconds, 75);
  });

  test('A-3 failed, then begin: the failure and its time become the previous completed result', () => {
    const { recorder, at } = makeRecorder();
    succeed(recorder.begin());
    at(T0 + 60 * SECOND);
    recorder.begin().finish('failed', markers('ratelimits_sent'));
    at(T0 + 90 * SECOND);
    recorder.begin();
    assert.equal(recorder.snapshot().previousResult, 'failed');
    assert.equal(recorder.snapshot().previousResultAgeSeconds, 30);
  });

  test('A-4 cancelled, then begin: the previous completed result is unchanged', () => {
    const { recorder, at } = makeRecorder();
    succeed(recorder.begin());
    at(T0 + 60 * SECOND);
    recorder.begin().cancel();
    at(T0 + 100 * SECOND);
    recorder.begin();
    assert.equal(recorder.snapshot().previousResult, 'succeeded');
    assert.equal(recorder.snapshot().previousResultAgeSeconds, 100);
  });

  test('A-5 progress keeps the furthest stage and the latest I/O markers', () => {
    const { recorder } = makeRecorder();
    const attempt = recorder.begin();
    attempt.progress(markers('initialize_sent', { ioStage: 'stdin_write_completed' }));
    attempt.progress(markers('spawned', { ioStage: 'stdout_chunk_received', stdoutChunks: 1 }));
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.outcome, 'in_progress');
    assert.equal(snapshot.stage, 'initialize_sent');
    assert.equal(snapshot.ioStage, 'stdout_chunk_received');
    assert.equal(snapshot.stdoutChunks, 1);
  });

  test('A-6 a valid result: succeeded at completed', () => {
    const { recorder } = makeRecorder();
    succeed(recorder.begin());
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.outcome, 'succeeded');
    assert.equal(snapshot.stage, 'completed');
    assert.equal(snapshot.previousResult, 'none');
  });

  test('A-7 a closed failure: failed at the result stage', () => {
    const { recorder } = makeRecorder();
    const attempt = recorder.begin();
    attempt.progress(markers('ratelimits_sent'));
    attempt.finish('failed', markers('cli_not_found'));
    assert.equal(recorder.snapshot().outcome, 'failed');
    assert.equal(recorder.snapshot().stage, 'cli_not_found');
  });

  test('A-8 an unexpected throw: failed at the furthest stage reached', () => {
    const { recorder } = makeRecorder();
    const attempt = recorder.begin();
    attempt.progress(markers('ratelimits_sent', { ioStage: 'stdin_write_completed' }));
    attempt.finish('failed');
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.outcome, 'failed');
    assert.equal(snapshot.stage, 'ratelimits_sent');
    assert.equal(snapshot.ioStage, 'stdin_write_completed');
  });

  test('A-9 an abort: cancelled at the furthest stage reached, never a failure', () => {
    const { recorder } = makeRecorder();
    const attempt = recorder.begin();
    attempt.progress(markers('initialize_sent'));
    attempt.cancel();
    assert.equal(recorder.snapshot().outcome, 'cancelled');
    assert.equal(recorder.snapshot().stage, 'initialize_sent');
  });

  test('A-10a after a final outcome only the child exit and cleanup fields change', () => {
    const { recorder } = makeRecorder();
    const attempt = recorder.begin();
    succeed(attempt);
    const final = recorder.snapshot();
    attempt.progress(markers('ratelimits_sent', { ioStage: 'stdout_line_received' }));
    attempt.finish('failed', markers('run_threw'));
    attempt.cancel();
    assert.deepEqual(recorder.snapshot(), final, 'progress, finish and cancel after the outcome');
    attempt.childExit('signal');
    assert.equal(attempt.cleanup('pending'), true);
    assert.equal(attempt.cleanup('confirmed'), true);
    const after = recorder.snapshot();
    assert.equal(after.exitBucket, 'signal');
    assert.equal(after.childCleanup, 'confirmed');
    assert.deepEqual(
      except(after, 'exitBucket', 'childCleanup'),
      except(final, 'exitBucket', 'childCleanup'),
    );
  });

  test('A-10b every event from an older attempt is ignored', () => {
    const { recorder } = makeRecorder();
    const older = recorder.begin();
    recorder.begin();
    const newest = recorder.snapshot();
    older.progress(markers('ratelimits_sent', { ioStage: 'response_matched', stdoutChunks: 3 }));
    older.childStarted();
    older.cancel();
    older.finish('succeeded', markers('completed'));
    older.childExit('nonzero');
    older.cliResolver('user_shell', 'user_shell_found');
    older.cwd('configured');
    assert.equal(older.cleanup('unconfirmed'), false);
    assert.deepEqual(recorder.snapshot(), newest);
  });

  test('A-11 the previous result age is whole seconds, unknown without one or when ahead of the clock', () => {
    const { recorder, at } = makeRecorder();
    recorder.begin();
    assert.equal(recorder.snapshot().previousResultAgeSeconds, undefined, 'no previous result');
    at(T0 + 10 * SECOND);
    succeed(recorder.begin());
    recorder.begin();
    for (const [elapsedMs, seconds] of [
      [0, 0],
      [1_400, 1],
      [1_500, 2],
      [74_600, 75],
    ] as const) {
      at(T0 + 10 * SECOND + elapsedMs);
      assert.equal(recorder.snapshot().previousResultAgeSeconds, seconds, `${elapsedMs} ms`);
    }
    at(T0 + 9 * SECOND);
    assert.equal(recorder.snapshot().previousResultAgeSeconds, undefined, 'ahead of the clock');
  });

  test('A-12 outcome, previous result and child cleanup are the closed sets', () => {
    assert.equal(outcomesExact && previousExact && cleanupExact, true);
    const { recorder } = makeRecorder();
    const outcomes = new Set<CodexProbeOutcome>([recorder.snapshot().outcome]);
    const previous = new Set<CodexPreviousResult>([recorder.snapshot().previousResult]);
    const cleanups = new Set<CodexChildCleanup>([recorder.snapshot().childCleanup]);
    const observe = (): void => {
      const snapshot = recorder.snapshot();
      outcomes.add(snapshot.outcome);
      previous.add(snapshot.previousResult);
      cleanups.add(snapshot.childCleanup);
    };
    const first = recorder.begin();
    observe();
    succeed(first);
    first.cleanup('pending');
    observe();
    first.cleanup('confirmed');
    observe();
    const second = recorder.begin();
    second.finish('failed', markers('ratelimits_sent'));
    second.cleanup('unconfirmed');
    observe();
    recorder.begin().cancel();
    observe();
    recorder.begin();
    observe();
    assert.deepEqual([...outcomes].sort(), [...OUTCOMES].sort());
    assert.deepEqual([...previous].sort(), [...PREVIOUS_RESULTS].sort());
    assert.deepEqual([...cleanups].sort(), [...CHILD_CLEANUPS].sort());
  });

  test('A-13 cleanup reports whether it was recorded: false once a newer attempt exists', () => {
    const { recorder } = makeRecorder();
    const first = recorder.begin();
    assert.equal(first.cleanup('pending'), true);
    succeed(first);
    assert.equal(first.cleanup('confirmed'), true, 'still the latest after its outcome');
    recorder.begin();
    assert.equal(first.cleanup('confirmed'), false);
    assert.equal(first.cleanup('unconfirmed'), false);
    assert.equal(recorder.snapshot().childCleanup, 'not_started');
  });

  test('A-15 an abort before any start evidence reads idle with cleanup not started', () => {
    const { recorder } = makeRecorder();
    recorder.begin().cancel();
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.outcome, 'cancelled');
    assert.equal(snapshot.stage, 'idle');
    assert.equal(snapshot.childCleanup, 'not_started');
  });

  test('A-16 start evidence, then an abort at spawn_attempted, reads spawned; cancel leaves cleanup as reported', () => {
    const { recorder } = makeRecorder();
    const attempt = recorder.begin();
    attempt.childStarted();
    attempt.cancel();
    assert.equal(recorder.snapshot().stage, 'spawned');
    assert.equal(recorder.snapshot().outcome, 'cancelled');
    assert.equal(recorder.snapshot().childCleanup, 'not_started', 'nothing reported yet');

    const pending = recorder.begin();
    pending.childStarted();
    pending.cleanup('pending');
    pending.cancel();
    assert.equal(recorder.snapshot().stage, 'spawned');
    assert.equal(recorder.snapshot().childCleanup, 'pending', 'cancel never confirms cleanup');
  });

  test('A-17 late start evidence for the latest cancelled attempt moves idle to spawned; for an older one it is ignored', () => {
    const { recorder } = makeRecorder();
    succeed(recorder.begin());
    const attempt = recorder.begin();
    attempt.cancel();
    assert.equal(recorder.snapshot().stage, 'idle');
    attempt.childStarted();
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.stage, 'spawned');
    assert.equal(snapshot.outcome, 'cancelled');
    assert.equal(snapshot.previousResult, 'succeeded');

    const older = recorder.begin();
    older.cancel();
    recorder.begin().cancel();
    older.childStarted();
    assert.equal(recorder.snapshot().stage, 'idle', 'an older attempt never moves the newest');
  });

  test('A-18 an abort after a later genuinely reached stage keeps that stage', () => {
    for (const stage of ['initialize_sent', 'ratelimits_sent'] as const) {
      for (const started of [false, true]) {
        const { recorder } = makeRecorder();
        const attempt = recorder.begin();
        if (started) attempt.childStarted();
        attempt.progress(markers(stage));
        attempt.cancel();
        assert.equal(recorder.snapshot().stage, stage, `${stage}, start evidence ${started}`);
        assert.equal(recorder.snapshot().outcome, 'cancelled');
      }
    }
  });

  test('A-19 cancel keeps the previous result; confirmed comes only from the observer', () => {
    const { recorder, at } = makeRecorder();
    succeed(recorder.begin());
    at(T0 + 30 * SECOND);
    const attempt = recorder.begin();
    attempt.childStarted();
    attempt.cleanup('pending');
    const before = recorder.snapshot();
    attempt.cancel();
    const after = recorder.snapshot();
    assert.equal(after.previousResult, before.previousResult);
    assert.equal(after.previousResultAgeSeconds, before.previousResultAgeSeconds);
    assert.equal(after.childCleanup, 'pending');
    attempt.cancel();
    assert.equal(recorder.snapshot().childCleanup, 'pending');
    assert.equal(attempt.cleanup('confirmed'), true);
    assert.equal(recorder.snapshot().childCleanup, 'confirmed');
    assert.equal(recorder.snapshot().previousResult, 'succeeded');
  });

  test('A-14 diagnostics lines keep the marker labels, add four facts, and show resolver labels only', () => {
    const { recorder, at } = makeRecorder();
    succeed(recorder.begin());
    at(T0 + 75 * SECOND);
    const attempt = recorder.begin();
    attempt.cwd('home');
    attempt.cliResolver('user_shell', 'user_shell_found');
    attempt.childStarted();
    attempt.progress(
      markers('ratelimits_sent', {
        ioStage: 'stdout_line_received',
        sawStderr: true,
        stdoutChunks: 3,
      }),
    );
    attempt.cancel();
    attempt.childExit('signal');
    attempt.cleanup('pending');
    const lines = codexProbeDiagnosticsLines(recorder.snapshot());
    assert.deepEqual(lines, [
      '- codex probe last stage: ratelimits_sent',
      '- codex probe io stage: stdout_line_received',
      '- codex probe stderr seen: true',
      '- codex probe stdout chunks: 3',
      '- codex probe child exit: signal',
      '- codex probe cwd: home',
      '- codex cli resolver: user_shell',
      '- codex cli resolver stage: user_shell_found',
      '- codex probe attempt outcome: cancelled',
      '- codex probe child cleanup: pending',
      '- codex probe previous completed result: succeeded',
      '- codex probe previous completed age (s): 75',
    ]);
    const fresh = codexProbeDiagnosticsLines(makeRecorder().recorder.snapshot());
    assert.equal(fresh.at(-1), '- codex probe previous completed age (s): unknown');
    for (const line of [...lines, ...fresh]) {
      assert.match(line, LINE);
      assert.ok(!line.includes('/') && !line.includes('\\'), line);
    }
  });

  test('A-20 before any attempt both resolver facts read not_reached, in the snapshot and the lines', () => {
    const { recorder } = makeRecorder();
    assert.equal(recorder.snapshot().cliResolver, 'not_reached');
    assert.equal(recorder.snapshot().cliResolverStage, 'not_reached');
    const lines = codexProbeDiagnosticsLines(recorder.snapshot());
    assert.ok(lines.includes('- codex cli resolver: not_reached'), lines.join('\n'));
    assert.ok(lines.includes('- codex cli resolver stage: not_reached'), lines.join('\n'));
  });

  test('A-21 an attempt cancelled before any resolution reads not_reached, never a not-found result', () => {
    const { recorder } = makeRecorder();
    succeed(recorder.begin());
    const attempt = recorder.begin();
    assert.equal(recorder.snapshot().cliResolver, 'not_reached', 'while in progress');
    assert.equal(recorder.snapshot().cliResolverStage, 'not_reached', 'while in progress');
    attempt.cancel();
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.outcome, 'cancelled');
    assert.equal(snapshot.cliResolver, 'not_reached');
    assert.equal(snapshot.cliResolverStage, 'not_reached');
    const lines = codexProbeDiagnosticsLines(snapshot);
    assert.ok(lines.includes('- codex cli resolver: not_reached'), lines.join('\n'));
    assert.ok(lines.includes('- codex cli resolver stage: not_reached'), lines.join('\n'));
    for (const line of lines) assert.match(line, LINE);
  });

  test('A-22 a genuine not-found resolution is kept as a result when the attempt fails', () => {
    const { recorder } = makeRecorder();
    const attempt = recorder.begin();
    attempt.cliResolver('not_found', 'nvm_not_found');
    attempt.finish('failed', markers('cli_not_found'));
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.outcome, 'failed');
    assert.equal(snapshot.cliResolver, 'not_found');
    assert.equal(snapshot.cliResolverStage, 'nvm_not_found');
  });

  test('A-23 a resolution reached before the cancel keeps its labels; with no start evidence the stage is idle', () => {
    const { recorder } = makeRecorder();
    const attempt = recorder.begin();
    assert.equal(recorder.snapshot().cliResolver, 'not_reached', 'before the resolution');
    attempt.cliResolver('user_bin', 'user_bin_found');
    attempt.cancel();
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.outcome, 'cancelled');
    assert.equal(snapshot.stage, 'idle');
    assert.equal(snapshot.cliResolver, 'user_bin');
    assert.equal(snapshot.cliResolverStage, 'user_bin_found');
  });

  test('A-24 a superseded attempt reporting its resolution in the same turn as the newer begin changes nothing', () => {
    const { recorder } = makeRecorder();
    const older = recorder.begin();
    const newer = recorder.begin();
    const afterBegin = recorder.snapshot();
    older.cliResolver('user_shell', 'user_shell_found');
    assert.deepEqual(recorder.snapshot(), afterBegin, 'before the newer attempt resolved');
    newer.cliResolver('extension_path', 'extension_path_found');
    const resolved = recorder.snapshot();
    older.cliResolver('not_found', 'nvm_not_found');
    newer.cancel();
    older.cliResolver('nvm', 'nvm_found');
    const snapshot = recorder.snapshot();
    assert.deepEqual(snapshot, { ...resolved, outcome: 'cancelled', stage: 'idle' });
    assert.equal(snapshot.cliResolver, 'extension_path');
    assert.equal(snapshot.cliResolverStage, 'extension_path_found');
  });
});
