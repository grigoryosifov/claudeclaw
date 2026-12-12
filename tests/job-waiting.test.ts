import { test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  clearPrecheckWait,
  nextWaitingRecord,
  parseWaitingRecord,
  recordPrecheckWait,
  waitingPath,
} from "../src/jobWaiting";

const T = Date.parse("2026-12-10T06:00:04.000Z");
const H = 3600_000;

function world() {
  const home = mkdtempSync(join(tmpdir(), "job-waiting-"));
  const jobPath = join(home, "job.md");
  writeFileSync(jobPath, "---\nschedule: \"0 6 * * *\"\nprecheck: 'exit 1'\n---\nDo the thing.\n");
  const armedAt = (T - 10 * H) / 1000;
  utimesSync(jobPath, armedAt, armedAt);
  return { home, jobPath };
}

test("the first skip starts a wait; later skips keep its since and count", () => {
  const first = nextWaitingRecord(null, T, T - 10 * H);
  expect(first).toEqual({ since: "2026-12-10T06:00:04.000Z", last: "2026-12-10T06:00:04.000Z", skips: 1 });
  const second = nextWaitingRecord(first, T + 24 * H, T - 10 * H);
  expect(second).toEqual({ since: first.since, last: "2026-12-11T06:00:04.000Z", skips: 2 });
});

test("a job file modified after since (re-armed or edited) starts a new wait", () => {
  const prev = { since: "2026-12-10T06:00:04.000Z", last: "2026-12-11T06:00:04.000Z", skips: 2 };
  const next = nextWaitingRecord(prev, T + 48 * H, T + 30 * H);
  expect(next).toEqual({ since: "2026-12-12T06:00:04.000Z", last: "2026-12-12T06:00:04.000Z", skips: 1 });
  // a file last written at exactly `since` is not newer: the wait goes on
  expect(nextWaitingRecord(prev, T + 48 * H, T).skips).toBe(3);
});

test("a garbled or incomplete record reads as none", () => {
  expect(parseWaitingRecord('{"since":"2026-12-10T06:00:04.000Z","last":"2026-12-10T06:00:04.000Z","skips":1}'))
    .toEqual({ since: "2026-12-10T06:00:04.000Z", last: "2026-12-10T06:00:04.000Z", skips: 1 });
  for (const bad of ["", "not json", "[]", "null", "{}", '{"since":"x","last":"2026-12-10T06:00:04.000Z","skips":1}',
    '{"since":"2026-12-10T06:00:04.000Z","last":"2026-12-10T06:00:04.000Z","skips":0}',
    '{"since":"2026-12-10T06:00:04.000Z","last":"2026-12-10T06:00:04.000Z","skips":"3"}',
    '{"since":"2026-12-10T06:00:04.000Z","skips":1}']) {
    expect(parseWaitingRecord(bad)).toBeNull();
  }
});

test("recording writes <home>/waiting/<job>.json, keeps since across skips, leaves no tmp file", async () => {
  const { home, jobPath } = world();
  await recordPrecheckWait("wait-for-x", jobPath, T, home);
  const rec = await recordPrecheckWait("wait-for-x", jobPath, T + 24 * H, home);
  const path = join(home, "waiting", "wait-for-x.json");
  expect(waitingPath("wait-for-x", home)).toBe(path);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(rec);
  expect(rec).toEqual({ since: "2026-12-10T06:00:04.000Z", last: "2026-12-11T06:00:04.000Z", skips: 2 });
  expect(readdirSync(join(home, "waiting"))).toEqual(["wait-for-x.json"]);
});

test("a garbled record on disk is replaced by a fresh wait", async () => {
  const { home, jobPath } = world();
  await recordPrecheckWait("wait-for-x", jobPath, T, home);
  writeFileSync(waitingPath("wait-for-x", home), "{garbage");
  const rec = await recordPrecheckWait("wait-for-x", jobPath, T + H, home);
  expect(rec).toEqual({ since: "2026-12-10T07:00:04.000Z", last: "2026-12-10T07:00:04.000Z", skips: 1 });
});

test("an edit to the job file between skips restarts the wait on disk", async () => {
  const { home, jobPath } = world();
  await recordPrecheckWait("wait-for-x", jobPath, T, home);
  const editedAt = (T + 2 * H) / 1000;
  utimesSync(jobPath, editedAt, editedAt);
  const rec = await recordPrecheckWait("wait-for-x", jobPath, T + 24 * H, home);
  expect(rec.skips).toBe(1);
  expect(rec.since).toBe("2026-12-11T06:00:04.000Z");
});

test("an agent-scoped job name (agent/label) gets its own subfolder", async () => {
  const { home, jobPath } = world();
  await recordPrecheckWait("helper/wait-for-x", jobPath, T, home);
  expect(existsSync(join(home, "waiting", "helper", "wait-for-x.json"))).toBe(true);
  expect(await clearPrecheckWait("helper/wait-for-x", home)).toBe(true);
});

test("clearing removes the record and is quiet when there is none", async () => {
  const { home, jobPath } = world();
  expect(await clearPrecheckWait("wait-for-x", home)).toBe(false);
  await recordPrecheckWait("wait-for-x", jobPath, T, home);
  expect(await clearPrecheckWait("wait-for-x", home)).toBe(true);
  expect(existsSync(waitingPath("wait-for-x", home))).toBe(false);
});

test("a failed write rejects (the daemon logs it) and leaves no tmp file behind", async () => {
  const { home, jobPath } = world();
  // the rename fails: a non-empty folder sits where the record goes
  mkdirSync(join(home, "waiting", "wait-for-x.json", "inner"), { recursive: true });
  await expect(recordPrecheckWait("wait-for-x", jobPath, T, home)).rejects.toThrow();
  expect(readdirSync(join(home, "waiting"))).toEqual(["wait-for-x.json"]);
  // the folder cannot be made
  const h1 = join(home, "h1");
  mkdirSync(h1);
  writeFileSync(join(h1, "waiting"), "a file where the folder should be");
  await expect(recordPrecheckWait("wait-for-x", jobPath, T, h1)).rejects.toThrow();
  // the job file is gone
  const missing = join(home, "no-such-job.md");
  await expect(recordPrecheckWait("other", missing, T, join(home, "h2"))).rejects.toThrow();
  expect(existsSync(join(home, "h2", "waiting"))).toBe(false);
});

test("the daemon records a wait only on a clean skip of a one-shot that keeps its schedule, and ends it at run start and at every schedule clear", () => {
  const src = readFileSync(join(import.meta.dir, "../src/commands/start.ts"), "utf8");
  const at = src.indexOf("function runJob(");
  const runJob = src.slice(at, src.indexOf("function startJobRun(", at));
  // the error path (exit 2+, timeout) and recurring jobs record nothing
  expect(runJob).toContain('} else if (pc.decision === "skip" && !job.recurring) {');
  const rec = runJob.indexOf("recordPrecheckWait(job.name, resolveJobPath(job.name))");
  expect(rec).toBeGreaterThan(runJob.indexOf('} else if (pc.decision === "skip" && !job.recurring) {'));
  expect(runJob.slice(rec, runJob.indexOf("updateState();", rec))).toContain(".catch(");
  // the dated one-shot's skip clears its schedule, and its record with it
  const dated = runJob.slice(runJob.indexOf('if (pc.decision === "skip" && clearsOnPrecheckSkip(job)) {'), rec);
  expect(dated).toContain("if (cleared) dropPrecheckWait(job.name);");
  const startRun = src.slice(src.indexOf("function startJobRun("), src.indexOf("setInterval(() => {", src.indexOf("function startJobRun(")));
  expect(startRun.indexOf("dropPrecheckWait(job.name);")).toBeLessThan(startRun.indexOf("snapshotJobFrontmatter(job.name)"));
  const fin = startRun.slice(startRun.indexOf("await clearJobSchedule(job.name);"));
  expect(fin.slice(0, fin.indexOf("} catch"))).toContain("dropPrecheckWait(job.name);");
  // the helper never throws into the tick
  const helper = src.slice(src.indexOf("function dropPrecheckWait("), src.indexOf("function runJob("));
  expect(helper).toContain("clearPrecheckWait(jobName).catch(");
});
