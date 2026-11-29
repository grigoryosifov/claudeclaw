import { test, expect } from "bun:test";
import {
  splitTelegramText,
  renderTelegramChunks,
  markdownToTelegramHtml,
  TELEGRAM_SOFT_LEN,
  TELEGRAM_MAX_LEN,
} from "../src/telegramText";

const para = (i: number) => `Paragraph ${i}: ` + "lorem ipsum dolor sit amet ".repeat(12).trim();

test("short text is a single chunk", () => {
  expect(splitTelegramText("hello")).toEqual(["hello"]);
  expect(splitTelegramText("")).toEqual([""]);
});

test("long prose splits at paragraph boundaries under the soft cap and loses nothing", () => {
  const text = Array.from({ length: 40 }, (_, i) => para(i)).join("\n\n");
  const chunks = splitTelegramText(text);
  expect(chunks.length).toBeGreaterThan(1);
  for (const c of chunks) {
    expect(c.length).toBeLessThanOrEqual(TELEGRAM_SOFT_LEN);
    expect(c.length).toBeGreaterThan(0);
    expect(c.startsWith("Paragraph")).toBe(true);
  }
  expect(chunks.join("\n\n")).toBe(text);
});

test("text with only single newlines splits at line boundaries", () => {
  const text = Array.from({ length: 300 }, (_, i) => `line ${i} ` + "x".repeat(40)).join("\n");
  const chunks = splitTelegramText(text);
  expect(chunks.length).toBeGreaterThan(1);
  for (const c of chunks) expect(c.length).toBeLessThanOrEqual(TELEGRAM_SOFT_LEN);
  expect(chunks.join("\n")).toBe(text);
});

test("unbreakable text gets hard cuts at the soft cap", () => {
  const text = "a".repeat(9000);
  const chunks = splitTelegramText(text);
  expect(chunks.map((c) => c.length)).toEqual([3500, 3500, 2000]);
  expect(chunks.join("")).toBe(text);
});

test("a code fence straddling a cut is closed and reopened with its language", () => {
  const head = "Intro text\n\n";
  const code =
    "```python\n" +
    Array.from({ length: 200 }, (_, i) => `print(${i})  # ${"#".repeat(20)}`).join("\n") +
    "\n```\n\nAfter.";
  const chunks = splitTelegramText(head + code);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks[0].endsWith("```")).toBe(true);
  expect(chunks[1].startsWith("```python\n")).toBe(true);
  for (const c of chunks) {
    expect((c.match(/```/g) ?? []).length % 2).toBe(0);
    expect(c.length).toBeLessThanOrEqual(TELEGRAM_MAX_LEN);
  }
});

test("renderTelegramChunks renders each chunk to balanced HTML and strips react directives", () => {
  const text = "[react:👍] **bold** and `code`\n\n```\n" + "x".repeat(5000) + "\n```";
  const chunks = renderTelegramChunks(text);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks[0].plain).not.toContain("[react:");
  expect(chunks[0].html).toContain("<b>bold</b>");
  for (const c of chunks) {
    expect((c.html.match(/<pre>/g) ?? []).length).toBe((c.html.match(/<\/pre>/g) ?? []).length);
    expect(c.plain.length).toBeLessThanOrEqual(TELEGRAM_MAX_LEN);
  }
});

test("markdownToTelegramHtml escapes HTML and converts the basics", () => {
  expect(markdownToTelegramHtml("a < b & **c**")).toBe("a &lt; b &amp; <b>c</b>");
  expect(markdownToTelegramHtml("- item")).toBe("• item");
  expect(markdownToTelegramHtml("`x<y`")).toBe("<code>x&lt;y</code>");
});

test("a reply written in Telegram HTML keeps its formatting tags", () => {
  expect(markdownToTelegramHtml("🤖 <b>Claude 3</b> · created")).toBe("🤖 <b>Claude 3</b> · created");
  expect(markdownToTelegramHtml("<b>bold <i>both</i></b>")).toBe("<b>bold <i>both</i></b>");
  expect(markdownToTelegramHtml("<b>a</b> and **c**")).toBe("<b>a</b> and <b>c</b>");
  expect(markdownToTelegramHtml("<b>a & b < c</b>")).toBe("<b>a &amp; b &lt; c</b>");
  expect(markdownToTelegramHtml("<B>x</b>")).toBe("<b>x</b>");
  expect(markdownToTelegramHtml("<b><b>x</b></b>")).toBe("<b><b>x</b></b>");
});

test("code written as HTML is protected from the markdown steps", () => {
  expect(markdownToTelegramHtml("<code>__init__</code>")).toBe("<code>__init__</code>");
  expect(markdownToTelegramHtml("<code>[a](b)</code>")).toBe("<code>[a](b)</code>");
  expect(markdownToTelegramHtml("<pre>- one\n- two\n**x** <y></pre>")).toBe("<pre><code>- one\n- two\n**x** &lt;y&gt;</code></pre>");
  expect(markdownToTelegramHtml("<pre><code>a_b_c</code></pre>")).toBe("<pre><code>a_b_c</code></pre>");
});

test("tags that would cross the markdown around them are escaped, never sent crossed", () => {
  expect(markdownToTelegramHtml("**<i>a**</i>")).toBe("<b>&lt;i&gt;a</b>&lt;/i&gt;");
  expect(markdownToTelegramHtml("_<b>a_</b>")).toBe("<i>&lt;b&gt;a</i>&lt;/b&gt;");
  expect(markdownToTelegramHtml("~~<u>a~~</u>")).toBe("<s>&lt;u&gt;a</s>&lt;/u&gt;");
  expect(markdownToTelegramHtml("<b>x<i>y</b>z</i>")).toBe("&lt;b&gt;x&lt;i&gt;y&lt;/b&gt;z&lt;/i&gt;");
  expect(markdownToTelegramHtml("[x](<b>u</b>)")).toBe('<a href="&lt;b&gt;u&lt;/b&gt;">x</a>');
});

test("anything that is not a closed pair of a plain formatting tag stays escaped", () => {
  expect(markdownToTelegramHtml("an open <b> tag")).toBe("an open &lt;b&gt; tag");
  expect(markdownToTelegramHtml("<script>x</script> <div>y</div>")).toBe("&lt;script&gt;x&lt;/script&gt; &lt;div&gt;y&lt;/div&gt;");
  expect(markdownToTelegramHtml('<a href="https://x.y">l</a>')).toBe('&lt;a href="https://x.y"&gt;l&lt;/a&gt;');
  expect(markdownToTelegramHtml("`<b>x</b>`")).toBe("<code>&lt;b&gt;x&lt;/b&gt;</code>");
  expect(markdownToTelegramHtml("```\n<b>x</b>\n```")).toBe("<pre><code>&lt;b&gt;x&lt;/b&gt;\n</code></pre>");
  expect(markdownToTelegramHtml("&lt;b&gt;x&lt;/b&gt;")).toBe("&amp;lt;b&amp;gt;x&amp;lt;/b&amp;gt;");
});
