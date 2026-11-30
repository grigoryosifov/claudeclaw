import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import {
  RATE_LIMIT_PATTERN,
  extractRateLimitMessage,
  limitedModelFamily,
  modelKey,
  parseRateLimitResetTime,
  formatResetTime,
  isUsableFallback,
  runModelCandidates,
  planLimitRecords,
  jobTickAction,
  announceHold,
  RateLimitGate,
  DEFAULT_PAUSE_MS,
} from "../src/rateLimit";

// The line a real limited job got back on 30.11 (exit code 1, the result text opens with it).
const FABLE_LINE =
  "You've hit your Fable limit · resets Dec 2 at 5pm (Europe/Sofia). Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.";
const NOW = Date.parse("2026-11-30T09:00:00Z");
const DEC2_1700_SOFIA = Date.parse("2026-12-02T15:00:00Z");

const failed = (stdout: string, extra: Partial<{ stderr: string; exitCode: number; limitSignal: boolean }> = {}) => ({
  stdout, stderr: "", exitCode: 1, ...extra,
});

// --- the limit line ---

test("the pattern matches model-specific wording, straight or curly apostrophe, and the old strings", () => {
  for (const line of [
    FABLE_LINE,
    "You've hit your Opus limit · resets 8pm (Europe/Sofia)",
    "You’ve hit your weekly limit · resets Nov 29 at 8pm (Europe/Sofia)",
    "You've hit your weekly Opus limit",
    "You've hit your limit · resets 3pm (UTC)",
    "You're out of extra usage · resets 3pm (UTC)",
  ]) {
    expect(RATE_LIMIT_PATTERN.test(line)).toBe(true);
    expect(extractRateLimitMessage(failed(line))).toBe(line);
  }
});

test("a failed run whose result opens with the limit line is a limit", () => {
  expect(extractRateLimitMessage(failed(FABLE_LINE))).toBe(FABLE_LINE);
  // exit 0 but the stream flagged an API error
  expect(extractRateLimitMessage({ stdout: FABLE_LINE, stderr: "", exitCode: 0, limitSignal: true })).toBe(FABLE_LINE);
});

test("a successful short reply that talks about a limit is not a limit (review finding 3)", () => {
  const reply = "Yes, you've hit your Fable limit · resets Dec 2 at 5pm (Europe/Sofia). I switched the job to Opus.";
  expect(extractRateLimitMessage({ stdout: reply, stderr: "", exitCode: 0 })).toBeNull();
  // even a reply that opens with the phrase, when the run succeeded
  expect(extractRateLimitMessage({ stdout: FABLE_LINE, stderr: "", exitCode: 0 })).toBeNull();
  expect(extractRateLimitMessage({ stdout: "You've hit your daily limit of 3 reminders.", stderr: "", exitCode: 0 })).toBeNull();
  // a failed run whose text only mentions a limit later on
  expect(extractRateLimitMessage(failed(reply))).toBeNull();
  // a long failed result is never a limit line
  expect(extractRateLimitMessage(failed(FABLE_LINE.padEnd(600, " more")))).toBeNull();
});

test("stderr counts only when the run failed with no result, and only the matching line comes back (finding 6)", () => {
  const noise = "[mcp] warn: tool X: you've hit your rate limit, backing off\n[mcp] retry ok";
  expect(extractRateLimitMessage({ stdout: "Here is the report.", stderr: noise, exitCode: 0 })).toBeNull();
  expect(extractRateLimitMessage({ stdout: "Here is the report.", stderr: noise, exitCode: 1 })).toBeNull();
  expect(extractRateLimitMessage({ stdout: "", stderr: noise, exitCode: 0 })).toBeNull();
  expect(
    extractRateLimitMessage({ stdout: "", stderr: "starting\nYou've hit your limit · resets 3pm (UTC)\nbye", exitCode: 1 })
  ).toBe("You've hit your limit · resets 3pm (UTC)");
});

test("the limit line names a model family, or none for an account-wide limit", () => {
  expect(limitedModelFamily(FABLE_LINE)).toBe("fable");
  expect(limitedModelFamily("You've hit your weekly Opus limit")).toBe("opus");
  expect(limitedModelFamily("You've hit your weekly limit · resets Dec 2 at 5pm (Europe/Sofia)")).toBeNull();
  expect(limitedModelFamily("You've hit your limit · resets 3pm (UTC)")).toBeNull();
});

test("model keys group a family's ids and aliases, opusplan included (finding 10)", () => {
  expect(modelKey("claude-fable-5-2")).toBe("fable");
  expect(modelKey("fable")).toBe("fable");
  expect(modelKey("claude-opus-5-5")).toBe("opus");
  expect(modelKey("opusplan")).toBe("opus");
  expect(modelKey("")).toBe("default");
  expect(modelKey("glm")).toBe("glm");
});

// --- the reset time ---

test("a dated reset in a named zone converts through that zone (Sofia is UTC+2 in winter)", () => {
  expect(parseRateLimitResetTime(FABLE_LINE, NOW)).toBe(DEC2_1700_SOFIA);
  expect(parseRateLimitResetTime("resets Nov 29 at 8pm (Europe/Sofia)", Date.parse("2026-11-27T10:00:00Z"))).toBe(
    Date.parse("2026-11-29T18:00:00Z")
  );
});

test("a dated reset respects summer time (Sofia is UTC+3 in July)", () => {
  expect(parseRateLimitResetTime("resets Jul 3 at 5:30pm (Europe/Sofia)", Date.parse("2026-07-01T09:00:00Z"))).toBe(
    Date.parse("2026-07-03T14:30:00Z")
  );
});

test("a reset dated early January read in late December lands next year", () => {
  expect(parseRateLimitResetTime("resets Jan 2 at 9am (UTC)", Date.parse("2026-12-30T12:00:00Z"))).toBe(
    Date.parse("2027-01-02T09:00:00Z")
  );
});

test("a time-only reset in a named zone is the next occurrence of that wall time", () => {
  const now = Date.parse("2026-11-30T19:00:00Z"); // 21:00 in Sofia
  expect(parseRateLimitResetTime("resets 8pm (Europe/Sofia)", now)).toBe(Date.parse("2026-12-01T18:00:00Z"));
  expect(parseRateLimitResetTime("resets 11pm (Europe/Sofia)", now)).toBe(Date.parse("2026-11-30T21:00:00Z"));
});

test("the old UTC hour form keeps working", () => {
  expect(parseRateLimitResetTime("You've hit your limit · resets 3pm (UTC)", NOW)).toBe(Date.parse("2026-11-30T15:00:00Z"));
  expect(parseRateLimitResetTime("resets 3:30 pm UTC", NOW)).toBe(Date.parse("2026-11-30T15:30:00Z"));
  expect(parseRateLimitResetTime("resets 8am (UTC)", NOW)).toBe(Date.parse("2026-12-01T08:00:00Z"));
});

test("a reset just passed holds five more minutes, dated or not; one long passed rolls forward (finding 5)", () => {
  const now = Date.parse("2026-11-30T17:00:30Z");
  const fiveMore = now + 5 * 60_000;
  expect(parseRateLimitResetTime("resets 5pm (UTC)", now)).toBe(fiveMore);
  expect(parseRateLimitResetTime("resets Nov 30 at 5pm (UTC)", now)).toBe(fiveMore);
  // passed more than an hour ago: tomorrow for a time...
  const later = Date.parse("2026-11-30T19:00:00Z");
  expect(parseRateLimitResetTime("resets 5pm (UTC)", later)).toBe(Date.parse("2026-12-01T17:00:00Z"));
  // ...next year for a date, which is beyond the plausible range: unreadable, default pause
  expect(parseRateLimitResetTime("resets Nov 30 at 5pm (UTC)", later)).toBeNull();
  const gate = new RateLimitGate();
  expect(gate.record("You've hit your limit · resets Nov 30 at 5pm (UTC)", { model: "", api: "" }, later)).toBe(
    later + DEFAULT_PAUSE_MS
  );
});

test("an unreadable or implausible reset returns null (the gate then pauses 60 minutes)", () => {
  expect(parseRateLimitResetTime("You've hit your limit", NOW)).toBeNull();
  expect(parseRateLimitResetTime("resets 5pm (Mars/Olympus)", NOW)).toBeNull();
  expect(parseRateLimitResetTime("resets Mar 3 at 5pm (UTC)", NOW)).toBeNull();
  const gate = new RateLimitGate();
  expect(gate.record("You've hit your limit", { model: "", api: "" }, NOW)).toBe(NOW + DEFAULT_PAUSE_MS);
});

// --- how the hold reads in a chat (finding 4) ---

test("the reset shows the time alone when it is today, with weekday and date otherwise, always with the zone", () => {
  expect(formatResetTime(DEC2_1700_SOFIA, NOW, "Europe/Sofia", 120)).toBe("Wed 2 Dec 17:00 (Europe/Sofia)");
  expect(formatResetTime(Date.parse("2026-11-30T15:00:00Z"), NOW, "Europe/Sofia", 120)).toBe("17:00 (Europe/Sofia)");
  expect(formatResetTime(DEC2_1700_SOFIA, NOW, "", 120)).toBe("Wed 2 Dec 17:00 (UTC+2)");
  expect(formatResetTime(DEC2_1700_SOFIA, NOW, "", 0)).toBe("Wed 2 Dec 15:00 (UTC)");
});

// --- the gate ---

const P = (model: string, api = "") => ({ model, api });

test("an account-wide limit holds every model on that account until its reset", () => {
  const gate = new RateLimitGate();
  gate.record("You've hit your limit · resets 3pm (UTC)", P("claude-fable-5-2"), NOW);
  expect(gate.hold(["claude-opus-5-5"], "", null, NOW)?.scope).toBe("account");
  expect(gate.hold(["claude-opus-5-5"], "", null, Date.parse("2026-11-30T15:00:01Z"))).toBeNull();
});

test("a Fable limit holds Fable and default-model runs, not runs configured for Opus", () => {
  const gate = new RateLimitGate();
  gate.record(FABLE_LINE, P(""), NOW); // a run on the account default hit "your Fable limit"
  expect(gate.hold([""], "", null, NOW)?.until).toBe(DEC2_1700_SOFIA);
  expect(gate.hold(["claude-fable-5-2"], "", null, NOW)?.scope).toBe("fable");
  expect(gate.hold(["claude-opus-5-5"], "", null, NOW)).toBeNull();
  expect(gate.hold(["opusplan"], "", null, NOW)).toBeNull();
});

test("a Fable limit does not hold a Fable run whose fallback model is free; held once both are", () => {
  const gate = new RateLimitGate();
  gate.record(FABLE_LINE, P("claude-fable-5-2"), NOW);
  expect(gate.hold(["claude-fable-5-2"], "", P("claude-opus-5-5"), NOW)).toBeNull();
  gate.record("You've hit your Opus limit · resets 8pm (Europe/Sofia)", P("claude-opus-5-5"), NOW);
  // held until the earlier of the two lifts
  expect(gate.hold(["claude-fable-5-2"], "", P("claude-opus-5-5"), NOW)?.until).toBe(Date.parse("2026-11-30T18:00:00Z"));
});

test("a fallback on another account, with no model or the same model, counts as free (finding 1)", () => {
  const gate = new RateLimitGate();
  gate.record(FABLE_LINE, P("claude-fable-5-2"), NOW);
  expect(gate.hold(["claude-fable-5-2"], "", P("", "other-account"), NOW)).toBeNull();
  expect(gate.hold(["claude-fable-5-2"], "", P("fable", "other-account"), NOW)).toBeNull();
  // the very same model id on another account
  expect(gate.hold(["claude-fable-5-2"], "", P("claude-fable-5-2", "other-account"), NOW)).toBeNull();
  // an account-wide limit on the primary account does not hold a fallback on another account either
  const g2 = new RateLimitGate();
  g2.record("You've hit your limit · resets 3pm (UTC)", P("claude-fable-5-2"), NOW);
  expect(g2.hold(["claude-fable-5-2"], "", P("", "other-account"), NOW)).toBeNull();
  // but it does hold a fallback on the same account
  expect(g2.hold(["claude-fable-5-2"], "", P("claude-opus-5-5"), NOW)?.scope).toBe("account");
  // and the other account's own limit, once recorded, holds its fallback runs
  g2.record("You've hit your limit · resets 4pm (UTC)", P("", "other-account"), NOW);
  expect(g2.hold(["claude-fable-5-2"], "", P("", "other-account"), NOW)?.until).toBe(Date.parse("2026-11-30T15:00:00Z"));
});

test("a fallback identical to the primary is not a fallback", () => {
  expect(isUsableFallback(P("fable"), P("fable"))).toBe(false);
  expect(isUsableFallback(P("fable"), P("", ""))).toBe(false);
  expect(isUsableFallback(P("fable"), P("", "other"))).toBe(true);
  expect(isUsableFallback(P("fable"), P("fable", "other"))).toBe(true);
  expect(isUsableFallback(P("fable"), P("opus"))).toBe(true);
  expect(isUsableFallback(P("fable"), null)).toBe(false);
});

test("two records at once keep the later reset (finding 8)", () => {
  const gate = new RateLimitGate();
  gate.record("You've hit your limit · resets 3pm (UTC)", P(""), NOW);
  gate.record("You've hit your limit", P(""), NOW); // unreadable: 60-minute default, earlier
  expect(gate.hold([""], "", null, NOW)?.until).toBe(Date.parse("2026-11-30T15:00:00Z"));
});

test("agentic bots: held at the gate only when every mode's model is held (finding 2)", () => {
  const settings = {
    model: "",
    agentic: { enabled: true, modes: [{ model: "claude-fable-5-2" }, { model: "claude-opus-5-5" }, { model: "claude-fable-5-2" }] },
  };
  const candidates = runModelCandidates(undefined, settings);
  expect(candidates).toEqual(["claude-fable-5-2", "claude-opus-5-5"]);
  const gate = new RateLimitGate();
  gate.record(FABLE_LINE, P("claude-fable-5-2"), NOW);
  expect(gate.hold(candidates, "", null, NOW)).toBeNull(); // the opus mode is free
  // the runner checks the routed model again before spawning
  expect(gate.hold(["claude-fable-5-2"], "", null, NOW)?.message).toBe(FABLE_LINE);
  gate.record("You've hit your Opus limit · resets 8pm (Europe/Sofia)", P("claude-opus-5-5"), NOW);
  expect(gate.hold(candidates, "", null, NOW)?.until).toBe(Date.parse("2026-11-30T18:00:00Z"));
  // an override wins, the settings model is used when routing is off
  expect(runModelCandidates("opus", settings)).toEqual(["opus"]);
  expect(runModelCandidates(undefined, { model: "fable", agentic: { enabled: false, modes: [] } })).toEqual(["fable"]);
});

test("an expired model limit clears itself", () => {
  const gate = new RateLimitGate();
  gate.record(FABLE_LINE, P("claude-fable-5-2"), NOW);
  expect(gate.hold(["claude-fable-5-2"], "", null, DEC2_1700_SOFIA + 1)).toBeNull();
});

// --- one notice per newly held model (finding 9) ---

test("a hold is announced at the first skip, not at later skips of the same hold", () => {
  const announced = new Map<string, number>();
  const fable = { scope: "fable", until: DEC2_1700_SOFIA };
  expect(announceHold(announced, fable, NOW)).toBe(true);
  expect(announceHold(announced, fable, NOW + 60_000)).toBe(false);
  expect(announceHold(announced, fable, DEC2_1700_SOFIA - 1)).toBe(false);
  // another model held at the same time gets its own notice
  expect(announceHold(announced, { scope: "opus", until: NOW + 3_600_000 }, NOW)).toBe(true);
});

test("a new hold on the same model after the old one ended is announced again", () => {
  const announced = new Map<string, number>();
  expect(announceHold(announced, { scope: "fable", until: NOW + 3_600_000 }, NOW)).toBe(true);
  const later = NOW + 2 * 3_600_000;
  expect(announceHold(announced, { scope: "fable", until: later + 3_600_000 }, later)).toBe(true);
});

test("a hold extended while announced is not re-announced, and its end moves with it", () => {
  const announced = new Map<string, number>();
  expect(announceHold(announced, { scope: "fable", until: NOW + 3_600_000 }, NOW)).toBe(true);
  expect(announceHold(announced, { scope: "fable", until: DEC2_1700_SOFIA }, NOW + 60_000)).toBe(false);
  // past the first end, still inside the extended hold: still quiet
  expect(announceHold(announced, { scope: "fable", until: DEC2_1700_SOFIA }, NOW + 2 * 3_600_000)).toBe(false);
});

test("a hold the heartbeat path already announced is not announced again by the job tick", () => {
  const announced = new Map<string, number>(); // shared by the heartbeat and the job tick
  const gate = new RateLimitGate();
  gate.record(FABLE_LINE, P(""), NOW);
  const heartbeatHold = gate.hold([""], "", null, NOW)!;
  expect(announceHold(announced, heartbeatHold, NOW)).toBe(true); // heartbeat notice
  const jobHold = gate.hold(["fable"], "", null, NOW + 60_000)!; // a Fable job skipped a minute later
  expect(jobHold.scope).toBe(heartbeatHold.scope);
  expect(announceHold(announced, jobHold, NOW + 60_000)).toBe(false);
});

// --- the runner's record decision (planLimitRecords) and the job tick (jobTickAction) ---

test("fallback answered after a Fable limit: the primary is held on Fable only and the bot keeps answering on the fallback", () => {
  const primary = P("claude-fable-5-2");
  const fallback = P("", "other-account");
  const recs = planLimitRecords({ primary, primaryLine: FABLE_LINE, fallback, fallbackRan: true, finalLine: null, fallbackExitCode: 0 });
  expect(recs).toEqual([{ message: FABLE_LINE, ran: primary, modelScoped: true }]);
  const gate = new RateLimitGate();
  for (const r of recs) gate.record(r.message, r.ran, NOW, r.modelScoped);
  expect(gate.hold(["claude-fable-5-2"], "", fallback, NOW)).toBeNull(); // fallback free: run, the runner retries on it
  expect(gate.hold(["claude-fable-5-2"], "", null, NOW)?.scope).toBe("fable");
});

test("fallback answered after an unnamed limit: recorded against the primary model, not the account", () => {
  const primary = P("claude-fable-5-2");
  const fallback = P("claude-opus-5-5");
  const line = "You've hit your weekly limit · resets Dec 2 at 5pm (Europe/Sofia)";
  const recs = planLimitRecords({ primary, primaryLine: line, fallback, fallbackRan: true, finalLine: null, fallbackExitCode: 0 });
  const gate = new RateLimitGate();
  for (const r of recs) gate.record(r.message, r.ran, NOW, r.modelScoped);
  expect(gate.hold(["claude-opus-5-5"], "", null, NOW)).toBeNull(); // the same account's Opus is not held
  expect(gate.hold(["claude-fable-5-2"], "", fallback, NOW)).toBeNull();
});

test("both primary and fallback limited: each recorded where it was met; no fallback: the line as it reads", () => {
  const primary = P("claude-fable-5-2");
  const fallback = P("claude-opus-5-5");
  const opusLine = "You've hit your Opus limit · resets 8pm (Europe/Sofia)";
  expect(planLimitRecords({ primary, primaryLine: FABLE_LINE, fallback, fallbackRan: true, finalLine: opusLine, fallbackExitCode: 1 })).toEqual([
    { message: FABLE_LINE, ran: primary, modelScoped: false },
    { message: opusLine, ran: fallback, modelScoped: false },
  ]);
  expect(planLimitRecords({ primary, primaryLine: FABLE_LINE, fallback: P(""), fallbackRan: false, finalLine: FABLE_LINE, fallbackExitCode: null })).toEqual([
    { message: FABLE_LINE, ran: primary, modelScoped: false },
  ]);
  expect(planLimitRecords({ primary, primaryLine: null, fallback: P(""), fallbackRan: false, finalLine: null, fallbackExitCode: null })).toEqual([]);
});

test("job tick: a Fable hold skips due jobs on Fable or the default model and runs due Opus jobs", () => {
  const gate = new RateLimitGate();
  gate.record(FABLE_LINE, P(""), NOW);
  const settings = { model: "", agentic: { enabled: false, modes: [] as { model: string }[] } };
  const heldFor = (jobModel?: string) => gate.hold(runModelCandidates(jobModel, settings), "", null, NOW) !== null;
  expect(jobTickAction({ held: heldFor(undefined), retryDue: false, scheduleDue: true })).toBe("skip");
  expect(jobTickAction({ held: heldFor("fable"), retryDue: true, scheduleDue: false })).toBe("skip");
  expect(jobTickAction({ held: heldFor("claude-opus-5-5"), retryDue: false, scheduleDue: true })).toBe("run");
  expect(jobTickAction({ held: heldFor("claude-opus-5-5"), retryDue: true, scheduleDue: true })).toBe("retry");
  expect(jobTickAction({ held: heldFor(undefined), retryDue: false, scheduleDue: false })).toBe("none");
  const agentic = { model: "", agentic: { enabled: true, modes: [{ model: "fable" }, { model: "opus" }] } };
  expect(gate.hold(runModelCandidates(undefined, agentic), "", null, NOW)).toBeNull();
});

test("fallback failed for another reason after an unnamed limit: the limit stays account-wide (review R2-4)", () => {
  const primary = P("claude-fable-5-2");
  const fallback = P("claude-opus-5-5");
  const line = "You've hit your weekly limit · resets Dec 2 at 5pm (Europe/Sofia)";
  const recs = planLimitRecords({ primary, primaryLine: line, fallback, fallbackRan: true, finalLine: null, fallbackExitCode: 1 });
  expect(recs).toEqual([{ message: line, ran: primary, modelScoped: false }]);
  const gate = new RateLimitGate();
  for (const r of recs) gate.record(r.message, r.ran, NOW, r.modelScoped);
  expect(gate.hold(["claude-sonnet-4-5"], "", null, NOW)?.scope).toBe("account"); // other models on that account are held too
  // the same line when the fallback did answer: narrowed to the primary model
  const ok = planLimitRecords({ primary, primaryLine: line, fallback, fallbackRan: true, finalLine: null, fallbackExitCode: 0 });
  expect(ok[0]!.modelScoped).toBe(true);
});

test("the runner checks the hold before it rotates the session (review R2-3, source order)", () => {
  // execClaude's wiring is not unit-testable without mocking its imports; this guards the order in the source.
  const src = readFileSync(new URL("../src/runner.ts", import.meta.url), "utf-8");
  const start = src.indexOf("async function execClaude(");
  const end = src.indexOf("\nexport async function run(", start);
  const body = src.slice(start, end);
  const holdAt = body.indexOf("rateLimitGate.hold(");
  const rotateAt = body.indexOf("rotateSession(");
  const spawnAt = body.indexOf("runClaudeStream(");
  expect(start).toBeGreaterThan(-1);
  expect(holdAt).toBeGreaterThan(-1);
  expect(rotateAt).toBeGreaterThan(-1);
  expect(holdAt).toBeLessThan(rotateAt);
  expect(holdAt).toBeLessThan(spawnAt);
});
