import { beforeEach, expect, test } from "bun:test";
import { dueTickDecision, jobRunEnded, jobRunInFlightSince, jobRunStarted, resetJobRuns, trackRun } from "../src/jobRuns";

beforeEach(() => resetJobRuns());

test("a job with no run is not in flight", () => {
  expect(jobRunInFlightSince("pendant-talks")).toBeUndefined();
});

test("a started run is in flight until it ends, and a second start does not replace it", () => {
  expect(jobRunStarted("pendant-talks", 1000)).toBe(true);
  expect(jobRunInFlightSince("pendant-talks")).toBe(1000);
  expect(jobRunStarted("pendant-talks", 2000)).toBe(false);
  expect(jobRunInFlightSince("pendant-talks")).toBe(1000);
  jobRunEnded("pendant-talks");
  expect(jobRunInFlightSince("pendant-talks")).toBeUndefined();
  expect(jobRunStarted("pendant-talks", 3000)).toBe(true);
});

test("jobs are tracked apart", () => {
  jobRunStarted("a", 1);
  expect(jobRunInFlightSince("b")).toBeUndefined();
  jobRunEnded("b");
  expect(jobRunInFlightSince("a")).toBe(1);
});

test("ending a run that never started is harmless", () => {
  jobRunEnded("ghost");
  expect(jobRunInFlightSince("ghost")).toBeUndefined();
});

test("a tracked run is in flight while its chain is pending and clear when it fulfils", async () => {
  let release!: (v: string) => void;
  const p = trackRun("job", () => new Promise<string>((r) => { release = r; }));
  expect(jobRunInFlightSince("job")).toBeDefined();
  release("done");
  expect(await p).toBe("done");
  expect(jobRunInFlightSince("job")).toBeUndefined();
});

test("a rejected chain clears the flag and passes the same error on", async () => {
  const boom = new Error("snapshot failed");
  await expect(trackRun("job", () => Promise.reject(boom))).rejects.toBe(boom);
  expect(jobRunInFlightSince("job")).toBeUndefined();
});

test("a chain that throws before it returns a promise clears the flag", async () => {
  await expect(trackRun("job", () => { throw new Error("sync"); })).rejects.toThrow("sync");
  expect(jobRunInFlightSince("job")).toBeUndefined();
});

test("a second run of the same job runs and leaves the first run's flag alone", async () => {
  let release!: () => void;
  const first = trackRun("job", () => new Promise<void>((r) => { release = r; }));
  await trackRun("job", () => Promise.resolve());        // e.g. a retry, or a one-shot queued behind it
  expect(jobRunInFlightSince("job")).toBeDefined();     // the first is still working
  release();
  await first;
  expect(jobRunInFlightSince("job")).toBeUndefined();
});

test("only a recurring job's due tick is skipped while its run is in flight", () => {
  expect(dueTickDecision(undefined, true)).toBe("run");
  expect(dueTickDecision(1000, true)).toBe("skip-in-flight");
  expect(dueTickDecision(1000, false)).toBe("run");      // a one-shot's only tick still queues
  expect(dueTickDecision(undefined, false)).toBe("run");
});
