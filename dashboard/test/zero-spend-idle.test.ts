/* 2026-12-08: all measurement was switched off (no paying customers). Two
 * paths still spent money with nothing measured: the daily instrument probe
 * (five paid calls to qualify an empty sweep) and the public, unauthenticated
 * /embed/entity-audit route, where any new brand= value is a cache miss and
 * runs a paid DataForSEO search. These pin both closed. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { hasActiveMeasurement } from "../src/lib/instrument-check";
import { auditEntityGraphPartial, SKIPPED_PAID_SIGNAL } from "../src/entity-graph";
import { renderEntityAuditCard } from "../src/entity-graph-render";

function dbReturning(first: () => unknown) {
  return { DB: { prepare: () => ({ first: async () => first() }) } } as never;
}

test("probe gate: no armed keyword means no probe", async () => {
  assert.equal(await hasActiveMeasurement(dbReturning(() => null)), false);
});

test("probe gate: an armed keyword means the probe runs", async () => {
  assert.equal(await hasActiveMeasurement(dbReturning(() => ({ x: 1 }))), true);
});

test("probe gate: a failed read keeps the old behavior and probes", async () => {
  assert.equal(await hasActiveMeasurement(dbReturning(() => { throw new Error("D1 down"); })), true);
});

test("daily cron consults the gate before probing", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/cron.ts"), "utf8");
  const i = src.indexOf("checkInstrumentVersions(env)");
  const gate = src.lastIndexOf("hasActiveMeasurement(env)", i);
  assert.ok(i > 0 && gate > 0 && i - gate < 200, "checkInstrumentVersions must sit inside the hasActiveMeasurement guard");
});

test("entity audit with paidSignals false never calls DataForSEO", async () => {
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input instanceof Request ? input.url : input));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const env = { DATAFORSEO_LOGIN: "x", DATAFORSEO_PASSWORD: "y" } as never;
    const audit = await auditEntityGraphPartial(env, "Example Brand", "example.com", { paidSignals: false });
    assert.equal(urls.filter((u) => u.includes("dataforseo")).length, 0, "no DataForSEO request");
    assert.equal(audit.signals.brand_consistency?.weight, 0);
    assert.equal(audit.signals.brand_consistency?.error, SKIPPED_PAID_SIGNAL);
    const html = renderEntityAuditCard(audit);
    assert.match(html, /not checked in this view/);
    assert.doesNotMatch(html, /DataForSEO not configured/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("entity audit by default still runs the paid signal for authenticated callers", async () => {
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input instanceof Request ? input.url : input));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const env = { DATAFORSEO_LOGIN: "x", DATAFORSEO_PASSWORD: "y" } as never;
    await auditEntityGraphPartial(env, "Example Brand", "example.com");
    assert.ok(urls.some((u) => u.includes("dataforseo")), "default keeps the DataForSEO signal");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the public embed route passes paidSignals false", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/index.ts"), "utf8");
  const start = src.indexOf('path === "/embed/entity-audit"');
  const end = src.indexOf("return new Response(html", start);
  const block = src.slice(start, end);
  assert.match(block, /auditEntityGraphPartial\(env, brand, domain, \{ paidSignals: false \}\)/);
});
