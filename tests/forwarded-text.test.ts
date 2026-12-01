import { test, expect } from "bun:test";
import { forwardedText } from "../src/messaging";

const SKIPPED = "Fable usage limit until Wed 2 Dec 17:00 (Europe/Sofia). Skipping: medic, reflect-weekly.";
const PAUSED = "Fable usage limit until 17:00 (Europe/Sofia). Heartbeats and the jobs on that model are paused until then.";

test("a hold notice goes out as written: it starts with the limit line, no error prefix", () => {
  for (const msg of [SKIPPED, PAUSED]) {
    const text = forwardedText("", { exitCode: 1, stdout: msg, stderr: "", notice: true });
    expect(text).toBe(msg);
    expect(text.startsWith("Fable usage limit until")).toBe(true);
    expect(text).not.toContain("error (exit");
  }
});

test("a failed run still opens with the error prefix", () => {
  expect(forwardedText("", { exitCode: 1, stdout: "", stderr: "Prompt is too long" })).toBe(
    "error (exit 1): Prompt is too long",
  );
  expect(forwardedText("medic", { exitCode: 2, stdout: "", stderr: "boom" })).toBe("[medic] error (exit 2): boom");
});

test("a failed run with no detail still says Unknown", () => {
  expect(forwardedText("", { exitCode: 1, stdout: "", stderr: "" })).toBe("error (exit 1): Unknown");
});

test("a successful run is unchanged: label line, then the output or (empty)", () => {
  expect(forwardedText("medic", { exitCode: 0, stdout: "all good", stderr: "" })).toBe("[medic]\nall good");
  expect(forwardedText("", { exitCode: 0, stdout: "", stderr: "" })).toBe("(empty)");
});
