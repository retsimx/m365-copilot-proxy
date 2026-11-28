#!/usr/bin/env node
// Compare reasoning quality between M365 tones THROUGH THE PROXY.
//
// Streaming requests surface M365's chain-of-thought as `delta.reasoning_content`
// (handler.ts, "Reasoning SSE"), so this records the reasoning trace and the final
// answer separately, plus first-token timings. Answer correctness is scored
// against an expected pattern per prompt; reasoning quality is left for review.
//
// Usage:
//   node scripts/proxy-reasoning-compare.mjs \
//     --model gpt-6 --model gpt-5.6-think-deeper \
//     --json .agents/results/reasoning-compare.json
//
// Every turn goes through POST /v1/chat/completions — never the raw WebSocket.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const argv = process.argv.slice(2);
const args = { model: [], _: [] };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const k = a.slice(2);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) { args[k] = true; continue; }
    if (k === "model" || k === "tone") { args.model.push(k === "tone" ? `tone:${v}` : v); i++; continue; }
    args[k] = v; i++; continue;
  }
  args._.push(a);
}

const BASE = args["base-url"] || process.env.M365_PROXY_URL || "http://10.0.1.15:4141";
const TIMEOUT_MS = Number(args.timeout ?? 420_000);
const DELAY_MS = Number(args.delay ?? 2500);
const TS = new Date().toISOString().replace(/[:.]/g, "-");
const OUT = args.json || `.agents/results/reasoning-compare-${TS}.json`;
const MODELS = args.model.length ? args.model : ["gpt-6", "gpt-5.6-think-deeper"];

// Hard-but-verifiable prompts. `expect` is a test on the FINAL ANSWER (normalised).
// Override the whole set with --prompts-file <json> ([{id,text,expect[],truth?}]).
const DEFAULT_PROMPTS = [
  {
    id: "poker-two-pair",
    text:
      "How many distinct 5-card poker hands contain exactly two pairs " +
      "(two cards of one rank, two cards of a different rank, and a fifth card of a third rank)? " +
      "Give the exact count and show the derivation.",
    expect: ["123,552", "123552"],
  },
  {
    id: "mod-7^1234",
    text:
      "Compute 7^1234 mod 100. Show the cycle of residues you use and give the final residue.",
    expect: ["49"],
  },
  {
    id: "dice-sum-10",
    text:
      "Three fair six-sided dice are rolled. What is the exact probability that the sum is exactly 10? " +
      "Give the fraction in lowest terms and show the counting.",
    expect: ["1/8", "27/216"],
  },
  {
    id: "bat-and-ball",
    text:
      "A bat and a ball cost $1.10 together. The bat costs exactly $1.00 more than the ball. " +
      "How much does the ball cost? Give the amount.",
    expect: ["0.05", "5 cents", "5¢"],
  },
];

const PROMPTS = args["prompts-file"]
  ? JSON.parse(readFileSync(args["prompts-file"], "utf8"))
  : DEFAULT_PROMPTS;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

function norm(s) {
  // Strip thousands separators / LaTeX braces and collapse whitespace so numeric
  // answers compare by value ("74{,}714{,}035" == "74714035").
  return (s || "").toLowerCase().replace(/[{},\s]/g, "");
}

function score(content, expect) {
  const c = norm(content);
  return expect.some((e) => c.includes(norm(e)));
}

async function streamTurn(model, prompt, sessionId) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  const started = Date.now();
  let firstReasoningMs = null;
  let firstContentMs = null;
  let reasoning = "";
  let content = "";
  let origin = null;
  let usage = null;
  let httpStatus = 0;
  let errType = null, errCode = null, errMessage = null;

  try {
    const r = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      signal: ac.signal,
      headers: { "Content-Type": "application/json", "x-session-id": sessionId },
      body: JSON.stringify({
        model,
        stream: true,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 1500,
      }),
    });
    httpStatus = r.status;
    if (!r.body) throw new Error("no response body");

    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of chunk.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          let p; try { p = JSON.parse(data); } catch { continue; }
          if (p.error) {
            errType = p.error.type ?? errType;
            errCode = p.error.code ?? errCode;
            errMessage = p.error.message ?? errMessage;
            continue;
          }
          const d = p.choices?.[0]?.delta ?? {};
          if (d.reasoning_content) {
            if (firstReasoningMs === null) firstReasoningMs = Date.now() - started;
            reasoning += d.reasoning_content;
          }
          if (d.content) {
            if (firstContentMs === null) firstContentMs = Date.now() - started;
            content += d.content;
          }
          if (p.usage) {
            usage = p.usage;
            if (p.usage.x_m365_content_origin) origin = p.usage.x_m365_content_origin;
          }
        }
      }
    }
  } catch (e) {
    errMessage = errMessage ?? String(e?.message || e);
  } finally {
    clearTimeout(timer);
  }

  return {
    model, httpStatus, origin,
    totalMs: Date.now() - started,
    firstReasoningMs, firstContentMs,
    reasoningChars: reasoning.length,
    contentChars: content.length,
    reasoning, content,
    usage,
    errType, errCode, errMessage,
  };
}

mkdirSync(dirname(OUT), { recursive: true });
const results = [];
log(`reasoning compare → ${BASE} | models=${MODELS.join(", ")} | prompts=${PROMPTS.length}`);

for (const model of MODELS) {
  for (const p of PROMPTS) {
    await sleep(DELAY_MS);
    const sessionId = `reason-${TS}-${model.replace(/[^a-z0-9]+/gi, "-")}-${p.id}`;
    const r = await streamTurn(model, p.text, sessionId);
    const ok = score(r.content, p.expect);
    results.push({ promptId: p.id, expect: p.expect, correct: ok, ...r });
    log(
      `${model} · ${p.id}: ${r.httpStatus} ${r.origin ?? "-"} ` +
      `reason=${r.reasoningChars}ch content=${r.contentChars}ch ` +
      `firstReason=${r.firstReasoningMs ?? "-"}ms total=${r.totalMs}ms correct=${ok}` +
      (r.errMessage ? ` ERR=${r.errMessage.slice(0, 120)}` : ""),
    );
  }
}

const summary = {
  tool: "proxy-reasoning-compare",
  baseUrl: BASE,
  generatedAt: new Date().toISOString(),
  models: MODELS,
  prompts: PROMPTS.map((p) => ({ id: p.id, expect: p.expect })),
  perModel: Object.fromEntries(
    MODELS.map((m) => {
      const rows = results.filter((r) => r.model === m);
      return [m, {
        turns: rows.length,
        correct: rows.filter((r) => r.correct).length,
        reasoningChars: rows.map((r) => r.reasoningChars),
        avgTotalMs: Math.round(rows.reduce((s, r) => s + r.totalMs, 0) / Math.max(1, rows.length)),
        emittedReasoning: rows.some((r) => r.reasoningChars > 0),
      }];
    }),
  ),
  results,
};

writeFileSync(OUT, JSON.stringify(summary, null, 2));
log("\n=== SUMMARY ===");
for (const [m, s] of Object.entries(summary.perModel)) {
  log(`${m}: correct=${s.correct}/${s.turns} reasoningChars=[${s.reasoningChars.join(",")}] avg=${s.avgTotalMs}ms emittedReasoning=${s.emittedReasoning}`);
}
log(`json: ${OUT}`);
