// Owns the one cockpit runtime across settings changes. A change stops the old
// runtime before anything new is prepared, so withdrawing consent never waits
// on, or depends on, the replacement setting up. Each setup belongs to the
// generation it started in: its synchronous factory runs only while that
// generation is still current, in the same turn as the check, because
// constructing the refresh loop starts its first refresh (and maybe a probe).
// An obsolete setup therefore constructs nothing, reports nothing and never
// touches a newer generation's build or runtime. A failed setup is not kept:
// the next ensure() prepares again from the then-current settings. No timers:
// retries come only from callers.

export interface CockpitLoopLifecycle<R extends { dispose(): void }> {
  current(): R | undefined;
  ensure(): Promise<R | undefined>;
  settingsChanged(): void;
  dispose(): void;
}

export interface CockpitLoopLifecycleDeps<R> {
  prepare(): Promise<(() => R) | undefined>;
  onInvalidated(): void;
  onSetupFailed(error: unknown): void;
}

export function createCockpitLoopLifecycle<R extends { dispose(): void }>(
  deps: CockpitLoopLifecycleDeps<R>,
): CockpitLoopLifecycle<R> {
  let generation = 0;
  let disposed = false;
  let requested = false;
  let active: R | undefined;
  let building: Promise<void> | undefined;

  function start(): Promise<void> {
    const mine = generation;
    const isCurrent = (): boolean => mine === generation && !disposed;
    const run = (async (): Promise<void> => {
      try {
        const create = await deps.prepare();
        if (!isCurrent() || create === undefined) return;
        active = create();
      } catch (error) {
        if (isCurrent()) deps.onSetupFailed(error);
        throw error;
      }
    })();
    building = run;
    const settled = (): void => {
      if (building === run) building = undefined;
    };
    void run.then(settled, settled);
    return run;
  }

  function invalidate(): void {
    generation += 1;
    building = undefined;
    const old = active;
    active = undefined;
    old?.dispose();
  }

  return {
    current: () => active,
    async ensure(): Promise<R | undefined> {
      requested = true;
      while (!disposed && active === undefined) {
        const seen = generation;
        try {
          await (building ?? start());
        } catch (error) {
          if (seen === generation) throw error;
        }
        if (seen === generation) break;
      }
      return disposed ? undefined : active;
    },
    settingsChanged(): void {
      if (disposed) return;
      invalidate();
      deps.onInvalidated();
      if (requested) void start().catch(() => {});
    },
    dispose(): void {
      disposed = true;
      invalidate();
    },
  };
}
