#!/usr/bin/env node
// Wire-latency A/B through the proxy, with the governor's queueing REMOVED.
//
// Why this exists: a comparative latency number taken from the client side is
// dominated by `paceNewSessionStart` (one fresh conversation per prompt ⇒ ~150 s
// token refill) and by the GCRA gate. Both are queueing, not model compute.
//
// This script:
//   1. reuses ONE session per model (so every measured turn is a delta turn and
//      bypasses the new-session stagger entirely),
//   2. runs each model in its own time block, so the host debug log can attribute
//      `WS send` ↔ `WS recv` pairs to a model by timestamp,
//   3. emits block boundaries for `scripts/wire-latency-from-log.py`.
//
// The real number comes from the log (`wire = first recv − send`), not from here.
//
// Usage:
//   node scripts/proxy-wire-latency.mjs --model gpt-6 --model gpt-5.6-think-deeper \
//     --turns 6 --json .agents/results/wire-latency-20261128.json

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const argv = process.argv.slice(2);
const args = { model: [], _: [] };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith("--")) { args._.push(a); continue; }
  const k = a.slice(2);
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) { args[k] = true; continue; }
  if (k === "model" || k === "tone") { args.model.push(k === "tone" ? `tone:${v}` : v); i++; continue; }
  args[k] = v; i++;
}

const BASE = args["base-url"] || process.env.M365_PROXY_URL || "http://10.0.1.15:4141";
const TURNS = Number(args.turns ?? 6);
const TIMEOUT_MS = Number(args.timeout ?? 420_000);
const TS = new Date().toISOString().replace(/[:.]/g, "-");
const OUT = args.json || `.agents/results/wire-latency-${TS}.json`;
const MODELS = args.model.length ? args.model : ["gpt-6", "gpt-5.6-think-deeper"];

// A prompt that forces real generation rather than a one-token reply, but stays
// short enough that output length is not the dominant term.
const PROMPT =
  "Explain in about 120 words why database indexes speed up reads but slow down writes. " +
  "Be concrete and avoid filler.";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

async function turn(model, messages, sessionId) {
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      signal: ac.signal,
      headers: { "Content-Type": "application/json", "x-session-id": sessionId },
      body: JSON.stringify({ model, messages, stream: false, max_tokens: 700 }),
    });
    const body = await r.json().catch(() => ({}));
    return {
      httpStatus: r.status,
      startedAt: new Date(started).toISOString(),
      elapsedMs: Date.now() - started,
      origin: body?.usage?.x_m365_content_origin ?? null,
      chars: (body?.choices?.[0]?.message?.content ?? "").length,
      error: body?.error?.message ?? null,
    };
  } catch (e) {
    return {
      httpStatus: 0,
      startedAt: new Date(started).toISOString(),
      elapsedMs: Date.now() - started,
      origin: null,
      chars: 0,
      error: String(e?.message || e),
    };
  } finally {
    clearTimeout(timer);
  }
}

mkdirSync(dirname(OUT), { recursive: true });
const blocks = [];
log(`wire-latency A/B → ${BASE} | models=${MODELS.join(", ")} | turns/model=${TURNS}`);

for (const model of MODELS) {
  const sessionId = `wire-${TS}-${model.replace(/[^a-z0-9]+/gi, "-")}`;
  const messages = [{ role: "user", content: PROMPT }];
  const block = { model, sessionId, startedAt: new Date().toISOString(), turns: [] };
  log(`\n=== ${model} (session ${sessionId}) ===`);

  for (let i = 0; i < TURNS; i++) {
    const r = await turn(model, messages, sessionId);
    block.turns.push({ index: i, ...r });
    log(`  #${i} ${r.httpStatus} ${r.origin ?? "-"} ${r.elapsedMs}ms chars=${r.chars}${r.error ? ` ERR=${r.error.slice(0, 80)}` : ""}`);
    if (r.error) break;
    // keep the thread growing so the next turn is a delta turn (no stagger)
    messages.push({ role: "assistant", content: "(prior answer)" });
    messages.push({ role: "user", content: "Now add one sentence about covering indexes." });
    await sleep(500);
  }
  block.endedAt = new Date().toISOString();
  blocks.push(block);
}

const summary = {
  tool: "proxy-wire-latency",
  baseUrl: BASE,
  note:
    "Client elapsed includes governor queueing. The authoritative per-model wire latency must be " +
    "derived from the proxy debug log (WS send -> first WS recv) using the block windows here.",
  generatedAt: new Date().toISOString(),
  blocks: blocks.map((b) => ({
    model: b.model,
    sessionId: b.sessionId,
    startedAt: b.startedAt,
    endedAt: b.endedAt,
    turnCount: b.turns.length,
    clientElapsedMs: b.turns.map((t) => t.elapsedMs),
    chars: b.turns.map((t) => t.chars),
  })),
  turns: blocks.flatMap((b) => b.turns.map((t) => ({ model: b.model, ...t }))),
};

writeFileSync(OUT, JSON.stringify(summary, null, 2));
log("\n=== BLOCK WINDOWS (feed these to the log analyzer) ===");
for (const b of summary.blocks) {
  log(`${b.model}: ${b.startedAt} .. ${b.endedAt} (${b.turnCount} turns, client median ${median(b.clientElapsedMs)}ms)`);
}
log(`json: ${OUT}`);

function median(xs) {
  const a = [...xs].sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : 0;
}
