import { describe, expect, test } from "bun:test";
import { getTelegramSessionKey } from "../src/telegramSessionKey";

const USER = 111;

describe("getTelegramSessionKey", () => {
  test("a private chat without topics is the main session", () => {
    expect(getTelegramSessionKey(USER, undefined, USER, true, "shared")).toBeUndefined();
    expect(getTelegramSessionKey(USER, undefined, USER, true, "shared", false)).toBeUndefined();
  });

  test("a bare thread id in a private chat does not split it", () => {
    // only is_topic_message marks a real topic; a bot without topics must behave as before
    expect(getTelegramSessionKey(USER, 42, USER, true, "shared")).toBeUndefined();
    expect(getTelegramSessionKey(USER, 42, USER, true, "shared", false)).toBeUndefined();
  });

  test("each topic of a private chat is its own session", () => {
    const a = getTelegramSessionKey(USER, 42, USER, true, "shared", true);
    const b = getTelegramSessionKey(USER, 43, USER, true, "shared", true);
    expect(a).toBe("tg:111:42");
    expect(b).toBe("tg:111:43");
    expect(a).not.toBe(b);
  });

  test("a topic flag without a thread id falls back to the main session", () => {
    expect(getTelegramSessionKey(USER, undefined, USER, true, "shared", true)).toBeUndefined();
  });

  test("perUser isolation keeps its key and adds the topic", () => {
    expect(getTelegramSessionKey(USER, undefined, USER, true, "perUser")).toBe("tg:dm:111");
    expect(getTelegramSessionKey(USER, 42, USER, true, "perUser")).toBe("tg:dm:111");
    expect(getTelegramSessionKey(USER, 42, USER, true, "perUser", true)).toBe("tg:dm:111:42");
  });

  test("groups are unchanged: one session per chat, one per forum topic", () => {
    expect(getTelegramSessionKey(-100500, undefined, USER, false, "shared")).toBe("tg:-100500");
    expect(getTelegramSessionKey(-100500, 7, USER, false, "shared")).toBe("tg:-100500:7");
    expect(getTelegramSessionKey(-100500, 7, USER, false, "shared", true)).toBe("tg:-100500:7");
  });
});
