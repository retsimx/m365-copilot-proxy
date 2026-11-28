#!/usr/bin/env node
// Proxy-routed tone probe.
//
// Sends one short non-streaming chat turn per candidate model through an
// OpenAI-compatible M365 Copilot proxy and records what the backend actually
// served. This is the *only* sanctioned tone-discovery channel: it never opens a
// raw SignalR turn, so proxy governance (hard 110/60m + 8/60s windows, GCRA
// pacing, 1.5s turn spacing, 15s new-conversation stagger) still applies.
//
// A tone is LIVE only when `usage.x_m365_content_origin === "DeepLeo"`.
//   DeepLeo        -> a real model answered (the winning signal)
//   BotConnection  -> tone is registered but dead: canned deflection, no model
//   HTTP != 200    -> tone rejected upstream ("Failed to invoke 'Chat'")
//
// Requests are strictly sequential. Each candidate reuses its own
// `x-session-id` so repeated probes of the same model stay in one thread
// instead of burning the new-conversation budget.
//
// Usage:
//   node scripts/proxy-tone-probe.mjs \
//     --model tone:Gpt_62_Sol_Reasoning --model tone:Gpt_62_Sol \
//     --model gpt-6 --model claude-sonnet-5.5 \
//     --delay 2000 --json .agents/results/tone-probe.json
//
//   node scripts/proxy-tone-probe.mjs --tone Gpt_62_Sol_Reasoning   # sugar for --model tone:...
//
// Flags:
//   --base-url <url>   proxy base URL        (default $M365_PROXY_URL || http://10.0.1.15:4141)
//   --model <id>       model id, repeatable  (required at least once)
//   --tone <raw>       raw tone, repeatable; sent as `tone:<raw>`
//   --delay <ms>       sequential pause between requests (default 2000)
//   --timeout <ms>     per-request timeout   (default 200000, > proxy pacing waits)
//   --max-tokens <n>   max_tokens            (default 24)
//   --prompt <text>    prompt for every turn (default "Reply with exactly one word: pong")
//   --session <id>     session-id prefix     (default tone-probe-<timestamp>)
//   --json <path>      write full results JSON here
//   --label <text>     free-form label stored in the JSON envelope
//   --fail-fast        stop after the first non-live (non-DeepLeo) result
//   --quiet            only print the final table + JSON summary
//
// Exit code: 0 if the probe ran (regardless of tone verdicts), 1 on usage/IO error.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const DEEPLEO = "DeepLeo";

function usage(msg) {
  if (msg) console.error(`error: ${msg}\n`);
  console.error(
    [
      "Usage: node scripts/proxy-tone-probe.mjs --model <id> [--model <id> ...] [options]",
      "",
      "  --base-url <url>   proxy base URL (default $M365_PROXY_URL || http://10.0.1.15:4141)",
      "  --model <id>       model id, repeatable",
      "  --tone <raw>       raw tone, repeatable (sent as tone:<raw>)",
      "  --delay <ms>       delay between requests (default 2000)",
      "  --timeout <ms>     per-request timeout (default 200000)",
      "  --max-tokens <n>   max_tokens (default 24)",
      "  --prompt <text>    prompt text",
      "  --session <id>     session-id prefix",
      "  --json <path>      write results JSON",
      "  --label <text>     envelope label",
      "  --fail-fast        stop after first non-DeepLeo result",
      "  --quiet            minimal console output",
    ].join("\n"),
  );
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {
    baseUrl: process.env.M365_PROXY_URL || "http://10.0.1.15:4141",
    models: [],
    delayMs: 2000,
    timeoutMs: 200_000,
    maxTokens: 24,
    prompt: "Reply with exactly one word: pong",
    sessionPrefix: null,
    jsonPath: null,
    label: null,
    failFast: false,
    quiet: false,
  };

  const takeValue = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) usage(`${flag} requires a value`);
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--base-url": opts.baseUrl = takeValue(i, a); i++; break;
      case "--model": opts.models.push(takeValue(i, a)); i++; break;
      case "--tone": opts.models.push(`tone:${takeValue(i, a)}`); i++; break;
      case "--delay": opts.delayMs = Number(takeValue(i, a)); i++; break;
      case "--timeout": opts.timeoutMs = Number(takeValue(i, a)); i++; break;
      case "--max-tokens": opts.maxTokens = Number(takeValue(i, a)); i++; break;
      case "--prompt": opts.prompt = takeValue(i, a); i++; break;
      case "--session": opts.sessionPrefix = takeValue(i, a); i++; break;
      case "--json": opts.jsonPath = takeValue(i, a); i++; break;
      case "--label": opts.label = takeValue(i, a); i++; break;
      case "--fail-fast": opts.failFast = true; break;
      case "--quiet": opts.quiet = true; break;
      case "-h": case "--help": usage(); break;
      default: usage(`unknown argument: ${a}`);
    }
  }

  if (opts.models.length === 0) usage("at least one --model or --tone is required");
  for (const k of ["delayMs", "timeoutMs", "maxTokens"]) {
    if (!Number.isFinite(opts[k]) || opts[k] < 0) usage(`invalid ${k}`);
  }
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, "");
  if (!opts.sessionPrefix) {
    opts.sessionPrefix = `tone-probe-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  }
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sessionIdFor(prefix, model) {
  // One thread per candidate: follow-up probes of the same model reuse the
  // conversation, so only the first request pays the 15s new-session stagger.
  const slug = model.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 60);
  return `${prefix}-${slug}`;
}

function firstChars(text, n = 120) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

async function probeOne(opts, model) {
  const url = `${opts.baseUrl}/v1/chat/completions`;
  const sessionId = sessionIdFor(opts.sessionPrefix, model);
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);

  const row = {
    model,
    tone: model.startsWith("tone:") ? model.slice(5) : null,
    sessionId,
    httpStatus: null,
    latencyMs: null,
    contentOrigin: null,
    content: "",
    finishReason: null,
    promptTokens: null,
    completionTokens: null,
    errorType: null,
    errorCode: null,
    errorMessage: null,
    verdict: null,
  };

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-session-id": sessionId,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: opts.prompt }],
        stream: false,
        max_tokens: opts.maxTokens,
      }),
      signal: controller.signal,
    });

    row.httpStatus = res.status;
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* non-JSON error page */ }

    row.latencyMs = Date.now() - started;

    if (body) {
      const choice = body.choices?.[0];
      row.content = firstChars(choice?.message?.content ?? "");
      row.finishReason = choice?.finish_reason ?? null;
      row.contentOrigin = body.usage?.x_m365_content_origin ?? null;
      row.promptTokens = body.usage?.prompt_tokens ?? null;
      row.completionTokens = body.usage?.completion_tokens ?? null;
      const err = body.error;
      if (err) {
        row.errorType = err.type ?? null;
        row.errorCode = err.code ?? null;
        row.errorMessage = firstChars(err.message ?? "", 200);
      }
    } else {
      row.errorMessage = firstChars(text, 200);
    }

    if (row.httpStatus !== 200) {
      row.verdict = row.errorType === "model_exhausted" ? "exhausted-403" : "rejected";
      if (row.httpStatus === 429) row.verdict = "throttled-429";
    } else if (row.contentOrigin === DEEPLEO) {
      row.verdict = "live";
    } else if (row.contentOrigin === "BotConnection") {
      row.verdict = "dead-botconnection";
    } else if (!row.content && !row.errorType) {
      row.verdict = "empty";
    } else if (row.errorType) {
      row.verdict = "error";
    } else {
      row.verdict = "live-other-origin";
    }
  } catch (err) {
    row.latencyMs = Date.now() - started;
    row.verdict = err?.name === "AbortError" ? "timeout" : "transport-error";
    row.errorMessage = firstChars(err?.message ?? String(err), 200);
  } finally {
    clearTimeout(timer);
  }

  return row;
}

function fmtRow(r) {
  const status = r.httpStatus ?? "ERR";
  const origin = r.contentOrigin ?? "-";
  const ms = r.latencyMs != null ? `${r.latencyMs}ms` : "?";
  const err = r.errorCode || r.errorType ? ` ${r.errorType ?? ""}/${r.errorCode ?? ""}` : "";
  return `${String(status).padEnd(3)} ${String(ms).padStart(7)}  origin=${String(origin).padEnd(13)} ${r.verdict.padEnd(18)} ${r.model}${err}\n      content="${r.content}"`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const envelope = {
    tool: "scripts/proxy-tone-probe.mjs",
    label: opts.label,
    baseUrl: opts.baseUrl,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    options: {
      delayMs: opts.delayMs,
      timeoutMs: opts.timeoutMs,
      maxTokens: opts.maxTokens,
      prompt: opts.prompt,
      sessionPrefix: opts.sessionPrefix,
      sequential: true,
    },
    deepLeoSignal: DEEPLEO,
    results: [],
  };

  if (!opts.quiet) {
    console.log(`[tone-probe] base=${opts.baseUrl} candidates=${opts.models.length} delay=${opts.delayMs}ms`);
  }

  for (let i = 0; i < opts.models.length; i++) {
    const model = opts.models[i];
    if (!opts.quiet) console.log(`\n[${i + 1}/${opts.models.length}] ${model}`);
    const row = await probeOne(opts, model);
    envelope.results.push(row);
    if (!opts.quiet) console.log(fmtRow(row));

    if (opts.failFast && row.verdict !== "live") break;
    if (i < opts.models.length - 1 && opts.delayMs > 0) await sleep(opts.delayMs);
  }

  envelope.finishedAt = new Date().toISOString();

  const summary = {
    live: envelope.results.filter((r) => r.verdict === "live").map((r) => r.model),
    notLive: envelope.results.filter((r) => r.verdict !== "live").map((r) => `${r.model}:${r.verdict}`),
  };

  console.log("\n=== SUMMARY ===");
  console.log(`live (DeepLeo): ${summary.live.length ? summary.live.join(", ") : "(none)"}`);
  console.log(`not live:       ${summary.notLive.length ? summary.notLive.join(", ") : "(none)"}`);

  if (opts.jsonPath) {
    const abs = resolve(opts.jsonPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `${JSON.stringify(envelope, null, 2)}\n`);
    console.log(`[tone-probe] wrote ${abs}`);
  }
}

main().catch((err) => {
  console.error(`[tone-probe] fatal: ${err?.stack ?? err}`);
  process.exit(1);
});
