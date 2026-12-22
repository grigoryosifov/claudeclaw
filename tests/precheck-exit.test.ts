import { describe, expect, test } from "bun:test";
import { runPrecheck } from "../src/jobs";

describe("runPrecheck exit codes", () => {
  test("exit 0 runs, exit 1 skips, exit 2 is an error", async () => {
    expect((await runPrecheck("exit 0", 5000)).decision).toBe("run");
    expect((await runPrecheck("exit 1", 5000)).decision).toBe("skip");
    expect((await runPrecheck("exit 2", 5000)).decision).toBe("error");
  });

  test("a Python traceback is an error although Python exits 1", async () => {
    const r = await runPrecheck(`/usr/bin/python3 -I -c 'raise RuntimeError("boom")'`, 15000);
    expect(r.exitCode).toBe(1);
    expect(r.decision).toBe("error");
    expect(r.stderr).toContain("RuntimeError: boom");
  });

  test("a deliberate Python exit 1 with other stderr text still skips", async () => {
    const r = await runPrecheck(`/usr/bin/python3 -I -c 'import sys; print("nothing due", file=sys.stderr); sys.exit(1)'`, 15000);
    expect(r.decision).toBe("skip");
  });

  test("a timeout is an error", async () => {
    expect((await runPrecheck("sleep 5", 300)).decision).toBe("error");
  });
});
