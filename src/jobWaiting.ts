import { mkdir, readFile, rename, stat, unlink, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { claudeClawDir } from "./paths";

/**
 * The trace a one-shot job leaves while its precheck keeps answering "not yet" (exit 1):
 * `<CLAUDECLAW_HOME>/waiting/<job>.json` = `{since, last, skips}`. A one-shot on a repeating schedule ("0 6 * * *"
 * until X is ready, then once) otherwise leaves nothing between its ticks, so a watcher cannot tell a job that waits
 * from one that died. `since` is the first skip of this wait and is kept across skips; a job file modified after
 * `since` (re-armed or edited) starts a new wait. The daemon removes the record when the job's run starts and when
 * it clears the job's schedule. Recurring jobs never get one.
 */
export interface WaitingRecord {
  since: string;
  last: string;
  skips: number;
}

export function waitingPath(jobName: string, home: string = claudeClawDir()): string {
  return join(home, "waiting", `${jobName}.json`);
}

/** A record read back from disk, or null when it is garbled or missing a field. */
export function parseWaitingRecord(text: string): WaitingRecord | null {
  let d: unknown;
  try {
    d = JSON.parse(text);
  } catch {
    return null;
  }
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const { since, last, skips } = d as Record<string, unknown>;
  if (typeof since !== "string" || !Number.isFinite(Date.parse(since))) return null;
  if (typeof last !== "string" || !Number.isFinite(Date.parse(last))) return null;
  if (typeof skips !== "number" || !Number.isInteger(skips) || skips < 1) return null;
  return { since, last, skips };
}

/**
 * The record after one more skip at `nowMs`. The wait goes on (same `since`, one more skip) when there is a previous
 * record and the job file is not newer than its `since`; otherwise a new wait starts here.
 */
export function nextWaitingRecord(prev: WaitingRecord | null, nowMs: number, jobMtimeMs: number): WaitingRecord {
  const now = new Date(nowMs).toISOString();
  if (prev && jobMtimeMs <= Date.parse(prev.since)) {
    return { since: prev.since, last: now, skips: prev.skips + 1 };
  }
  return { since: now, last: now, skips: 1 };
}

/** Record one precheck skip of a one-shot: read the previous record, write the next one atomically (tmp + rename). */
export async function recordPrecheckWait(
  jobName: string,
  jobPath: string,
  nowMs: number = Date.now(),
  home: string = claudeClawDir()
): Promise<WaitingRecord> {
  const path = waitingPath(jobName, home);
  let prev: WaitingRecord | null = null;
  try {
    prev = parseWaitingRecord(await readFile(path, "utf8"));
  } catch {
    /* no record yet */
  }
  const { mtimeMs } = await stat(jobPath);
  const next = nextWaitingRecord(prev, nowMs, mtimeMs);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(next) + "\n");
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return next;
}

/** Remove a job's waiting record (its run started, or its schedule was cleared). Returns whether there was one. */
export async function clearPrecheckWait(jobName: string, home: string = claudeClawDir()): Promise<boolean> {
  try {
    await unlink(waitingPath(jobName, home));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}
