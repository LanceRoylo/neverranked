/* 2026-12-08: claude-sonnet-4-5 was retired on 2026-11-30 and eleven call
 * sites still named it, the monthly memo writer among them. Every request
 * 404'd, the 12-02 run drafted no memos, and the first sign was a
 * "not drafted" alert two days later. This keeps a retired model out of the
 * source, and pins how a Sonnet 5.5 response is read. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { SONNET_MODEL, SONNET_NO_THINKING, responseText } from "../src/lib/sonnet";

/** Retired on the Claude API: a request to any of these returns 404. */
const RETIRED = [
  /claude-sonnet-4-5\b/, /claude-sonnet-4-2025/, /claude-opus-4-2025/, /claude-opus-4-1\b/,
  /claude-3-[57]-sonnet/, /claude-3-5-haiku/, /claude-3-haiku/, /claude-3-opus/, /claude-3-sonnet/, /claude-2\.[01]/,
];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return /\.(ts|mjs|js)$/.test(e.name) ? [p] : [];
  });
}

test("no request names a retired model", () => {
  const root = new URL("..", import.meta.url).pathname;
  const files = [...sourceFiles(path.join(root, "src")), ...sourceFiles(path.join(root, "..", "scripts"))];
  const hits: string[] = [];
  for (const f of files) {
    fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      // Comments may record history; only code that would send the name counts.
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (RETIRED.some((re) => re.test(line))) hits.push(`${path.relative(root, f)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, []);
});

test("the generation Sonnet is 5.5, with its own no-thinking setting", () => {
  assert.equal(SONNET_MODEL, "claude-sonnet-5-5");
  assert.deepEqual(SONNET_NO_THINKING, { type: "between_tools" });
});

test("text is read by block type, and a refusal reads as empty", () => {
  assert.equal(responseText({ content: [{ type: "thinking", text: "" }, { type: "text", text: "Hello" }, { type: "text", text: " there" }] }), "Hello there");
  assert.equal(responseText({ content: [{ type: "text", text: "partial" }], stop_reason: "refusal" }), "");
  assert.equal(responseText({}), "");
});

test("no Sonnet call site still sends a temperature", () => {
  const src = new URL("../src/", import.meta.url).pathname;
  const users = sourceFiles(src).filter((f) => /SONNET_MODEL/.test(fs.readFileSync(f, "utf8")) && !f.endsWith("lib/sonnet.ts"));
  assert.ok(users.length >= 11, `expected the eleven call sites, found ${users.length}`);
  for (const f of users) {
    const body = fs.readFileSync(f, "utf8");
    // The voice engine strips callers' temperatures centrally.
    if (f.endsWith("voice-engine.ts")) { assert.match(body, /withoutTemperature\(req\)/); continue; }
    // prompt-auto-expand and reddit-faq-deployment also call Haiku 4.5, which
    // still accepts temperature: check only the Sonnet request body.
    const sonnetBodies = body.split("JSON.stringify(").filter((chunk) => /model: (SONNET_MODEL|MODEL|QA_MODEL|PROSE_MODEL)\b/.test(chunk.slice(0, 200)));
    for (const chunk of sonnetBodies) {
      const req = chunk.slice(0, chunk.indexOf("}),") + 1);
      assert.doesNotMatch(req, /temperature|top_p|top_k/, `${path.basename(f)} still sends a sampling parameter to Sonnet 5.5`);
      assert.match(req, /thinking: SONNET_NO_THINKING/, `${path.basename(f)} has no thinking setting`);
    }
  }
});
