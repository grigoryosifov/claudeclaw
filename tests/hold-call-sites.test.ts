import { test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

// The daemon's heartbeat and job tick have no harness, so their two usage-limit notice sites are
// checked in the source: each must pick its audience with holdNoticeTargets, send Telegram only to a
// non-empty audience, gate Discord with holdNoticeToDiscord, and mark every send as a notice.
const src = readFileSync(join(import.meta.dir, "../src/commands/start.ts"), "utf8");

/** The body of the `if (to !== null) { ... }` block that holds each hold message, by brace matching. */
function holdBlocks(): string[] {
  const blocks: string[] = [];
  const re = /const msg = `\$\{describeRateLimitHold\(hold\)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const open = src.lastIndexOf("if (to !== null) {", m.index);
    if (open < 0) { blocks.push(""); continue; }
    let depth = 0;
    let i = src.indexOf("{", open);
    for (; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}" && --depth === 0) break;
    }
    blocks.push(src.slice(open, i + 1));
  }
  return blocks;
}

/** The 300 characters before a block: where its `to` is computed. */
function preamble(block: string): string {
  const at = src.indexOf(block);
  return src.slice(Math.max(0, at - 300), at);
}

test("there are exactly two hold notice sites, each inside an `if (to !== null)` block", () => {
  const blocks = holdBlocks();
  expect(blocks.length).toBe(2);
  for (const b of blocks) expect(b.startsWith("if (to !== null) {")).toBe(true);
});

test("each site picks its audience with holdNoticeTargets for its own kind", () => {
  for (const b of holdBlocks()) {
    const kind = b.includes("Skipping:") ? "skipped-jobs" : "paused";
    expect(preamble(b)).toContain(`holdNoticeTargets("${kind}"`);
  }
});

test("every send of a hold notice is marked as a notice", () => {
  for (const b of holdBlocks()) {
    const sends = b.match(/forwardTo\w+\([^;]*\);/g) ?? [];
    expect(sends.length).toBe(2);
    for (const s of sends) expect(s).toContain("notice: true");
  }
  const strays = (src.match(/forwardTo\w+\([^;]*stdout: msg[^;]*\);/g) ?? []).filter((s) => !s.includes("notice: true"));
  expect(strays).toEqual([]);
});

test("Telegram is sent only to a non-empty audience; Discord only when holdNoticeToDiscord says so", () => {
  for (const b of holdBlocks()) {
    const kind = b.includes("Skipping:") ? "skipped-jobs" : "paused";
    expect(b).toMatch(/if \(to\.length > 0\) forwardToTelegram\(/);
    const discord = b.indexOf("forwardToDiscord(");
    const gate = b.indexOf(`if (holdNoticeToDiscord("${kind}", currentSettings.telegram.copyHeader)) {`);
    expect(gate).toBeGreaterThan(-1);
    expect(discord).toBeGreaterThan(gate);
  }
});
