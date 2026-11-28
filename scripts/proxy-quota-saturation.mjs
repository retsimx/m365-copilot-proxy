#!/usr/bin/env node
// Sequential, proxy-routed quota saturation runner.
//
// Measures whether a model has a daily/weekly cap WITHOUT ever touching the raw
// M365 WebSocket: every turn goes through the OpenAI-compatible proxy
// (`POST /v1/chat/completions`) so the Two-Layer Turn Governor accounts for it
// (110/60m, 8/60s, 1500 ms spacing, 15 s new-session stagger).
//
// It keeps ONE growing conversation per model (appending assistant reply + next
// user turn) so the proxy sends only deltas — a realistic long session rather
// than N fresh threads.
//
// Usage:
//   node scripts/proxy-quota-saturation.mjs \
//     --model "tone:Gpt_62_Sol_Reasoning" \
//     --model claude-sonnet-5.5 \
//     --model claude-opus-5.5 \
//     --max-turns 250 --json .agents/results/quota-saturation.json
//
// Stop conditions per model: 403 model_exhausted · quota prose · dead tone (502
// with "Failed to invoke") · N consecutive empties · 429 circuit breaker · cap.
// Every turn is appended to an NDJSON ledger so a crashed run is resumable.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// ---------- args ----------
const argv = process.argv.slice(2);
const args = { model: [], _: [] };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) { args[key] = true; continue; }
    if (key === "model" || key === "tone") { args.model.push(key === "tone" ? `tone:${next}` : next); i++; continue; }
    args[key] = next; i++; continue;
  }
  args._.push(a);
}

const BASE = args["base-url"] || process.env.M365_PROXY_URL || "http://10.0.1.15:4141";
const MAX_TURNS = Number(args["max-turns"] ?? 250);
const DELAY_MS = Number(args["delay"] ?? 1600);
const TIMEOUT_MS = Number(args["timeout"] ?? 300_000);
const MAX_EMPTY = Number(args["max-empty"] ?? 3);
const MAX_ERRORS = Number(args["max-errors"] ?? 4);
const MAX_429 = Number(args["max-429"] ?? 6);
const TS = new Date().toISOString().replace(/[:.]/g, "-");
const OUT = args.json || `.agents/results/quota-saturation-${TS}.json`;
const NDJSON = args.ndjson || OUT.replace(/\.json$/, "") + ".ndjson";
const PROMPT = args.prompt
  || "Reply with exactly one word: ok";

const MODELS = args.model.length > 0 ? args.model : ["tone:Gpt_62_Sol_Reasoning"];
if (MODELS.length === 0) { console.error("no --model given"); process.exit(2); }

mkdirSync(dirname(OUT), { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

// ---------- quota-prose detector ----------
// Microsoft's UI wording for a per-model daily allowance. If the model ever
// returns this as content (rather than an empty reply), treat it as the cap.
const QUOTA_PROSE = [
  /used for today/i,
  /use .* again tomorrow/i,
  /daily limit/i,
  /you'?ve reached .*limit/i,
  /limit resets/i,
  /weekly limit/i,
  /out of .* for (today|this week)/i,
];

function classifyTurn(res) {
  const { status, body, latencyMs } = res;
  const errType = body?.error?.type;
  const errCode = body?.error?.code;
  const msg = body?.error?.message || "";
  const choice = body?.choices?.[0];
  const content = choice?.message?.content ?? "";
  const origin = body?.usage?.x_m365_content_origin ?? null;
  const throttle = body?.usage?.x_m365_throttle ?? null;
  const finish = choice?.finish_reason ?? null;

  if (status === 403 && (errCode === "model_quota_exhausted" || errType === "model_exhausted")) {
    return { kind: "exhausted", content, origin, throttle, finish, msg, errType, errCode };
  }
  if (status === 429) return { kind: "throttled", content, origin, throttle, finish, msg, errType, errCode, retryAfter: res.retryAfter };
  if (status >= 500) {
    const deadTone = /Failed to invoke 'Chat'/i.test(msg);
    return { kind: deadTone ? "dead-tone" : "upstream-error", content, origin, throttle, finish, msg, errType, errCode };
  }
  if (QUOTA_PROSE.some((re) => re.test(content))) {
    return { kind: "quota-prose", content, origin, throttle, finish, msg, errType, errCode };
  }
  if (!content.trim()) return { kind: "empty", content, origin, throttle, finish, msg, errType, errCode };
  return { kind: "ok", content, origin, throttle, finish, msg, errType, errCode };
}

async function sendTurn(model, messages, sessionId) {
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      signal: ac.signal,
      headers: { "Content-Type": "application/json", "x-session-id": sessionId },
      body: JSON.stringify({ model, messages, stream: false, max_tokens: 32 }),
    });
    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
    return { status: r.status, body, latencyMs: Date.now() - started, retryAfter: r.headers.get("retry-after") };
  } catch (e) {
    return { status: 0, body: { error: { message: String(e?.message || e) } }, latencyMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- main ----------
const summary = {
  tool: "proxy-quota-saturation",
  version: 1,
  baseUrl: BASE,
  startedAt: new Date().toISOString(),
  prompt: PROMPT,
  maxTurns: MAX_TURNS,
  delayMs: DELAY_MS,
  models: [],
  stoppedReason: null,
};

log(`saturation run → ${BASE} | models=${MODELS.join(", ")} | cap=${MAX_TURNS} turns/model`);

const ledger = [];

for (const model of MODELS) {
  const sessionId = args.session ? `${args.session}-${model}` : `sat-${TS}-${model.replace(/[^a-z0-9]+/gi, "-")}`;
  const messages = [{ role: "user", content: PROMPT }];
  const rec = {
    model,
    sessionId,
    startedAt: new Date().toISOString(),
    turns: 0,
    ok: 0,
    empty: 0,
    exhausted: 0,
    consecutiveEmpty: 0,
    consecutiveErrors: 0,
    throttles429: 0,
    origins: {},
    firstEmptyAt: null,
    stoppedReason: null,
    lastContent: null,
  };
  summary.models.push(rec);

  log(`\n=== ${model} (session ${sessionId}) ===`);

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (turn > 0) await sleep(DELAY_MS);
    const res = await sendTurn(model, messages, sessionId);
    const c = classifyTurn(res);

    const row = {
      ts: new Date().toISOString(),
      model,
      sessionId,
      turn,
      status: res.status,
      latencyMs: res.latencyMs,
      kind: c.kind,
      origin: c.origin,
      throttle: c.throttle,
      finish: c.finish,
      content: (c.content || "").slice(0, 200),
      errorType: c.errType,
      errorCode: c.errCode,
      errorMessage: (c.msg || "").slice(0, 240),
    };
    ledger.push(row);
    appendFileSync(NDJSON, JSON.stringify(row) + "\n");

    if (c.origin) rec.origins[c.origin] = (rec.origins[c.origin] || 0) + 1;
    rec.turns++;

    const tag = `${c.kind}${c.origin ? `/${c.origin}` : ""}`;
    log(`  #${turn} ${res.status} ${tag} ${res.latencyMs}ms ${c.content ? JSON.stringify(c.content.slice(0, 60)) : ""}${row.errorMessage ? ` ERR=${row.errorMessage}` : ""}`);

    if (c.kind === "ok") {
      rec.ok++;
      rec.consecutiveEmpty = 0;
      rec.consecutiveErrors = 0;
      rec.lastContent = c.content.slice(0, 400);
      messages.push({ role: "assistant", content: c.content });
      messages.push({ role: "user", content: PROMPT });
      continue;
    }

    if (c.kind === "empty") {
      rec.empty++;
      rec.consecutiveEmpty++;
      rec.consecutiveErrors = 0;
      if (!rec.firstEmptyAt) rec.firstEmptyAt = row.ts;
      if (rec.consecutiveEmpty >= MAX_EMPTY) {
        rec.stoppedReason = `exhausted (${MAX_EMPTY} consecutive empties — proxy marks model_exhausted)`;
        break;
      }
      // keep the thread going with the same prompt
      messages.push({ role: "assistant", content: "(empty reply)" });
      messages.push({ role: "user", content: PROMPT });
      continue;
    }

    if (c.kind === "exhausted" || c.kind === "quota-prose") {
      rec.exhausted++;
      rec.stoppedReason = `${c.kind}: ${c.content?.slice(0, 160) || c.msg?.slice(0, 160) || "model quota exhausted"}`;
      break;
    }

    if (c.kind === "throttled") {
      rec.throttles429++;
      const wait = Math.min(Number(c.retryAfter || 60), 120) * 1000;
      log(`  -> 429 throttle, sleeping ${wait}ms`);
      await sleep(wait);
      if (rec.throttles429 >= MAX_429) {
        rec.stoppedReason = `account throttle: ${MAX_429} × HTTP 429 (circuit breaker)`;
        break;
      }
      // retry the same turn without growing the conversation
      turn--;
      continue;
    }

    // dead-tone / upstream-error / transport
    rec.consecutiveErrors++;
    rec.consecutiveEmpty = 0;
    if (c.kind === "dead-tone" || rec.consecutiveErrors >= MAX_ERRORS) {
      rec.stoppedReason = `${c.kind}: ${(c.msg || "").slice(0, 160)}`;
      break;
    }
    messages.push({ role: "assistant", content: "(error)" });
    messages.push({ role: "user", content: PROMPT });
  }

  rec.finishedAt = new Date().toISOString();
  if (!rec.stoppedReason) rec.stoppedReason = `cap reached (${MAX_TURNS} turns) with no exhaustion`;
  log(`=== ${model} DONE: ${rec.turns} turns, ok=${rec.ok}, empty=${rec.empty}, stopped: ${rec.stoppedReason}`);
}

summary.finishedAt = new Date().toISOString();
summary.ledgerTurns = ledger.length;
writeFileSync(OUT, JSON.stringify(summary, null, 2));

log(`\n=== SUMMARY ===`);
for (const m of summary.models) {
  log(`${m.model}: turns=${m.turns} ok=${m.ok} empty=${m.empty} origins=${JSON.stringify(m.origins)} → ${m.stoppedReason}`);
}
log(`json: ${OUT}`);
log(`ndjson: ${NDJSON}`);
