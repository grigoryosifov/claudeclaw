import { test, expect } from "bun:test";
import { holdNoticeRecipients, holdNoticeTargets, holdNoticeToDiscord } from "../src/copyHeader";

const OP = 111;
const OWNER = 222;
const cfg = { operatorUserIds: [OP], clientName: "Patrick" };

test("skipped-jobs notice: operator ids configured, the owner is excluded", () => {
  expect(holdNoticeRecipients("skipped-jobs", [OWNER, OP], cfg)).toEqual([OP]);
});

test("skipped-jobs notice: no copyHeader (operator-only bot), every allowed user as before", () => {
  expect(holdNoticeRecipients("skipped-jobs", [OP], undefined)).toEqual([OP]);
  expect(holdNoticeRecipients("skipped-jobs", [OP, 333], undefined)).toEqual([OP, 333]);
});

test("skipped-jobs notice: an empty operator list counts as not configured", () => {
  expect(holdNoticeRecipients("skipped-jobs", [OP], { operatorUserIds: [], clientName: "Patrick" })).toEqual([OP]);
});

test("skipped-jobs notice: an operator id that is not an allowed user is ignored", () => {
  expect(holdNoticeRecipients("skipped-jobs", [OWNER, OP], { operatorUserIds: [OP, 999], clientName: "Patrick" })).toEqual([OP]);
});

test("skipped-jobs notice: when no configured operator is allowed, nobody gets it (never the owner)", () => {
  expect(holdNoticeRecipients("skipped-jobs", [OWNER], { operatorUserIds: [999], clientName: "Patrick" })).toEqual([]);
});

test("skipped-jobs notice: string ids from settings still match", () => {
  expect(holdNoticeRecipients("skipped-jobs", [OWNER, OP], { operatorUserIds: ["111" as unknown as number], clientName: "P" })).toEqual([OP]);
});

test("paused notice (heartbeat, no job names) reaches every allowed user, owner included", () => {
  expect(holdNoticeRecipients("paused", [OWNER, OP], cfg)).toEqual([OWNER, OP]);
});

test("chat-turn limit reply goes to the chat that asked, owner or operator", () => {
  expect(holdNoticeRecipients("chat-reply", [OWNER, OP], cfg, OWNER)).toEqual([OWNER]);
  expect(holdNoticeRecipients("chat-reply", [OWNER, OP], cfg, OP)).toEqual([OP]);
  expect(holdNoticeRecipients("chat-reply", [OWNER, OP], cfg, -100123)).toEqual([-100123]);
});

test("the returned list is a copy, never the settings array itself", () => {
  const allowed = [OWNER, OP];
  expect(holdNoticeRecipients("paused", allowed, cfg)).not.toBe(allowed);
  expect(holdNoticeRecipients("skipped-jobs", allowed, undefined)).not.toBe(allowed);
});

// --- announce order: the heartbeat ("paused") and the job tick ("skipped-jobs") share one map ---

const HOLD = { scope: "fable", until: 10_000 };
type Kind = "paused" | "skipped-jobs";

/** Fire notices in order against one shared map, as start.ts does; returns what each user received. */
function deliver(order: Kind[], allowed: number[], c: typeof cfg | undefined, hold = HOLD, announced = new Map<string, number>(), now = 1_000) {
  const inbox = new Map<number, Kind[]>();
  for (const kind of order) {
    const to = holdNoticeTargets(kind, hold, announced, allowed, c, now);
    for (const id of to ?? []) inbox.set(id, [...(inbox.get(id) ?? []), kind]);
  }
  return inbox;
}

test("client bot, heartbeat first: owner gets one plain notice, operator gets it plus one skipped-jobs notice", () => {
  const inbox = deliver(["paused", "skipped-jobs", "paused", "skipped-jobs"], [OWNER, OP], cfg);
  expect(inbox.get(OWNER)).toEqual(["paused"]);
  expect(inbox.get(OP)).toEqual(["paused", "skipped-jobs"]);
});

test("client bot, job tick first: operator gets one skipped-jobs notice, owner still gets one plain notice", () => {
  const inbox = deliver(["skipped-jobs", "paused", "skipped-jobs", "paused"], [OWNER, OP], cfg);
  expect(inbox.get(OWNER)).toEqual(["paused"]);
  expect(inbox.get(OP)).toEqual(["skipped-jobs", "paused"]);
});

test("client bot: the owner never receives a skipped-jobs notice in any order", () => {
  for (const order of [["skipped-jobs"], ["skipped-jobs", "paused"], ["paused", "skipped-jobs"]] as Kind[][]) {
    expect(deliver(order, [OWNER, OP], cfg).get(OWNER) ?? []).not.toContain("skipped-jobs");
  }
});

test("operator-only bot (no copyHeader): one notice per hold in either order, as before", () => {
  expect(deliver(["paused", "skipped-jobs"], [OP], undefined).get(OP)).toEqual(["paused"]);
  expect(deliver(["skipped-jobs", "paused"], [OP], undefined).get(OP)).toEqual(["skipped-jobs"]);
});

test("operator-only bot that has copyHeader: same audience, so still one notice per hold", () => {
  expect(deliver(["skipped-jobs", "paused"], [OP], cfg).get(OP)).toEqual(["skipped-jobs"]);
});

test("a hold extended while announced is not re-announced; a new hold after it ended is, per audience", () => {
  const announced = new Map<string, number>();
  deliver(["paused", "skipped-jobs"], [OWNER, OP], cfg, HOLD, announced, 1_000);
  const extended = deliver(["paused", "skipped-jobs"], [OWNER, OP], cfg, { scope: "fable", until: 20_000 }, announced, 5_000);
  expect(extended.size).toBe(0);
  const next = deliver(["skipped-jobs", "paused"], [OWNER, OP], cfg, { scope: "fable", until: 40_000 }, announced, 25_000);
  expect(next.get(OWNER)).toEqual(["paused"]);
  expect(next.get(OP)).toEqual(["skipped-jobs", "paused"]);
});

test("different scopes are announced independently", () => {
  const announced = new Map<string, number>();
  deliver(["skipped-jobs"], [OWNER, OP], cfg, HOLD, announced);
  const other = deliver(["skipped-jobs"], [OWNER, OP], cfg, { scope: "account", until: 10_000 }, announced);
  expect(other.get(OP)).toEqual(["skipped-jobs"]);
});

// --- Discord: no operator list there, so job names go only where there are no operator ids ---

test("Discord: the skipped-jobs notice is not sent on a bot with telegram.copyHeader", () => {
  expect(holdNoticeToDiscord("skipped-jobs", cfg)).toBe(false);
});

test("Discord: the skipped-jobs notice still goes on an operator-only or Discord-only bot (no copyHeader)", () => {
  expect(holdNoticeToDiscord("skipped-jobs", undefined)).toBe(true);
  expect(holdNoticeToDiscord("skipped-jobs", { operatorUserIds: [], clientName: "Patrick" })).toBe(true);
});

test("Discord: the plain paused notice goes as before, with or without copyHeader", () => {
  expect(holdNoticeToDiscord("paused", cfg)).toBe(true);
  expect(holdNoticeToDiscord("paused", undefined)).toBe(true);
});

test("an announced audience can be empty: the caller gets [] (not null) and must check .length", () => {
  const to = holdNoticeTargets("skipped-jobs", HOLD, new Map(), [OWNER], { operatorUserIds: [999], clientName: "P" }, 1_000);
  expect(to).toEqual([]);
});
