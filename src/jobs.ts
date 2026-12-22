import { readdir } from "fs/promises";
import { join } from "path";
import { getJobsDir, getAgentsDir } from "./config";

export interface Job {
  /** Scheduler key. For standalone jobs this is the file stem. For agent-scoped jobs this is "agent/label". */
  name: string;
  schedule: string;
  prompt: string;
  recurring: boolean;
  notify: true | false | "error";
  /** When set, overrides the global model for this job. Useful for routing cheap tasks to haiku. */
  model?: string;
  /** When set, overrides the global session timeout for this job (in seconds). */
  timeoutSeconds?: number;
  /** If set, this job is scoped to an agent. */
  agent?: string;
  /** Human-readable label for agent-scoped jobs (file stem). */
  label?: string;
  /** When false, the job is loaded but not scheduled. Defaults to true. */
  enabled?: boolean;
  /** Max number of retry attempts on failure before giving up until next scheduled run. */
  retry?: number;
  /** Seconds to wait between retry attempts. Defaults to 300 (5 min). */
  retryDelay?: number;
  /**
   * Shell command run (bash -c, in the daemon's cwd and process) before each scheduled run.
   * Exit 0 → Claude runs, with the command's stdout appended to the prompt; exit 1 → the tick
   * is skipped silently and costs nothing; any other exit or a timeout → logged as an ERROR and
   * skipped. Lets a frequent watcher job wake Claude only when there is work.
   */
  precheck?: string;
  /** Seconds before the precheck is killed. Defaults to 300. */
  precheckTimeoutSeconds?: number;
  /**
   * When true, every run starts a brand-new Claude session instead of resuming the job's
   * thread, so a frequent job never accumulates context. Ignored for agent-scoped jobs,
   * whose session is the agent's own.
   */
  freshSession?: boolean;
  /** Human name of the automation (frontmatter `title:`), used in the operator's copy header. */
  title?: string;
}

export const DEFAULT_PRECHECK_TIMEOUT_SECONDS = 300;

export interface PrecheckResult {
  decision: "run" | "skip" | "error";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Run a job's precheck command and classify the outcome (see Job.precheck). */
export async function runPrecheck(
  command: string,
  timeoutMs: number,
  cwd: string = process.cwd()
): Promise<PrecheckResult> {
  const proc = Bun.spawn(["/bin/bash", "-c", command], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  clearTimeout(timer);
  // An uncaught Python exception also exits 1: without this a crashing precheck reads as
  // "nothing to do" on every tick and its job stops without a line anywhere.
  const crashed = exitCode === 1 && stderr.includes("Traceback (most recent call last)");
  const decision: PrecheckResult["decision"] = timedOut
    ? "error"
    : exitCode === 0
    ? "run"
    : exitCode === 1 && !crashed
    ? "skip"
    : "error";
  return { decision, exitCode: timedOut ? null : exitCode, stdout, stderr, timedOut };
}

/** The prompt a job runs with after a passing precheck: its stdout is appended as context. */
export function promptWithPrecheckOutput(prompt: string, precheckStdout: string): string {
  const out = precheckStdout.trim();
  return out ? `${prompt}\n\nPrecheck output:\n${out}` : prompt;
}

/**
 * A job whose successful run outputs exactly this sentinel (whitespace-trimmed)
 * is treated as "nothing to report": the result is NOT forwarded to Telegram/Discord.
 * Lets recurring check-style jobs (health scans, watchers) stay silent on clean runs
 * while still sending their full output when something needs attention. Failed runs
 * (non-zero exit) always forward regardless of output, so a crashing job can't
 * accidentally silence itself.
 */
export const SILENT_SENTINEL = "[silent]";

/**
 * Central gate for whether a finished job run should be forwarded to chat surfaces.
 * Mirrors the inline notify checks it replaces, plus the silent-sentinel rule.
 */
export function shouldForwardJobResult(
  notify: Job["notify"],
  exitCode: number,
  stdout: string
): boolean {
  if (notify === false) return false;
  if (notify === "error" && exitCode === 0) return false;
  if (exitCode === 0 && stdout.trim() === SILENT_SENTINEL) return false;
  return true;
}

function parseFrontmatterValue(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, "");
}

function parseJobFile(name: string, content: string): Job | null {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/);
  if (!match) {
    console.error(`Invalid job file format: ${name}`);
    return null;
  }

  const frontmatter = match[1];
  const prompt = match[2].trim();
  const lines = frontmatter.split("\n").map((l) => l.trim());

  const scheduleLine = lines.find((l) => l.startsWith("schedule:"));
  if (!scheduleLine) {
    return null;
  }

  const schedule = parseFrontmatterValue(scheduleLine.replace("schedule:", ""));

  const recurringLine = lines.find((l) => l.startsWith("recurring:"));
  const dailyLine = lines.find((l) => l.startsWith("daily:")); // legacy alias
  const recurringRaw = recurringLine
    ? parseFrontmatterValue(recurringLine.replace("recurring:", "")).toLowerCase()
    : dailyLine
    ? parseFrontmatterValue(dailyLine.replace("daily:", "")).toLowerCase()
    : "";
  const recurring = recurringRaw === "true" || recurringRaw === "yes" || recurringRaw === "1";

  const notifyLine = lines.find((l) => l.startsWith("notify:"));
  const notifyRaw = notifyLine
    ? parseFrontmatterValue(notifyLine.replace("notify:", "")).toLowerCase()
    : "";
  const notify: true | false | "error" =
    notifyRaw === "false" || notifyRaw === "no" ? false
    : notifyRaw === "error" ? "error"
    : true;

  const modelLine = lines.find((l) => l.startsWith("model:"));
  const model = modelLine ? parseFrontmatterValue(modelLine.replace("model:", "")) || undefined : undefined;

  const timeoutLine = lines.find((l) => l.startsWith("timeout:"));
  const timeoutRaw = timeoutLine ? parseFrontmatterValue(timeoutLine.replace("timeout:", "")) : "";
  const timeoutParsed = timeoutRaw ? parseInt(timeoutRaw, 10) : NaN;
  const timeoutSeconds = Number.isFinite(timeoutParsed) && timeoutParsed > 0 ? timeoutParsed : undefined;

  const agentLine = lines.find((l) => l.startsWith("agent:"));
  const agentRaw = agentLine ? parseFrontmatterValue(agentLine.replace("agent:", "")) : "";
  const agent = agentRaw || undefined;

  const labelLine = lines.find((l) => l.startsWith("label:"));
  const labelRaw = labelLine ? parseFrontmatterValue(labelLine.replace("label:", "")) : "";
  const label = labelRaw || undefined;

  const enabledLine = lines.find((l) => l.startsWith("enabled:"));
  const enabledRaw = enabledLine
    ? parseFrontmatterValue(enabledLine.replace("enabled:", "")).toLowerCase()
    : "";
  const enabled =
    enabledRaw === "false" || enabledRaw === "no" || enabledRaw === "0"
      ? false
      : undefined;

  const retryLine = lines.find((l) => l.startsWith("retry:"));
  const retry = retryLine ? parseInt(parseFrontmatterValue(retryLine.replace("retry:", "")), 10) || undefined : undefined;

  const retryDelayLine = lines.find((l) => l.startsWith("retry_delay:"));
  const retryDelay = retryDelayLine ? parseInt(parseFrontmatterValue(retryDelayLine.replace("retry_delay:", "")), 10) || undefined : undefined;

  const precheckLine = lines.find((l) => l.startsWith("precheck:"));
  const precheck = precheckLine ? parseFrontmatterValue(precheckLine.replace("precheck:", "")) || undefined : undefined;

  const precheckTimeoutLine = lines.find((l) => l.startsWith("precheck_timeout:"));
  const precheckTimeoutParsed = precheckTimeoutLine
    ? parseInt(parseFrontmatterValue(precheckTimeoutLine.replace("precheck_timeout:", "")), 10)
    : NaN;
  const precheckTimeoutSeconds =
    Number.isFinite(precheckTimeoutParsed) && precheckTimeoutParsed > 0 ? precheckTimeoutParsed : undefined;

  const titleLine = lines.find((l) => l.startsWith("title:"));
  const title = titleLine ? parseFrontmatterValue(titleLine.replace("title:", "")).trim() || undefined : undefined;
  const freshLine = lines.find((l) => l.startsWith("fresh_session:"));
  const freshRaw = freshLine ? parseFrontmatterValue(freshLine.replace("fresh_session:", "")).toLowerCase() : "";
  // Jobs start fresh by default: a job never needs the previous run's memory (that surface is the
  // heartbeat), and a thread resumed forever overflows the context window ("Prompt is too long":
  // the medic after 80 daily resumes, 14.10.2026; a weekly job after 15 resumes, 23.10.2026).
  // `fresh_session: false` opts a job into resuming its thread.
  const freshSession = freshRaw === "false" || freshRaw === "no" || freshRaw === "0" ? undefined : true;

  return {
    name, schedule, prompt, recurring, notify, model, timeoutSeconds, agent, label, enabled, retry, retryDelay,
    precheck, precheckTimeoutSeconds, freshSession, title,
  };
}

export async function loadJobs(): Promise<Job[]> {
  const jobs: Job[] = [];

  let flatFiles: string[] = [];
  try {
    flatFiles = await readdir(getJobsDir());
  } catch {
    /* missing dir is fine */
  }
  for (const file of flatFiles) {
    if (!file.endsWith(".md")) continue;
    const content = await Bun.file(join(getJobsDir(), file)).text();
    const job = parseJobFile(file.replace(/\.md$/, ""), content);
    if (!job) continue;
    if (job.enabled !== false) jobs.push(job);
  }

  // agents/ lives at project root (outside .claude/), so agent-managed jobs are writable by Claude Code.
  let agentDirs: string[] = [];
  try {
    agentDirs = await readdir(getAgentsDir());
  } catch {
    return jobs;
  }
  for (const agentName of agentDirs) {
    const agentJobsDir = join(getAgentsDir(), agentName, "jobs");
    let jobFiles: string[] = [];
    try {
      jobFiles = await readdir(agentJobsDir);
    } catch {
      continue;
    }
    for (const file of jobFiles) {
      if (!file.endsWith(".md")) continue;
      const labelFromFile = file.replace(/\.md$/, "");
      const content = await Bun.file(join(agentJobsDir, file)).text();
      const job = parseJobFile(`${agentName}/${labelFromFile}`, content);
      if (!job) continue;
      job.agent = agentName;
      job.label = labelFromFile;
      if (job.enabled !== false) jobs.push(job);
    }
  }

  return jobs;
}

export function resolveJobPath(jobName: string): string {
  const slash = jobName.indexOf("/");
  if (slash > 0 && slash < jobName.length - 1) {
    const agentName = jobName.slice(0, slash);
    const label = jobName.slice(slash + 1);
    return join(getAgentsDir(), agentName, "jobs", `${label}.md`);
  }
  return join(getJobsDir(), `${jobName}.md`);
}

/**
 * Snapshot a job file's frontmatter before execution.
 * Returns a restore function that re-applies the original frontmatter
 * if Claude overwrote or stripped it during the run.
 */
export async function snapshotJobFrontmatter(
  jobName: string
): Promise<() => Promise<boolean>> {
  const path = resolveJobPath(jobName);
  let originalContent: string;
  try {
    originalContent = await Bun.file(path).text();
  } catch {
    return async () => false;
  }

  const originalMatch = originalContent.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/);
  if (!originalMatch) return async () => false;

  const originalFrontmatter = originalMatch[1];

  return async () => {
    let currentContent: string;
    try {
      currentContent = await Bun.file(path).text();
    } catch {
      return false;
    }

    const currentMatch = currentContent.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/);

    if (!currentMatch) {
      await Bun.write(path, originalContent);
      return true;
    }

    if (currentMatch[1].trim() !== originalFrontmatter.trim()) {
      const restoredBody = currentMatch[2].trim();
      const restored = `---\n${originalFrontmatter}\n---\n${restoredBody}\n`;
      await Bun.write(path, restored);
      return true;
    }

    return false;
  };
}

/**
 * Whether a one-shot whose precheck skipped is finished. True only for a dated schedule (minute, hour, day of
 * month and month fixed; a weekday may be named too): it cannot fire again for a year, so the skip is final and
 * the daemon clears the schedule the way a run's finally does (the medic watch reads "no schedule" as done, and
 * the file survives restarts, which the in-memory skip result does not). A one-shot on a repeating schedule
 * ("every 10 minutes until X is ready, then once") keeps it: there a skip stays "skip this tick".
 */
export function clearsOnPrecheckSkip(job: Pick<Job, "schedule" | "recurring">): boolean {
  if (job.recurring) return false;
  const f = (job.schedule ?? "").trim().split(/\s+/);
  return f.length === 5 && f.slice(0, 4).every((x) => /^\d+$/.test(x));
}

/**
 * Remove a job's `schedule:` line. With `expectedSchedule`, only when the file still carries that schedule (read
 * the way the loader reads it): an edit made while a precheck ran is never wiped. Returns whether it cleared.
 */
export async function clearJobSchedule(
  jobName: string,
  expectedSchedule?: string,
  path: string = resolveJobPath(jobName)
): Promise<boolean> {
  const content = await Bun.file(path).text();
  const match = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/);
  if (!match) return false;
  if (expectedSchedule !== undefined) {
    const line = match[1].split("\n").map((l) => l.trim()).find((l) => l.startsWith("schedule:"));
    const current = line ? parseFrontmatterValue(line.replace("schedule:", "")) : "";
    if (current !== expectedSchedule) return false;
  }

  const filteredFrontmatter = match[1]
    .split("\n")
    .filter((line) => !line.trim().startsWith("schedule:"))
    .join("\n")
    .trim();

  const body = match[2].trim();
  const next = `---\n${filteredFrontmatter}\n---\n${body}\n`;
  await Bun.write(path, next);
  return true;
}
