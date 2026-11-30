/**
 * Usage-limit detection for claude CLI runs, and the gate that pauses runs until the limit resets.
 *
 * The CLI ends a run that hit a plan limit with exit code 1 and one line as its result, e.g.
 *   "You've hit your limit · resets 3pm (UTC)"
 *   "You've hit your Fable limit · resets Dec 2 at 5pm (Europe/Sofia). Switch to another model, …"
 *   "You're out of extra usage · …"
 * A limit that names a model (Fable, Opus, Sonnet, Haiku) binds only that model on that account:
 * runs on another model, and a fallback on another model or another account, still work. A limit
 * that names no model binds the account it was hit on. Accounts are told apart by the `api`
 * string of the config that ran ("" = the CLI's own login); it is a map key only, never logged.
 *
 * Pure module (no settings, no I/O) so it can be unit-tested without the runner's imports.
 */

/** A limit line anywhere in a text (used for single stderr lines). */
export const RATE_LIMIT_PATTERN = /you['’]ve hit your (?:[\w.-]+\s+){0,3}limit|out of extra usage/i;

/** A result text that IS a limit line: the line opens the result. */
const LIMIT_LINE_START = /^\s*(?:you['’]ve hit your (?:[\w.-]+\s+){0,3}limit|(?:you['’]re\s+)?out of extra usage)/i;

/** Model families. No trailing \b, so aliases like "opusplan" count as their family. */
const MODEL_FAMILY = /\b(opus|fable|sonnet|haiku)/i;
const LIMIT_MODEL = /hit your (?:[\w.-]+\s+){0,2}?(opus|fable|sonnet|haiku)\s+limit/i;

/** A result longer than this is never read as a limit line (the real line is about 200 chars). */
const MAX_LIMIT_LINE = 400;

/** Default pause when the reset time cannot be read. */
export const DEFAULT_PAUSE_MS = 60 * 60_000;

/** A reset shown as passed less than this long ago means the limit just lifted or the display was rounded. */
const JUST_RESET_WINDOW_MS = 60 * 60_000;
/** ...and such a reset is held this much longer. */
const JUST_RESET_HOLD_MS = 5 * 60_000;

/** A parsed reset further away than this is treated as unreadable (weekly limits reset within 7 days). */
const MAX_PLAUSIBLE_RESET_MS = 8 * 24 * 60 * 60_000;

export interface RunOutcome {
  /** The final result text of the run. */
  stdout: string;
  stderr: string;
  exitCode: number;
  /** The stream said the run ended on an API error (result is_error, assistant error "rate_limit", or a rejected rate_limit_event). */
  limitSignal?: boolean;
}

/**
 * The limit line of a run, or null.
 * - The result text counts only when the run failed (non-zero exit, or the stream's error flag) and
 *   the text OPENS with the limit line, so a reply that talks about a limit is never taken for one.
 * - stderr is read only when the run failed and produced no result, and only the matching line is returned.
 */
export function extractRateLimitMessage(run: RunOutcome): string | null {
  const failed = run.exitCode !== 0 || run.limitSignal === true;
  if (!failed) return null;
  const out = run.stdout.trim();
  if (out) {
    return out.length <= MAX_LIMIT_LINE && LIMIT_LINE_START.test(out) ? out : null;
  }
  if (run.exitCode === 0) return null;
  for (const line of run.stderr.split("\n")) {
    const trimmed = line.trim();
    if (trimmed && RATE_LIMIT_PATTERN.test(trimmed)) return trimmed;
  }
  return null;
}

/** The model family a limit line names ("fable"), or null for an account-wide limit. */
export function limitedModelFamily(message: string): string | null {
  const m = message.match(LIMIT_MODEL);
  return m ? m[1]!.toLowerCase() : null;
}

/** Gate key for a configured model string: its family when recognisable, else the string itself ("" → "default"). */
export function modelKey(model: string): string {
  const fam = model.match(MODEL_FAMILY);
  if (fam) return fam[1]!.toLowerCase();
  const m = model.trim().toLowerCase();
  return m || "default";
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// "resets 3pm (UTC)", "resets 3:30 pm UTC", "resets Dec 2 at 5pm (Europe/Sofia)", "resets Nov 29, 8pm (Europe/Sofia)"
const RESET_PATTERN = new RegExp(
  "resets?\\s+(?:at\\s+)?" +
    "(?:(" + MONTHS.join("|") + ")[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(?:at\\s+)?)?" +
    "(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)?\\s*" +
    "\\(?\\s*(UTC|GMT|[A-Za-z]+(?:\\/[A-Za-z0-9_+\\-]+)+)\\s*\\)?",
  "i"
);

function isValidZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Offset (ms) of `zone` from UTC at instant `epochMs`. */
function zoneOffsetMs(epochMs: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(epochMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/** Epoch ms of a wall-clock time in `zone` (DST-correct; month is 0-based). */
function wallTimeToEpoch(year: number, month: number, day: number, hours: number, minutes: number, zone: string): number {
  const guess = Date.UTC(year, month, day, hours, minutes);
  let ts = guess - zoneOffsetMs(guess, zone);
  ts = guess - zoneOffsetMs(ts, zone); // second pass settles a guess that crossed a DST change
  return ts;
}

/** Calendar date (year, 0-based month, day) of instant `epochMs` in `zone`. */
function dateInZone(epochMs: number, zone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(epochMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get("year"), month: get("month") - 1, day: get("day") };
}

/**
 * Epoch ms at which the limit in `text` resets, or null when it cannot be read (the caller then
 * pauses for DEFAULT_PAUSE_MS). The zone is the one the line names (UTC or an IANA zone).
 *
 * One rule for a reset that reads as already passed, dated or not: passed less than an hour ago
 * means the limit just lifted or the shown time was rounded, so hold five more minutes; passed
 * longer ago means the next occurrence (tomorrow for a time, next year for a date, and a date a
 * year away is beyond the plausible range, so it reads as unknown and gets the default pause).
 */
export function parseRateLimitResetTime(text: string, now: number = Date.now()): number | null {
  const match = text.match(RESET_PATTERN);
  if (!match) return null;
  const [, monthName, dayStr, hourStr, minStr, ampmRaw, zoneRaw] = match;
  const zone = /^(utc|gmt)$/i.test(zoneRaw!) ? "UTC" : zoneRaw!;
  if (!isValidZone(zone)) return null;

  let hours = Number(hourStr);
  const minutes = minStr ? Number(minStr) : 0;
  const ampm = ampmRaw?.toLowerCase();
  if (ampm === "pm" && hours < 12) hours += 12;
  if (ampm === "am" && hours === 12) hours = 0;
  if (hours > 23 || minutes > 59) return null;

  let reset: number;
  let next: () => number;
  if (monthName) {
    const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
    const day = Number(dayStr);
    if (month < 0 || day < 1 || day > 31) return null;
    const { year } = dateInZone(now, zone);
    reset = wallTimeToEpoch(year, month, day, hours, minutes, zone);
    next = () => wallTimeToEpoch(year + 1, month, day, hours, minutes, zone);
  } else {
    const { year, month, day } = dateInZone(now, zone);
    reset = wallTimeToEpoch(year, month, day, hours, minutes, zone);
    next = () => wallTimeToEpoch(year, month, day + 1, hours, minutes, zone);
  }
  if (reset <= now) {
    reset = now - reset < JUST_RESET_WINDOW_MS ? now + JUST_RESET_HOLD_MS : next();
  }
  if (reset - now > MAX_PLAUSIBLE_RESET_MS) return null;
  return reset;
}

/**
 * How a reset reads in a chat: the time alone when it is today in the bot's zone, otherwise with
 * the weekday and date, always with the zone ("17:00 (Europe/Sofia)", "Wed 2 Dec 17:00 (Europe/Sofia)").
 * `zone` is an IANA name; when it is empty or not one, `offsetMinutes` is used and labelled "UTC+N".
 */
export function formatResetTime(resetAt: number, now: number, zone: string, offsetMinutes: number): string {
  const iana = zone && isValidZone(zone) && !/^utc[+-]/i.test(zone) ? zone : "";
  let label: string;
  let shift = (ms: number) => new Date(ms);
  let fmtZone = "UTC";
  if (iana) {
    fmtZone = iana;
    label = iana;
  } else {
    shift = (ms: number) => new Date(ms + offsetMinutes * 60_000);
    const sign = offsetMinutes < 0 ? "-" : "+";
    const abs = Math.abs(offsetMinutes);
    label = offsetMinutes === 0 ? "UTC" : `UTC${sign}${Math.floor(abs / 60)}${abs % 60 ? ":" + String(abs % 60).padStart(2, "0") : ""}`;
  }
  const day = (ms: number) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: fmtZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(shift(ms));
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: fmtZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(shift(resetAt));
  if (day(resetAt) === day(now)) return `${time} (${label})`;
  const date = new Intl.DateTimeFormat("en-GB", { timeZone: fmtZone, weekday: "short", day: "numeric", month: "short" })
    .format(shift(resetAt))
    .replace(",", "");
  return `${date} ${time} (${label})`;
}

export interface ModelConfigLike {
  model: string;
  api: string;
}

/** The runner's own test for "the fallback is a different config and will be tried". */
export function isUsableFallback(primary: ModelConfigLike, fallback: ModelConfigLike | null | undefined): boolean {
  if (!fallback) return false;
  if (!fallback.model.trim() && !fallback.api.trim()) return false;
  const same = primary.model.trim().toLowerCase() === fallback.model.trim().toLowerCase() && primary.api.trim() === fallback.api.trim();
  return !same;
}

/** The models a run may start on: the override, else every agentic mode's model, else the settings model. */
export function runModelCandidates(
  override: string | undefined,
  settings: { model: string; agentic: { enabled: boolean; modes: { model: string }[] } }
): string[] {
  if (override?.trim()) return [override.trim()];
  if (settings.agentic.enabled) {
    const models = [...new Set(settings.agentic.modes.map((m) => m.model))];
    return models.length > 0 ? models : [""];
  }
  return [settings.model];
}

export interface LimitRecord {
  message: string;
  ran: ModelConfigLike;
  /** Record against the run's model even when the line names no model (the fallback answered on the same account, so the limit was not account-wide). */
  modelScoped: boolean;
}

/**
 * Which limit lines a finished run leaves to record. `primaryLine` is the primary run's limit line,
 * `fallbackRan` whether the fallback was tried, `finalLine` the limit line of the run whose output
 * is returned (the fallback's when it ran, else the primary's), `fallbackExitCode` that run's exit code.
 * The primary's unnamed limit is narrowed to its model only when the fallback actually answered
 * (exit 0); a fallback that failed for another reason proves nothing, so the line stays account-wide.
 */
export function planLimitRecords(input: {
  primary: ModelConfigLike;
  primaryLine: string | null;
  fallback: ModelConfigLike;
  fallbackRan: boolean;
  finalLine: string | null;
  fallbackExitCode: number | null;
}): LimitRecord[] {
  const { primary, primaryLine, fallback, fallbackRan, finalLine, fallbackExitCode } = input;
  if (!fallbackRan) return finalLine ? [{ message: finalLine, ran: primary, modelScoped: false }] : [];
  const out: LimitRecord[] = [];
  if (primaryLine) out.push({ message: primaryLine, ran: primary, modelScoped: !finalLine && fallbackExitCode === 0 });
  if (finalLine) out.push({ message: finalLine, ran: fallback, modelScoped: false });
  return out;
}

interface Hold {
  until: number;
  message: string;
  /** What the hold is reported as: the family the line names, else the run's model key. */
  scope?: string;
}

interface AccountHolds {
  account: Hold | null;
  models: Map<string, Hold>;
}

export interface HoldVerdict {
  /** When the hold lifts (epoch ms). */
  until: number;
  /** "account" for an account-wide limit, else the held model key ("fable"). */
  scope: string;
  /** The CLI's own limit line behind the hold. */
  message: string;
}

/**
 * The pause state: per account (the `api` string), one account-wide hold and one hold per model key.
 */
export class RateLimitGate {
  private readonly accounts = new Map<string, AccountHolds>();

  private holds(api: string): AccountHolds {
    const key = api.trim();
    let h = this.accounts.get(key);
    if (!h) {
      h = { account: null, models: new Map() };
      this.accounts.set(key, h);
    }
    return h;
  }

  /** Record a limit line from a run on `ran`. Returns the reset time recorded. */
  record(message: string, ran: ModelConfigLike, now: number = Date.now(), modelScoped = false): number {
    const until = parseRateLimitResetTime(message, now) ?? now + DEFAULT_PAUSE_MS;
    const holds = this.holds(ran.api);
    const family = limitedModelFamily(message);
    if (family || modelScoped) {
      // Key both the family the line names and the configured model string, so a run on the account
      // default ("") that hit "your Fable limit" holds default-model runs and explicit Fable runs alike.
      const keys = new Set([modelKey(ran.model)]);
      if (family) keys.add(family);
      for (const key of keys) {
        const prev = holds.models.get(key);
        if (!prev || prev.until < until) holds.models.set(key, { until, message, scope: family ?? modelKey(ran.model) });
      }
    } else if (!holds.account || holds.account.until < until) {
      holds.account = { until, message };
    }
    return until;
  }

  /** The hold on a run of `model` on account `api`, or null. */
  private heldOn(model: string, api: string, now: number): HoldVerdict | null {
    const holds = this.accounts.get(api.trim());
    if (!holds) return null;
    if (holds.account && holds.account.until <= now) holds.account = null;
    const key = modelKey(model);
    const m = holds.models.get(key);
    if (m && m.until <= now) holds.models.delete(key);
    const modelHold = holds.models.get(key);
    const best = [
      holds.account ? { until: holds.account.until, message: holds.account.message, scope: "account" } : null,
      modelHold ? { until: modelHold.until, message: modelHold.message, scope: modelHold.scope ?? key } : null,
    ]
      .filter((x): x is HoldVerdict => x !== null)
      .sort((a, b) => b.until - a.until)[0];
    return best ?? null;
  }

  /**
   * Whether a run should be held, and until when. `models` are the models the run may start on
   * (several under agentic routing: the run is held only when every one of them is). `primaryApi`
   * is the settings `api`; `fallback` the configured fallback. A run is not held while its
   * fallback is usable and itself not held, since the runner retries on it.
   */
  hold(models: string[], primaryApi: string, fallback: ModelConfigLike | null, now: number = Date.now()): HoldVerdict | null {
    let earliest: HoldVerdict | null = null;
    for (const model of models.length > 0 ? models : [""]) {
      const p = this.heldOn(model, primaryApi, now);
      if (!p) return null;
      let verdict = p;
      if (fallback && isUsableFallback({ model, api: primaryApi }, fallback)) {
        const f = this.heldOn(fallback.model, fallback.api, now);
        if (!f) return null;
        verdict = f.until < p.until ? f : p;
      }
      if (!earliest || verdict.until < earliest.until) earliest = verdict;
    }
    return earliest;
  }
}

/**
 * Whether a hold should be announced now, recording it as announced when so. One notice per held
 * scope ("account" or a model key) for the length of that hold: a later announce of the same scope
 * while the announced hold lasts says no (and stretches the record when the hold was extended); once
 * the announced hold has ended, a new hold on the same scope is announced again. The heartbeat and
 * the job tick share one `announced` map, so neither repeats what the other already sent.
 */
export function announceHold(announced: Map<string, number>, hold: { scope: string; until: number }, now: number): boolean {
  const prev = announced.get(hold.scope);
  if (prev !== undefined && prev > now) {
    if (hold.until > prev) announced.set(hold.scope, hold.until);
    return false;
  }
  announced.set(hold.scope, hold.until);
  return true;
}

/** What the job tick does with one job this minute. */
export function jobTickAction(input: { held: boolean; retryDue: boolean; scheduleDue: boolean }): "skip" | "retry" | "run" | "none" {
  if (input.held) return input.retryDue || input.scheduleDue ? "skip" : "none";
  if (input.retryDue) return "retry";
  if (input.scheduleDue) return "run";
  return "none";
}
