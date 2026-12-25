// Per-session snapshot DIRECTORY mode for the Claude
// statusLine bridge.
//
// WHY: a single last-writer-wins snapshot file cannot prove that a second,
// idle-but-open Claude Code session exists — once interleaved writes stop, the
// file only ever shows the latest writer, so any single-file detector must
// eventually clear its multi-writer state (UAT: the warning vanished while two
// sessions were still open, and session-specific model/context/cost came back).
// The fix is a real per-session signal: the SAME `tokenGauge.claude.
// statuslineSnapshotPath` setting may point at a DIRECTORY into which the
// user's statusLine script writes ONE snapshot file per session
// (`<workspace_hash>-<session_id_hash>.json`, atomic rename). Each open session
// refreshes its own file on every statusLine update, so "how many sessions are
// active" becomes a bounded mtime check — no interleave inference needed.
//
// Privacy / scope guarantees:
//  - ONLY the explicitly configured directory is listed — never a `.claude`
//    root, never recursive, never another location.
//  - Only files matching the strict hash-derived name pattern are read, capped
//    at MAX_SNAPSHOT_FILES; filenames carry HASHES (the writer derives them),
//    never raw paths or raw session ids, and no filename is ever surfaced in
//    UI/diagnostics (statuses are closed strings; the count is not identity).
//  - Every file body goes through the SAME strict `.strict()` snapshot schema,
//    hashing, and Redactor backstop as single-file mode
//    (snapshotToCockpitCandidate) — a leaky payload fails closed per file.
//  - No log/transcript/prompt parsing; these are the same statusLine snapshots,
//    just one per session.
//
// Pure: filesystem access is injected (listDir/readFile/join); the module does
// no I/O of its own and is fully unit-testable.

import type { IdHasher } from '../../security/IdHasher';
import { snapshotToCockpitCandidate } from './ClaudeStatuslineCockpitSource';
import type { SourceCandidate } from './SourcePriorityResolver';
import { ACTIVE_WRITER_TTL_MS, SNAPSHOT_FILE_PATTERN } from './scanSnapshotDirectory';
import { classifyWriterFreshness, type WriterFreshness } from './writerTimestampFreshness';

export { ACTIVE_WRITER_TTL_MS, SNAPSHOT_FILE_PATTERN };

export const MAX_SNAPSHOT_FILES = 32;

export interface SnapshotDirEntry {
  readonly name: string;
  readonly mtimeMs: number;
}

export type SnapshotDirectoryStatus =
  // The directory could not be listed (deleted / permissions) — treated like a
  // missing snapshot so the gate's after-valid retention applies.
  | 'snapshot_dir_unreadable'
  // No per-session file was rewritten within the active TTL (all sessions
  // closed/idle-beyond-TTL, or none ever wrote) — no active writer.
  | 'snapshot_dir_no_active_writer'
  // Exactly one active writer with usable rate-limit windows — the Live path.
  | 'snapshot_dir_loaded'
  // Exactly one active writer but its snapshot carries no rate-limit windows
  // (pre-first-response) — mirrors single-file missing_rate_limits.
  | 'snapshot_dir_missing_rate_limits'
  // Two or more active writers — the merged conservative multi-writer state.
  | 'snapshot_dir_multi_writer';

export interface SnapshotDirectoryReadResult {
  readonly status: SnapshotDirectoryStatus;
  readonly candidate?: SourceCandidate;
  // Zero when none parsed. Presence still counts unusable sessions.
  readonly presence: number;
  readonly freshness?: WriterFreshness;
  readonly timestampCause?: 'missing or invalid' | 'ahead of local clock';
  readonly activeWriters: number;
}

export interface ReadSnapshotDirectoryDeps {
  // Lists the configured directory's plain files (name + mtime). MUST throw (or
  // be undefined-safe at the call site) when the directory is unreadable. The
  // production lister already pattern-filters and caps, but this module
  // re-applies both — defence in depth, and the pure tests exercise it.
  readonly listDir: (path: string) => readonly SnapshotDirEntry[];
  readonly readFile: (path: string) => string;
  readonly join: (...parts: string[]) => string;
  readonly hasher: IdHasher;
  readonly now: () => Date;
}

function windowOf(
  c: SourceCandidate,
  metric: 'session' | 'weekly',
): { usedPct?: number; leftPct?: number; resetsAt?: string } | undefined {
  return metric === 'session' ? c.session : c.weekly;
}

function resetMsOf(resetsAt: string | undefined): number | undefined {
  if (typeof resetsAt !== 'string' || resetsAt.length === 0) return undefined;
  const ms = Date.parse(resetsAt);
  return Number.isNaN(ms) ? undefined : ms;
}

// Deterministic conservative account-level merge for one metric across the
// active writers: the NEWEST parseable reset window wins (a stale pre-reset
// cache can never mask a post-reset window — same time-ordering rule as the
// stability gate), and within that window usedPct is the MAX / leftPct the MIN
// seen. Writers with no parseable resetsAt only compete when NO writer has one
// (then all are treated as the same window).
function mergeMetric(
  candidates: readonly SourceCandidate[],
  metric: 'session' | 'weekly',
): { usedPct?: number; leftPct?: number; resetsAt?: string } | undefined {
  const windows = candidates
    .map((c) => windowOf(c, metric))
    .filter((w): w is NonNullable<typeof w> => w !== undefined && w.usedPct !== undefined);
  if (windows.length === 0) return undefined;

  const newestResetMs = windows.reduce<number | undefined>((acc, w) => {
    const ms = resetMsOf(w.resetsAt);
    if (ms === undefined) return acc;
    return acc === undefined || ms > acc ? ms : acc;
  }, undefined);

  const group =
    newestResetMs === undefined
      ? windows
      : windows.filter((w) => resetMsOf(w.resetsAt) === newestResetMs);

  const usedPct = group.reduce<number>((acc, w) => Math.max(acc, w.usedPct as number), 0);
  const leftPct = group.reduce<number | undefined>((acc, w) => {
    if (w.leftPct === undefined) return acc;
    return acc === undefined ? w.leftPct : Math.min(acc, w.leftPct);
  }, undefined);
  const resetsAt = group.find((w) => resetMsOf(w.resetsAt) === newestResetMs)?.resetsAt;

  return {
    usedPct,
    ...(leftPct !== undefined ? { leftPct } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

// Merge >=2 active writers into ONE conservative multi-writer candidate. The
// account-level 5h/weekly windows stay visible (conservative); the
// SESSION-SPECIFIC fields — model, context, cost, and the identity hashes —
// are intentionally OMITTED: with several live sessions they belong to no one
// session, and the card must not present one session's values as the truth.
// The merge's freshness is that of its oldest contributing sample, and unknown
// when any contributing sample's freshness is unknown: a merge is never fresher
// than what it was built from.
function mergeActiveWriters(candidates: readonly SourceCandidate[]): SourceCandidate {
  const session = mergeMetric(candidates, 'session');
  const weekly = mergeMetric(candidates, 'weekly');
  const anchors = candidates.map((c) => c.producedAtMs);
  const producedAtMs = anchors.every((a): a is number => a !== undefined)
    ? Math.min(...anchors)
    : undefined;
  return {
    sourceTier: 'statusline_snapshot',
    ...(producedAtMs !== undefined ? { producedAtMs } : {}),
    scope: { provider: 'anthropic', agent: 'claude-code' },
    confidence: 'high',
    ...(session !== undefined ? { session } : {}),
    ...(weekly !== undefined ? { weekly } : {}),
    unavailableReason: 'snapshot_writer_collision',
  };
}

export function readSnapshotDirectoryCandidate(
  dirPath: string,
  deps: ReadSnapshotDirectoryDeps,
): SnapshotDirectoryReadResult {
  const nowMs = deps.now().getTime();

  let entries: readonly SnapshotDirEntry[];
  try {
    entries = deps.listDir(dirPath);
  } catch {
    return { status: 'snapshot_dir_unreadable', activeWriters: 0, presence: 0 };
  }

  // Strict pattern + TTL + cap (newest first, so the cap can never evict a
  // fresher writer in favor of a staler one).
  const active = entries
    .filter((e) => SNAPSHOT_FILE_PATTERN.test(e.name))
    .filter((e) => nowMs - e.mtimeMs <= ACTIVE_WRITER_TTL_MS)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_SNAPSHOT_FILES);

  const bodies = active.map((entry) => {
    try {
      return deps.readFile(deps.join(dirPath, entry.name));
    } catch {
      return undefined;
    }
  });
  return evaluateActiveWriters(bodies, deps.hasher, nowMs);
}

export function evaluateActiveWriters(
  bodies: readonly (string | undefined)[],
  hasher: IdHasher,
  nowMs: number,
): SnapshotDirectoryReadResult {
  const presence = bodies.length;
  const parsed: SourceCandidate[] = [];
  let freshness: WriterFreshness = 'fresh';
  let timestampCause: SnapshotDirectoryReadResult['timestampCause'];
  for (const raw of bodies) {
    if (raw === undefined) continue;
    try {
      const writer = snapshotToCockpitCandidate(JSON.parse(raw), {
        hasher,
        now: () => new Date(nowMs),
      });
      const state = classifyWriterFreshness(writer.snapshotCapturedAtMs, nowMs);
      if (state === 'unknown') {
        freshness = state;
        timestampCause =
          writer.snapshotCapturedAtMs === undefined
            ? 'missing or invalid'
            : (timestampCause ?? 'ahead of local clock');
      } else if (state === 'stale' && freshness === 'fresh') {
        freshness = state;
      }
      parsed.push(writer);
    } catch {
      // A torn or rejected body cannot erase the evidence of a recent writer.
    }
  }

  if (parsed.length === 0) {
    return { status: 'snapshot_dir_no_active_writer', activeWriters: 0, presence };
  }
  const facts = { presence, activeWriters: presence, freshness, timestampCause };

  if (presence === 1) {
    const candidate = parsed[0] as SourceCandidate;
    const valueless = candidate.session === undefined && candidate.weekly === undefined;
    return {
      status: valueless ? 'snapshot_dir_missing_rate_limits' : 'snapshot_dir_loaded',
      candidate: valueless
        ? { ...candidate, unavailableReason: 'statusline_snapshot_missing_rate_limits' }
        : candidate,
      ...facts,
    };
  }

  return {
    status: 'snapshot_dir_multi_writer',
    candidate: mergeActiveWriters(parsed),
    ...facts,
  };
}
