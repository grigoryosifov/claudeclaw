import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { clearsOnPrecheckSkip, clearJobSchedule } from "../src/jobs";

const oneShot = (schedule: string) => ({ schedule, recurring: false });

test("a dated one-shot whose precheck skipped is finished, weekday named or not", () => {
  expect(clearsOnPrecheckSkip(oneShot("45 21 1 12 *"))).toBe(true);
  expect(clearsOnPrecheckSkip(oneShot("  0 9 29 2 *  "))).toBe(true);
  expect(clearsOnPrecheckSkip(oneShot("45 21 1 12 2"))).toBe(true);
});

test("a recurring job never loses its schedule on a skip", () => {
  expect(clearsOnPrecheckSkip({ schedule: "45 21 1 12 *", recurring: true })).toBe(false);
  expect(clearsOnPrecheckSkip({ schedule: "*/10 * * * *", recurring: true })).toBe(false);
});

test("a one-shot on a repeating schedule keeps polling: a skip is only this tick", () => {
  for (const s of ["*/10 * * * *", "0 * * * *", "0 9 * * *", "0 9 * * 1", "0 9 1 * *", "30 8 1-7 12 *", "0 9 1,15 12 *"]) {
    expect(clearsOnPrecheckSkip(oneShot(s))).toBe(false);
  }
});

test("a malformed schedule is not treated as dated", () => {
  expect(clearsOnPrecheckSkip(oneShot("45 21 1 12"))).toBe(false);
  expect(clearsOnPrecheckSkip(oneShot(""))).toBe(false);
  expect(clearsOnPrecheckSkip({ schedule: undefined as unknown as string, recurring: false })).toBe(false);
});

function jobFile(schedule: string): string {
  const dir = mkdtempSync(join(tmpdir(), "precheck-skip-"));
  const path = join(dir, "job.md");
  writeFileSync(path, `---\nschedule: ${schedule}\nrecurring: false\nprecheck: 'exit 1'\n---\nDo the thing.\n`);
  return path;
}

test("the clear removes the schedule when the file still holds the one the tick ran on (quotes as the loader reads them)", async () => {
  const path = jobFile('"45 21 1 12 *"');
  expect(await clearJobSchedule("job", "45 21 1 12 *", path)).toBe(true);
  const after = readFileSync(path, "utf8");
  expect(after).not.toContain("schedule:");
  expect(after).toContain("recurring: false");
  expect(after).toContain("Do the thing.");
});

test("an edit made while the precheck ran is never wiped", async () => {
  const path = jobFile('"*/10 * * * *"');
  expect(await clearJobSchedule("job", "45 21 1 12 *", path)).toBe(false);
  expect(readFileSync(path, "utf8")).toContain('schedule: "*/10 * * * *"');
});

test("without an expected schedule the clear behaves as before (a run's finally)", async () => {
  const path = jobFile('"0 9 * * *"');
  expect(await clearJobSchedule("job", undefined, path)).toBe(true);
  expect(readFileSync(path, "utf8")).not.toContain("schedule:");
});

test("the daemon's skip path clears only dated one-shots, guarded by the tick's schedule", () => {
  const src = readFileSync(join(import.meta.dir, "../src/commands/start.ts"), "utf8");
  const at = src.indexOf('if (pc.decision === "skip" && clearsOnPrecheckSkip(job)) {');
  expect(at).toBeGreaterThan(0);
  const block = src.slice(at, src.indexOf("updateState();", at));
  expect(block).toContain("jobRetryState.delete(job.name)");
  expect(block).toContain("clearJobSchedule(job.name, job.schedule)");
});
