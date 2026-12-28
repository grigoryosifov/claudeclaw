import { test, expect } from "bun:test";
import { automationTitle, copyHeaderFor, forwardPlan, parseCopyHeader, skipOperatorCopy } from "../src/copyHeader";

const OP = 111;
const CLIENT = 222;
const cfg = { operatorUserIds: [OP], clientName: "Patrick" };

test("operator gets the header when the client also received the message", () => {
  expect(copyHeaderFor(cfg, OP, [CLIENT, OP], "Monday posting pack")).toBe(
    "↪ Copy · sent to Patrick · Monday posting pack\n\n",
  );
});

test("the client never gets a header", () => {
  expect(copyHeaderFor(cfg, CLIENT, [CLIENT, OP], "Monday posting pack")).toBe("");
});

test("no header when the operator is the only recipient", () => {
  expect(copyHeaderFor(cfg, OP, [OP], "medic")).toBe("");
});

test("no config, no header", () => {
  expect(copyHeaderFor(undefined, OP, [CLIENT, OP], "x")).toBe("");
});

test("ids compare as numbers even when settings hold strings", () => {
  const c = parseCopyHeader({ operatorUserIds: ["111"], clientName: "Joe" });
  expect(copyHeaderFor(c, 111, [222, 111], "Planner reminders")).toBe("↪ Copy · sent to Joe · Planner reminders\n\n");
});

test("parse rejects incomplete config", () => {
  expect(parseCopyHeader(undefined)).toBeUndefined();
  expect(parseCopyHeader({ operatorUserIds: [], clientName: "Joe" })).toBeUndefined();
  expect(parseCopyHeader({ operatorUserIds: [1], clientName: "  " })).toBeUndefined();
});

test("titles: explicit wins, else the job name humanised", () => {
  expect(automationTitle("planner-pings", "Planner reminders")).toBe("Planner reminders");
  expect(automationTitle("movement-inbox")).toBe("movement inbox");
  expect(automationTitle("", "")).toBe("Automation");
});

test("operatorCopy none: the operator's copy is skipped, the client's message is not", () => {
  const cfg = parseCopyHeader({ operatorUserIds: [OP], clientName: "Pat", operatorCopy: "none" })!;
  expect(skipOperatorCopy(cfg, OP, [OP, CLIENT], 0)).toBe(true);
  expect(skipOperatorCopy(cfg, OP, [OP, CLIENT], 1)).toBe(true);
  expect(skipOperatorCopy(cfg, CLIENT, [OP, CLIENT], 0)).toBe(false);
  expect(copyHeaderFor(cfg, CLIENT, [OP, CLIENT], "Pack")).toBe("");
});

test("operatorCopy errors: only a failed run is copied", () => {
  const cfg = parseCopyHeader({ operatorUserIds: [OP], clientName: "Pat", operatorCopy: "errors" })!;
  expect(skipOperatorCopy(cfg, OP, [OP, CLIENT], 0)).toBe(true);
  expect(skipOperatorCopy(cfg, OP, [OP, CLIENT], 143)).toBe(false);
});

test("a message for operators only is never a copy and is always sent", () => {
  const cfg = parseCopyHeader({ operatorUserIds: [OP], clientName: "Pat", operatorCopy: "none" })!;
  expect(skipOperatorCopy(cfg, OP, [OP], 0)).toBe(false);
});

test("absent, 'all' or an unknown operatorCopy changes nothing", () => {
  expect(skipOperatorCopy(undefined, OP, [OP, CLIENT], 0)).toBe(false);
  for (const v of [undefined, "all", "sometimes", 5]) {
    const cfg = parseCopyHeader({ operatorUserIds: [OP], clientName: "Pat", operatorCopy: v })!;
    expect(cfg.operatorCopy).toBeUndefined();
    expect(skipOperatorCopy(cfg, OP, [OP, CLIENT], 0)).toBe(false);
  }
});

test("ids as strings in settings still match for the skip", () => {
  const cfg = parseCopyHeader({ operatorUserIds: [String(OP)], clientName: "Pat", operatorCopy: "none" })!;
  expect(skipOperatorCopy(cfg, OP, [OP, CLIENT], 0)).toBe(true);
});

test("forwardPlan: the client's text is the same bytes under every operatorCopy value", () => {
  const text = "Posting day: 2 reels\n  <b>12:00 ET</b> \u{1F3C6} \n";
  for (const mode of [undefined, "all", "errors", "none"]) {
    const cfg = parseCopyHeader({ operatorUserIds: [OP], clientName: "Pat", operatorCopy: mode });
    for (const exitCode of [0, 1]) {
      const plan = forwardPlan(cfg, [CLIENT, OP], "Pack", text, { exitCode });
      expect(plan.sends.filter((s) => s.userId === CLIENT)).toEqual([{ userId: CLIENT, text }]);
    }
  }
});

test("forwardPlan: none leaves the operator out of a copy, all keeps the header", () => {
  const cfg = (operatorCopy?: string) => parseCopyHeader({ operatorUserIds: [OP], clientName: "Pat", operatorCopy });
  expect(forwardPlan(cfg("none"), [CLIENT, OP], "Pack", "hi", { exitCode: 0 })).toEqual({ sends: [{ userId: CLIENT, text: "hi" }], skipped: [OP] });
  expect(forwardPlan(cfg(), [CLIENT, OP], "Pack", "hi", { exitCode: 0 }).sends).toContainEqual({ userId: OP, text: "↪ Copy · sent to Pat · Pack\n\nhi" });
});

test("forwardPlan: a usage-limit notice and an operators-only message always reach the operator", () => {
  const cfg = parseCopyHeader({ operatorUserIds: [OP], clientName: "Pat", operatorCopy: "none" });
  expect(forwardPlan(cfg, [CLIENT, OP], "Automation", "limit", { exitCode: 1, notice: true }).sends.map((s) => s.userId)).toEqual([CLIENT, OP]);
  expect(forwardPlan(cfg, [OP], "medic", "x", { exitCode: 0 }).skipped).toEqual([]);
});
