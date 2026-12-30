/**
 * Which jobs have a run in flight (started and not yet finished), per daemon process.
 *
 * A job's runs are serial on its lane (src/queue.ts), so a schedule tick that lands while the previous
 * run is still working used to run the precheck again and queue a second run behind the first. That
 * run then started hours later with the precheck output of the earlier tick: a list sent twice, a call
 * organised twice. A tick for a job whose run is in flight is skipped instead, as launchd skips an
 * interval tick while the previous instance is alive. The next due tick after the run ends runs
 * normally, with a fresh precheck.
 */

const inFlight = new Map<string, number>();

/** Mark a run of the job as started. Returns false when one is already in flight (nothing changes). */
export function jobRunStarted(jobName: string, at: number = Date.now()): boolean {
  if (inFlight.has(jobName)) return false;
  inFlight.set(jobName, at);
  return true;
}

export function jobRunEnded(jobName: string): void {
  inFlight.delete(jobName);
}

/** When the job's run in flight started (ms since epoch), or undefined when none is. */
export function jobRunInFlightSince(jobName: string): number | undefined {
  return inFlight.get(jobName);
}

/**
 * Run `chain()` as the job's run in flight: the flag is set before the chain starts and cleared when it
 * settles, fulfilled or rejected (the rejection is passed on unchanged). When a run of the job is already
 * in flight the chain still runs and the earlier run keeps the flag.
 */
export function trackRun<T>(jobName: string, chain: () => Promise<T>): Promise<T> {
  const mine = jobRunStarted(jobName);
  const ended = () => { if (mine) jobRunEnded(jobName); };
  let p: Promise<T>;
  try {
    p = chain();
  } catch (err) {
    ended();
    return Promise.reject(err);
  }
  return p.then((v) => { ended(); return v; }, (err) => { ended(); throw err; });
}

/**
 * What a schedule tick that says "run" does. Only a recurring job is skipped while its run is in flight:
 * its next due tick covers the skipped one with a fresh precheck. A one-shot's single due tick is its only
 * chance, so it still queues behind the run in flight.
 */
export function dueTickDecision(inFlightSince: number | undefined, recurring: boolean): "run" | "skip-in-flight" {
  return inFlightSince !== undefined && recurring ? "skip-in-flight" : "run";
}

/** For tests. */
export function resetJobRuns(): void {
  inFlight.clear();
}
