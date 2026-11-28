# The M365 Copilot API — field notes from reverse engineering

Microsoft 365 Copilot (the "BizChat" / "Office web" Copilot, **not** the public
Azure OpenAI API) has no documented developer API. It is a **SignalR-over-WebSocket**
service intended to be driven only by Microsoft's own first-party web/desktop clients.
This document records everything we learned wiring it up as an OpenAI-compatible
backend, so the next person (or agent) doesn't have to rediscover it.

Everything here is observed behaviour as of **June 2026**, against the
`substrate.office.com` Sydney backend. Microsoft can change any of it without notice.

> Source of truth in this repo: `packages/core/src/{auth,copilot,session,agent,schemas}.ts`.

---

## 0. TL;DR — the weird parts

If you read nothing else:

1. It's **SignalR over WebSocket** to `wss://substrate.office.com/m365Copilot/Chathub/{oid}@{tid}`, framed with `0x1E` record separators. **Not** HTTP, not OpenAI.
2. The **access token goes in the WebSocket URL query string** (`access_token=...`), not a header.
3. **Node's native `fetch`/`WebSocket` do not work** — you must use the `ws` npm package and send a real browser `Origin` + `User-Agent`, or the server refuses.
4. A **`Metrics` frame must be sent in the same WS payload** as the chat message, or the turn never starts.
5. The **model is selected by a `tone` string** (`magic`, `Gpt_5_4_Reasoning`, …), not a model ID.
6. Auth uses **MSAL PKCE with the `nativeclient` redirect**, which a real browser bounces to `/common/wrongplace` — you must scrape the auth code from the *navigation request*, not wait for the redirect to land.
7. **Tool calling is not native.** It only works reliably if you create a **Copilot Studio agent** and reference it per request; otherwise M365 ignores tool instructions and answers in prose / hallucinates.
8. M365 has a **"Disengaged" safety filter**: large or jailbreak-looking prompts get a `messageType:"Disengaged"` message with **empty content** — which is easy to mistake for rate limiting.

---

## 1. The endpoint

```
wss://substrate.office.com/m365Copilot/Chathub/{oid}@{tid}?{query}
```

- `{oid}` and `{tid}` are the **object id** and **tenant id** from the JWT (`oid`/`tid` claims). Decode the token to get them — see `decodeJwt()` in `copilot.ts`.
- The query string carries session identifiers, feature flags, **and the access token**:

| Param | Value / notes |
|---|---|
| `access_token` | The full Sydney JWT (see §2). Yes, in the URL. |
| `ConversationId` | A UUID you generate; reused across turns to keep server-side context. |
| `chatsessionid` / `clientrequestid` / `X-SessionId` | UUIDs (per-request and per-session). |
| `source` | `"officeweb"` (note: the literal value is double-quoted in the original client). |
| `product` | `Office` |
| `agentHost` | `Bizchat.FullScreen` |
| `licenseType` | `"Premium"` (defaults to `"Premium"`; previously hardcoded `"Starter"` which locked out Claude Opus and high-tier models with `InternalError`). Override with `M365_LICENSE_TYPE`. |
| `scenario` | `"OfficeWebPaidCopilot"` (defaults to `"OfficeWebPaidCopilot"`; previously `"OfficeWebIncludedCopilot"`). Override with `M365_SCENARIO`. |
| `isEdu` | `"true"` |
| `XRoutingParameterSessionKey` | `{oid}` from JWT claims. |
| `variants` | A long comma-separated list of feature flags (see `VARIANTS` in `copilot.ts`). |

---

## 2. Authentication

### Client and scopes
- **Client ID:** `c0ab8ce9-e9a0-42e7-b064-33d422df41f1` (a Microsoft first-party app id — *we did not register this*; it's the Office web Copilot client).
- **Authority:** `https://login.microsoftonline.com/common`
- **Redirect URI:** `https://login.microsoftonline.com/common/oauth2/nativeclient`
- **Chat scopes:**
  - `https://substrate.office.com/sydney/M365Chat.Read`
  - `https://substrate.office.com/sydney/sydney.readwrite`
- The resulting token has **audience `https://substrate.office.com/sydney`** and is ~3500 chars.
- **Agent management needs two more scopes** (separate silent/interactive acquisitions):
  - `https://api.powerplatform.com/.default` (Copilot Studio)
  - `https://api.bap.microsoft.com/.default` (environment discovery)

### Flow: MSAL PKCE
We use `@azure/msal-node` `PublicClientApplication` with PKCE. The token cache is persisted to `~/.config/opencode-m365/msal-cache.json` and refreshed silently when possible.

> **The cache is disposable (tested June 2026, `scripts/token-regen-probe.mjs`).** Delete `msal-cache.json` and the next `getToken()` self-heals: silent fails → automated browser login (stored creds + TOTP) → a fresh, working token in **~12s**, no human in the loop. The regenerated token is **functionally identical** — same `aud`/`appid`/`tid`/`oid`/scopes, only `iat`/`exp`/`uti` change. Point auth at a throwaway cache with `M365_CACHE_FILE` to test this without touching the real one.
>
> **Re-auth does NOT clear account throttling** — the fresh token carries the same `oid`, so it lands in the same account-keyed throttle bucket. Throttling is identity-level, not token-level.
>
> **Observed token scopes** (the Sydney token already carries these): `CopilotPlatform{Content.Process,Files.ReadWrite(All),Mail.Read(.Shared),Presence.Read(.All),Sites.Read.All,Teams.ReadWrite.All,User.Read,License...,ProtectionScopes...,DataLossPrevention...}` + `M365Chat.Read` + `sydney.readwrite`. So the auth we hold already has the entitlements behind Files/Mail/Sites/Teams/Presence — the foundation for any Graph "Work" grounding (hypotheses §8 H8.11).

### The `nativeclient` redirect gotcha (this one cost hours)
The `nativeclient` redirect URI is designed to be **intercepted by an embedded native host** (WebView2 etc.) *before the page loads*. A real browser instead follows the redirect one hop further and lands on **`https://login.microsoftonline.com/common/wrongplace`** ("This is not the right page"). So:

- `page.waitForURL("**/oauth2/nativeclient**")` **misses** the auth code — the `?code=` URL exists only transiently before the bounce.
- **Fix:** attach a `page.on("request")` listener and pull `code` out of the *navigation request* to `…/oauth2/nativeclient?code=…`. See `runBrowserLogin()` in `auth.ts`.

### Automated login quirks (Playwright)
- The converged AAD login page keeps **hidden duplicate `<input type=password>` nodes**; a naive `fill()` can target a stale hidden one and submit an empty password. Fill the **visible** `name=`-selected field and verify the value landed (`fillVerified()`).
- Field selectors: email `input[name="loginfmt"]`, password `input[name="passwd"]`, TOTP `input[name="otc"]`.
- On NixOS, Playwright's bundled `chrome-headless-shell` fails (`libglib-2.0.so.0`); point it at a system Chromium via `CHROMIUM_PATH` (`resolveChromiumPath()`).
- TOTP codes are single-use per 30s window — space retries past the window.
- **MFA-registration interrupt (tenant campaign).** After a *successful* password + TOTP submit, the tenant can insert a
  `pgid: "ConvergedProofUpRedirect"` interrupt at `…/common/SAS/ProcessAuth` — "Let's keep your account secure — We'll
  help you set up another way to verify it's you" (`sErrorCode: 50203`, `fIsRegistrationCampaignInterrupt: true`,
  `fIsFidoRegistrationCampaign: true`). No `?code=` ever fires, so the login hangs until the 45 s timeout and every
  caller sees "Timed out waiting for auth code". The page's buttons are **not** KMSI's `#idSIButton9`: the skip link is
  `#skipMfaRegistrationLink` (→ `…/common/resume?skipmfaregistration=1`) and the primary button is
  `#idSubmit_ProofUp_Redirect`. Check `iRemainingAttemptsToSkipMfaRegistration` — when it is `0` the user has to
  actually register the method; no automation can skip it, so a human has to clear it once.
- **Refresh tokens die on Conditional Access sign-in frequency.** `acquireTokenSilent` starts failing with
  `invalid_grant` / `subError: "token_expired"` and `AADSTS70043: The refresh token has expired or is invalid due to
  sign-in frequency checks by conditional access … maximum allowed lifetime for this request is 2592000` (30 days from
  the original interactive sign-in, not from the last silent refresh). Silent refresh then returns `null` forever; the
  only recovery is a fresh interactive login. `getTokenSilent()` swallows this error — reproduce it by calling
  `acquireTokenSilent` directly if the log only shows "Token refreshed silently" stopping.

---

## 3. Transport: SignalR over WebSocket

### Required headers
The `ws` client must send browser-like headers or the upgrade is rejected:
```
Origin: https://m365.cloud.microsoft
User-Agent: Mozilla/5.0 (… Firefox/148.0)
```
Node's built-in `WebSocket` doesn't let you set these the same way and **does not work** — use the `ws` npm package.

### Framing
SignalR JSON protocol. **Every frame is terminated by a `0x1E` (RS, record separator) byte.** A single WS message can contain multiple `0x1E`-separated frames; split on `0x1E` and parse each non-empty chunk.

### Handshake
On open, send:
```
{"protocol":"json","version":1}\x1E
```
The server replies with `{}` (empty handshake-OK) — sometimes as an empty object, sometimes the first parse just succeeds. After that, send the chat turn.

### Frame types (the `type` field)
| `type` | Meaning |
|---|---|
| `1` | **Invocation / update.** Server→client streaming updates use `target:"update"`. Client→server `Metrics` also uses type 1. |
| `2` | **Stream item** — emitted at the end with the final conversation item; we treat it as "close". |
| `3` | **Completion** — has an optional `error`. |
| `4` | **Invocation (no-result)** — this is what we **send** for the chat turn (`target:"chat"`). |
| `6` | **Ping** — reply with `{"type":6}\x1E` to keep alive. |
| `7` | **Close** — optional `error`. |

See `handleMsg()` in `session.ts` for the dispatch.

---

## 4. Sending a chat turn

You send **two frames in one `ws.send()`**: the chat invocation **and** a `Metrics` frame. Omitting the Metrics frame causes the turn to silently never produce output.

```
<chat invocation JSON>\x1E<metrics JSON>\x1E
```

### The chat invocation (`type: 4`, `target: "chat"`, `invocationId: "0"`)
Key fields inside `arguments[0]` (full shape in `session.ts::sendChat`):

| Field | Notes |
|---|---|
| `message.text` | The actual prompt string. |
| `message.author` | `"user"` |
| `tone` | **Selects the model** — see §5. |
| `source` | `"officeweb"` |
| `streamingMode` | `"ConciseWithPadding"` |
| `isStartOfSession` | `true` on the first turn of a conversation, `false` after. |
| `allowedMessageTypes` | A long allow-list (`Chat`, `Suggestion`, `Progress`, `EndOfRequest`, …). |
| `clientInfo` | `clientPlatform:"mcmcopilot-web"`, `clientAppName:"Office"`, etc. |
| `plugins` | `[{Id:"BingWebSearch",Source:"BuiltIn"}]` **when no agent**. |
| `threadLevelGptId` / `gpts` | Set **instead of** `plugins` when using a Copilot Studio agent (see §10). |
| `locationInfo` / `locale` | The original client sends a real timezone/locale; values seem cosmetic. |

`invocationId` is always `"0"` even across reconnects — each turn is a fresh WebSocket.

### The mandatory Metrics frame (`type: 1`, `target: "Metrics"`)
```json
{
  "arguments": [{ "Timestamps": {
    "ConnectionStart": "<iso>", "UserInputStart": "<iso>",
    "ConnectionEstablished": "<iso>", "UserInputSubmit": "<iso>"
  }}],
  "target": "Metrics",
  "type": 1
}
```
The timestamp values appear cosmetic, but the frame's **presence is required**.

---

## 5. Models are selected by `tone`, not model id

There is no `model` parameter. The `tone` string on the chat message picks the model/mode:

| Our model id | `tone` | Notes |
|---|---|---|
| `m365-copilot` / `auto` | `magic` (auto-routing) | default; routes GPT-5 class |
| `quick` | `Gpt_Quick` | |
| `think-deeper` | `Gpt_Reasoning` | |
| `claude-sonnet-5.5` / `sonnet-5.5` / `claude-sonnet` | `Claude_Sonnet` | Flagship Claude Sonnet (Sonnet 5.5 in UI) |
| `claude-sonnet-5` / `sonnet-5` | `Claude_Sonnet_5` | Claude Sonnet 5 (live-validated 2026-10 on DeepLeo) |
| `claude-sonnet-think-deeper` | `Claude_Sonnet_Reasoning` | Claude Sonnet 4.5 + reasoning |
| `claude-opus-5.5` / `opus-5.5` / `claude-opus` | `Claude_Opus` | Real Anthropic Claude Opus 4.8 (Sonnet/Opus 5.5 in UI; live-validated 2026-10 on DeepLeo with Premium/PaidCopilot handshake) |
| `gpt-5.6-think-deeper` / `gpt-5.6` | `Gpt_5_6_Reasoning` | GPT-5.6 Think deeper reasoning model |
| `gpt-5.6-quick` / `gpt-5.6-chat` | `Gpt_5_6_Chat` | GPT-5.6 Quick chat model (live-validated 2026-10) |
| `gpt-6-astra` | `Gpt_6_Astra` | live 2026-09-08; **2026-09-30:** self-IDs as GPT-5 chat, no reasoning trace, no GPT-6 tone exposed in the M365 UI — likely a GPT-5-class **chat** alias; **not** a reasoning upgrade (hypotheses §18). **DEAD 2026-11-28:** now hard-rejected (`502 Failed to invoke 'Chat'`, ~1.8 s / 0.3 s) — do not map `gpt-6` here. |
| `gpt-6` (generic reasoning) | `Gpt_6_Reasoning` | **Live 2026-11-28** (`DeepLeo`, n=2, holds thread context). Long documented as BotConnection-dead; that note is stale — Microsoft re-enabled it around the 6.2 Sol rollout. **Self-IDs as "GPT-5 chat model"** (the same self-ID the old `Gpt_6_Astra` gave) and emits **no reasoning trace** (0/10 turns), so it presents as a chat-behaviour alias rather than a deep-thinker. Quota is **separate** from 6.2 Sol (`gpt-6` answered while `gpt-6.2-sol` was returning `403 exhausted`) and, unlike 6.2, it is **uncapped**: 93 consecutive turns in one conversation with no exhaustion. |
| `gpt-6.2-sol` | `Gpt_62_Sol_Reasoning` | **Live 2026-11-28** (`DeepLeo`, n=2). Exact spelling: digits run together (`62`) and `_Reasoning` is mandatory — `Gpt_6_2_Sol_Reasoning`, `Gpt_62_Sol`, `Gpt_6_2_Sol`, `Gpt_6_2_Reasoning`, `Gpt_62_Sol_Chat` are all hard-rejected (no chat variant exists). This is the "GPT-6.2 Sol" entry in the web UI. |
| `gpt-6.1-sol` / `gpt-6.1-sol-reasoning` / `sol` | `Gpt_61_Sol_Reasoning` | GPT-6.1 Sol reasoning (2026-10). Limited/premium tone — same handshake-gated class as `Claude_Opus`; requires the `Premium`/`OfficeWebPaidCopilot` connection (proxy default). |
| `gpt-5.5` / `gpt-5.5-quick` | `Gpt_5_5_Chat` | current GPT generation |
| `gpt-5.5-think-deeper` | `Gpt_5_5_Reasoning` | **recommended for tool calling** (paired with fenced/shell routing) |
| `gpt-5.4` / `gpt-5.4-think-deeper` | `Gpt_5_4_Reasoning` | |
| `gpt-5.4-quick` | `Gpt_5_4_Quick` | |
| `gpt-5.3` / `gpt-5.3-quick` | `Gpt_5_3_Quick` | |
| `gpt-5.3-think-deeper` | `Gpt_5_3_Reasoning` | |
| `gpt-5.2` / `gpt-5.2-quick` | `Gpt_5_2_Quick` | |
| `gpt-5.2-think-deeper` | `Gpt_5_2_Reasoning` | |

Mapping lives in `MODEL_TONES` (`copilot.ts`). `*_Reasoning` tones take 10–30s.

**The server validates `tone` — and there are THREE outcomes, not two** (Aug 6 2026, §12.15). Probe a candidate tone agent-less and read `contentOrigin`:

| Outcome | Signal | Meaning |
|---|---|---|
| **Live** | content + `contentOrigin: "DeepLeo"`, seconds-to-30s | real, registered, serving — safe to map |
| **Rejected** | `type:3` error `Failed to invoke 'Chat'`, ~250-300ms | no such tone |
| **Registered but dead** | canned *"Sorry, I wasn't able to respond to that"* + `contentOrigin: "BotConnection"`, ~1.6s | route exists, serves nothing |

That third state is the trap: **"didn't error" is not sufficient to conclude a tone works.** `Gpt_6_Reasoning` sits there right now — accepted by the schema, but deflecting via `BotConnection` with canned apologies. Note that `Claude_Opus` was previously thought to be dead, but was discovered in October 2026 to be gated on the handshake: sending `licenseType: "Starter"` caused an upstream `InternalError` fallback to `BotConnection`, whereas updating the connection parameters to `licenseType: "Premium"` and `scenario: "OfficeWebPaidCopilot"` completely unlocked full **Claude Opus 4.8** on `DeepLeo`. Require `DeepLeo` before mapping anything.

GPT-6 follows the same pattern: `Gpt_6_Astra` is live (`DeepLeo`, correct answers), while `Gpt_6_Reasoning` is registered-but-dead (canned "wasn't able to respond" via `BotConnection`) and `Gpt_6_Chat` / `Gpt_6_Quick` / `Gpt_6_Astra_*` are rejected outright (2026-09-08). So the only working GPT-6 tone is `Gpt_6_Astra`.

> **Re-verified 2026-11-28 — the GPT-6 family rotated.** `Gpt_6_Astra` is now **hard-rejected**
> (`502 Failed to invoke 'Chat'`, deterministic and fast), while `Gpt_6_Reasoning` is **live**
> (`DeepLeo`, n=2, coherent follow-up on the same thread). `Gpt_5_6_Chat` — recorded above as
> registered-but-dead — is also **live** now. So the 2026-09-08 reading is stale for the current
> account: check `contentOrigin` before trusting any "dead tone" note. Separately, the new
> `Gpt_62_Sol_Reasoning` tone (GPT-6.2 Sol) is live and is the only spelling accepted for it.

Rejected on test: `Anthropic_Claude`, `Claude_Haiku`, `Claude_3_7_Sonnet`. Accepted-but-NOT-Claude: `Claude_Reasoning` (self-IDs as GPT-5 — don't use). New tones still appear by pattern (`Gpt_5_N_{Quick,Reasoning}`, `Claude_*`).

> ⚠️ **Declarative agent interaction with tones: Claude vs Reasoning Models.**
>
> 1. **Claude tones route to GPT-5 when an agent is attached:** With **no agent**, `Claude_Sonnet` reaches real Anthropic Claude. However, attaching the declarative agent (`threadLevelGptId`, §10) silently routes the turn to **GPT-5**. Thus, Claude tones are effective for plain chat, but requests with tools fall back to GPT. The proxy attaches the agent **only when the request carries tools** (`ModelSession.run(..., useAgent=hasTools)`), ensuring plain chat reaches Claude.
>
> 2. **Reasoning tones (`gpt-5.5-think-deeper`, `gpt-5.6-think-deeper`) are robust tool-callers:** When paired with fenced/shell-routing and delta turn `<tools>` re-injection, reasoning models excel at tool calling and driving multi-turn agent loops. The earlier June 2026 notes suggesting `DeepLeo` meta-analyzed prompts and refused tools applied only to the obsolete bare-JSON `{"tool":...}` format and few-shot wrappers. Under the current fenced/shell routing architecture, reasoning models consistently emit valid tool fences. In contrast, the default `m365-copilot` (magic) tone frequently confabulates and fails to call tools (~0% solve).
>
> 3. **Framing: enforce the assistant tone, not tool-calling.** Demanding the model *be* an agent that "has a shell and must call tools" is refusal-prone (`unresolved_tool_refusal` — the proxy's own agentic `baseline` framing is the trigger). The reliable framing addresses it as a **chat assistant that writes commands the user runs** ("You write the shell commands; I run them. Do not make any tool calls."). The ```bash fence is routed to the shell **mechanically** either way. Prefer `M365_ADVISOR_TONES`/`advisor` framing for refusal-prone tones. See hypotheses §18.


### Code interpreter — a real server-side Python sandbox

Enabling these `optionsSets` on the chat turn unlocks M365's actual Python execution environment (the engine behind the "Analyst" experience):

```
cwc_code_interpreter, cwc_code_interpreter_amsfix, cwc_code_interpreter_citation_fix,
code_interpreter_interactive_charts, code_interpreter_matplotlib_patching
```

…plus `GeneratedCode` (and `GenerateContentQuery`) in `allowedMessageTypes`. The model then **writes and runs real Python** and returns true results — verified with a SHA-256 oracle (a correct digest of a unique string is impossible to fake from memory; M365 emitted a `GeneratedCode` frame running `hashlib.sha256(...).hexdigest()` and returned the correct hash). `contentOrigin: DeepLeo`.

**The proxy does NOT enable this** (and never should). It was briefly wired onto the agent-less path, then removed (Oct 2026): the sandbox holds none of the caller's files, so the model treats fabricated sandbox results as ground truth and abandons the shell handoff ("you write the script, I run it and return the output"). Observed failure: Claude Opus self-executed in `/home/oai` + `/mnt/user-data`, hit file-not-found, then reported spurious success/blocked instead of emitting a script. Execution belongs to the harness. The flags are retained here and in `scripts/code-interpreter-probe.mjs` **for reference only** — the proxy sends `optionsSets` without them and omits `GeneratedCode` from `allowedMessageTypes`.

> The `optionsSets` array was previously sent **empty**. Live reference implementations (`kuchris/m365-copilot-openai-proxy`, Microsoft's own `PyRIT`) populate it richly — code interpreter, memory, custom-instructions, image input. See `docs/hypotheses.md` §8 for the full catalogue of flags still on the table.

> **Agent-less default (Oct 2026).** Dropping the flags is not sufficient: M365 appears to default the sandbox **ON whenever no agent is attached** — i.e. on the Claude (agent-less) path. There, the model reports the sandbox as the user's machine: `whoami` → `"oai"`, and after a failed path *"this is a sandboxed environment that doesn't have your files / no git repository found."* Because attaching the agent would route Claude to GPT-5, the mitigation is prompt-level — the Claude agent framing **denies any self sandbox** and makes a harness `<tool_output>` the only valid evidence. See [`prompt-engineering.md`](prompt-engineering.md) and `hypotheses.md` §23 F23a.

> **The native Claude tool surface — the real mechanism (Oct 2026).** The "sandbox" behaviour is not a confabulation: on the agent-less path M365 gives Claude **its own tool set**, separate from the harness's. Observed live (the model reported its own system-prompt tools): `bash_tool` (a **container** shell), `create_file`, `view`, `str_replace`, plus `image_gen`, `search_web`, `click`, the `office365_*` helpers, an Outlook compose tool, `present_files`, `record_memory`, and product-help. These run in Microsoft's remote sandbox as user **`oai`** (paths like `/mnt/data`) — none of the caller's files. The model invokes them with a native **Anthropic XML function-call block**:
>
> ```
> <anthropic_function_calls>
>   <invoke>
>     <tool_name>bash_tool</tool_name>
>     <parameters><command>whoami</command></parameters>
>   </invoke>
> </anthropic_function_calls>
> ```
>
> Microsoft's runtime intercepts that XML and dispatches to the named sandbox tool (`bash_tool` → `whoami` → `oai`). A non-registered name (e.g. `bash`) returns `NO CONTENT AVAILABLE` — it is *not* routed to the harness. **Only the proxy's fenced ```` ```bash ```` block reaches the harness** (the user's real machine). So the model faces **two competing tool surfaces** — Microsoft's XML/sandbox tools and the proxy's fenced calls — and the fix is prompt-level: the framing **names** Microsoft's tools *and* the XML format and directs the model to the fenced calls only. See [`prompt-engineering.md`](prompt-engineering.md), `hypotheses.md` §23 F23a.
>
> **The sandbox is unavoidable — do not deny it (2026-10-21).** The model can and does check the framing against its own tool list; a claim that it *has hands on the user's machine* is falsified by that check and is read as a prompt injection (`hypotheses.md` F46). State the relationship instead: the model drafts, the person runs, the result comes back. Name the native tools only to disqualify them ("they run elsewhere — wrong tool for this task"), never to forbid them or to assert they do not exist.

### Per-model daily allowances (measured 2026-11-28)

The premium models the web UI now leads with are **metered per day**, not unlimited. Measured by a
governed saturation run (`scripts/proxy-quota-saturation.mjs`: one growing conversation per model,
one-word replies, ~30 s/turn through the governor) plus a Sep 30 → Nov 27 log replay:

| Model (tone) | Daily cap | Evidence |
|---|---|---|
| `gpt-6.2-sol` (`Gpt_62_Sol_Reasoning`) | **38 messages** | live: 38 × `DeepLeo` `200`, then `403 model_exhausted` (conversation 41/600) |
| `claude-sonnet-5.5` (`Claude_Sonnet`) | **78 messages** | live: 78 × `DeepLeo`, then `403` (81/600). Log replay reproduces 71–83 on Nov 15/17/21 |
| `claude-opus-5.5` (`Claude_Opus`) | **39 messages** | live: 39 × `DeepLeo`, then `403` (42/600). Log replay: 35–41 |
| `claude-sonnet-5` (`Claude_Sonnet_5`) | **none observed** | 1,213–1,261 turns/day across multiple days; "exhausted" markers clear after the 1 h TTL |
| `gpt-5.6` (`Gpt_5_6_Reasoning`) | **none observed** | 1,336 turns in one day, 0 exhaustion in ~18.6 k turns |
| `gpt-6` (`Gpt_6_Reasoning`) | **unlimited** | 93 consecutive turns in one conversation, no exhaustion. Chat-behaviour alias (self-IDs as GPT-5 chat, emits no trace), but **not measurably faster**: queue-excluded wire latency matched `Gpt_5_6_Reasoning` (first token 0.2–0.8 s, completion 7–13 s median). |
| `gpt-6.1-sol` (`Gpt_61_Sol_Reasoning`) | ~40 suspected | sparse log totals (30–49/day, exhausted at 34 and 41) |

How the cap presents: the model simply returns **empty replies**; after the proxy's `MAX_RETRIES`
quick retries it marks the model exhausted and returns a non-retryable **`403 model_exhausted`**
(§ handler, F40). Nothing in the signal says "daily" — the timing does. Microsoft's UI copy for the
Claude case (F40) says *"Sonnet access used for today… You can use Sonnet again tomorrow."* Reset
granularity is unresolved (calendar day vs rolling 24 h); all observed resets are ≥ 2 days apart.

> **There is no Opus 5.0 tone.** `Claude_Opus` is the only Opus engine; the pre-5.5 generation was
> **Opus 4.8** under that same tone. A 2026-11-28 sweep of `Claude_Opus_5`, `Claude_Opus_5_Reasoning`,
> `Claude_Opus_48`, `Claude_Opus_4_8`, `Claude_Opus_Chat` and `Claude_Opus_5_5` hard-rejected **all six**
> (`502 Failed to invoke 'Chat'`), i.e. `Claude_Opus` was *upgraded in place* to 5.5 and took the cap
> with it. The unlimited Claude path is therefore **Sonnet 5** (`Claude_Sonnet_5`), not any Opus.

---

## 6. Receiving a response

Streaming arrives as **`type:1`, `target:"update"`** frames whose `arguments[]` contain one of:

### a) Delta update (incremental text)
```json
{ "writeAtCursor": "partial text", "streamingMode": "Delta" }
```
Concatenate `writeAtCursor` across deltas → the streamed answer.

### b) Message update (full snapshot)
```json
{ "messages": [{ "author": "bot", "text": "full text so far", ... }] }
```
**Only treat a bot message as content when `messageType` is absent.** Messages *with* a `messageType` are control/meta (see below). We keep whichever of (delta-accumulated) vs (message snapshot) text is longer.

> **Per-card addressing — the answer is streamed one CARD at a time (2026-10-20).**
> Each paragraph and each fenced code block is its own card. A card opens with a
> **cursor-addressed** `MessageUpdate` carrying that card's first bytes
> (`"text":"```"`, `"text":"```shell\nech"`) — `cursor.j` is
> `$['<messageId>'].adaptiveCards[0].body[0].text`, `cursor.p` is `-1` — and then
> continues with `writeAtCursor` deltas for that card. The snapshot is **the card's own
> text, not a snapshot of the whole answer**, so it must not be folded against the
> accumulated answer: a block card's first bytes are shorter than the prose that already
> streamed, and the naive fold discards exactly those bytes, losing the opener
> (`…prose.edit\npath: …`) or the opener *and* the head of the first line
> (`…verdict.o "=== PLAN`). Messages **without** a cursor are full-message snapshots and
> keep the fold path. A new card also starts a new block: the consumer must materialise
> the boundary (one newline) itself, because M365 does not send it. Repair in
> `session.ts` (`shouldAccumulateCard` / `advanceCard`); see `hypotheses.md` F45.

The final-state bot message (in either the last update frame or the `type:2` stream item) also carries:

| Field | What it is | Useful for |
|---|---|---|
| `scores: [{ component, score }]` | Per-message classifier scores. Known components: `BotOffense`, `dea_violation`. Values are tiny floats; `dea_violation` correlates with Disengaged firing. | Surface as `usage.x_m365_dea_score`. Lets clients back off before tripping the filter (empirically: clean tool calls ~1e-8, prose ~1e-6, jailbreak-framed ~1e-3, Disengaged > some threshold above 2e-3). |
| `offense` | `Unknown` / `None` / etc. | Coarser version of the score signal. |
| `turnCount` | Authoritative server-side turn count for this conversation. | Cross-check against our local counter. |
| `turnState` | `Completed` (only value observed). | Explicit "this turn is done" signal. |
| `contentOrigin` | `DeepLeo` (reasoning pipeline) / `officeweb` (user echo) / etc. | Tells which back-end answered without parsing text. |
| `gptIdentifiers[].compliantAgentName` | `3PDeclarativeAgent` when our Copilot Studio agent handled it. | Confirms the agent attachment took. |

### c) Throttling update
```json
{ "throttling": {
  "numUserMessagesInConversation": 3,
  "maxNumUserMessagesInConversation": 600,
  "numLongDocSummaryUserMessagesInConversation": 0
}}
```
See §7.

### Control messageTypes you'll see
`Disengaged` (see §9), `ReferencesListComplete`, `Progress`, `InternalSearchQuery`, `RenderCardRequest`, `EndOfRequest`, … — none of these carry the answer text.

### Message kinds

The wire interleaves five bot-message kinds; only one advances the answer. Classify by these discriminators — a bot frame with **no `messageType` and no `contentType`** is answer text:

| Message | Discriminator | Advance to answer? | Reasoning channel? |
|---|---|---|---|
| Answer text | `author:"bot"`, no `messageType`, no `contentType` | yes | no |
| Reasoning / CoT step | `addToChainOfThought:true` (`isPersisted:true`, `isExpanded:false`; carries `messageType:"Progress"`) | no | yes |
| Early-progress placeholder | `contentType:"EarlyProgress"` / `messageType:"Progress"` | no | no |
| Code-interpreter frame | `contentType:"Code"` (script in `hiddenText`; M365's own sandbox) | no | no |
| Disengaged refusal | `messageType:"Disengaged"` (see §9) | no | no |

The proxy's classifier (`session.ts`) routes `addToChainOfThought:true` to the reasoning channel and suppresses `EarlyProgress`/`Code` (UI fluff / M365's sandbox, unused by the harness). Source finding: `docs/plans/designs/002-streaming-prose-and-reasoning.md` §1/§5 (957 MB `WS recv` scan — 4,238 CoT / 5,903 EarlyProgress / 402 Code frames).

**Confirmed (Oct 2026)** by a one-turn `M365_DUMP_FRAMES=1` capture through the live proxy plus a re-scan of `debug.log` (4,265 CoT / 5,977 EarlyProgress / 402 Code frames):
- **CoT** frames carry `addToChainOfThought:true`, `isPersisted:true`, `isExpanded:false`, **and** `messageType:"Progress"`.
- **EarlyProgress** frames carry `contentType:"EarlyProgress"`, `messageType:"Progress"`, `isPersisted:false`, **and `addToChainOfThought:false`**.

So `messageType:"Progress"` is shared by CoT and EarlyProgress and is **not** a usable discriminator — `addToChainOfThought` is the reliable one. Note the answer stream may emit a **partial fence opener** (`"````"`) as its own snapshot; dedupe bot messages by `messageId`.

### End of turn
A `type:2` (stream item), `type:3` (completion), or `type:7` (close) ends the turn; we close the socket. Reply to `type:6` pings in the meantime.

### Cancelling a turn (the "Stop generating" button)
Captured from the real `m365.cloud.microsoft` client (June 2026, `scripts/cancel-frame-capture.mjs`): clicking **Stop generating** sends a single frame **on the same socket**, then the client closes it:
```
{"arguments":[{}],"invocationId":"1","target":"stop","type":1}\x1E
```
Notes:
- It's a normal **`type:1` invocation** with `target:"stop"` and **`invocationId:"1"`** (distinct from the chat invocation's `"0"`) — *not* a SignalR `CancelInvocation` (type 5) and *not* a bare socket close.
- The server **acks with a `type:3` completion** (no error) and replaces the in-progress bot message with the canned text **"You have stopped this conversation."** — the partial answer is discarded.
- **The cancelled user message still counts** against the 600-msg/conv quota, but its **context persists** server-side (a secret planted in a cancelled turn is recallable next turn). See `docs/hypotheses.md` F11.
- **Implemented (June 2026):** the proxy now propagates an HTTP-client disconnect as an `AbortSignal` (`completions.post.ts` → `handler` → `model.ts` → `session.ts`); on abort it sends this Stop frame and closes (`STOP_FRAME` in `session.ts`). Before this, every turn ran to a terminator before `ws.close()` and a caller's abort orphaned the generation.

### `type:2` stream item — the conversation summary

The final `type:2` frame carries the canonical state of the whole conversation in `item`:

| Field | Notes |
|---|---|
| `messages` | All messages (user + bot, with the final scores attached). |
| `throttling` | Authoritative quota state. |
| `result.{value, message, serviceVersion}` | `value: "Success"` + `message:` the final bot text + the M365 service build (e.g. `1.0.03443.34112`). |
| `turnState` | `Completed`. |
| `conversationExpiryTime` | ~30 days out — the conversation itself has a hard expiry. |
| `conversationTransferToken` | Base64. Decodes to `{"type":"FullConversation","conversationId":"..."}`. Mechanism unclear — possibly a handle for migrating a conversation across sessions/hosts; not yet investigated. |
| `firstNewMessageIndex` | Which message is "new" since the previous turn — could power smarter delta sends. |
| `telemetry.startTime`, `telemetry.userMessageRequestStartTime` | The latter is always null in our captures; might require a feature-flag flip. |

---

## 7. Throttling & quotas

- **600 user messages per conversation** (`maxNumUserMessagesInConversation`). This is the hard cap; it is **per `ConversationId`**, not per day.
- This is why we **reuse one conversation** across an agent session and send **only new messages** on follow-up turns (delta mode) — every `Please continue.` retry also counts against the 600.
- There is also opaque **account-level throttling** (rapid-fire requests can start returning empties). It recovers on its own.

### Account degradation: Thread-Rate (`PerScenarioThrottled`) vs Hourly Turn Volume (`PerUserThrottled`)

Microsoft enforces two distinct account-level rate limiting regimes, both keyed to the user's Microsoft Entra Object ID (`oid`):

1. **Thread-Rate Throttling (`PerScenarioThrottled`):**
   - **The Limit:** Tracks **threads / conversations started per unit time** (~15–20 new threads / 10 min, or bursts of >5 threads in <2 min).
   - **The Signature:** SignalR `type: 2` completion frames with `errorCode: "PerScenarioThrottled"` (or `value: "Throttled"`) and `item.turnState: "Failed"`.
   - **Recovery & Cooldown:** Full bucket recovery requires **30–35 minutes of absolute quiet**. The proxy arms a 30-minute (1800s) default cooldown (`M365_THROTTLE_COOLDOWN_SEC = 1800`).
   - **Mitigation:** The **New Session Stagger Queue** (`paceNewSessionStart`) gates fresh conversations (`turn === 0`) through a 15-second pacing queue (`M365_NEW_SESSION_SPACING_MS = 15000`), backed by a continuous token bucket (capacity 10, refill 1 token / 150s).

2. **Hourly Turn Volume Throttling (`PerUserThrottled`):**
   - **The Limit:** Tracks **total turns dispatched across the account** across all threads. **Observed (2026-10) as *account-wide and shared across models***: throttling Sonnet also rejected GPT-5.6 on an existing and a fresh conversation. The exact ceiling is **not pinned** — a gated campaign completed **151 turns (~120/hr) per model for 75 min with no throttle**, while a separate smoke tripped `PerUserThrottled` at **~140 account turns / rolling 60 min** (of which ~113 were the smoke's own requests and ~27 were unrelated account activity). Treat this as **a shared account allowance, not a proven identical per-model cost** and not a universal threshold. See `docs/hypotheses.md` F35. A follow-up **tool-enabled** campaign (F36) then sustained **130 and 135** turns/hr with no throttle; the local cap is currently deployed at **110**.
   - **The Signature:** SignalR `type: 2` completion frames with `errorCode: "PerUserThrottled"`.
   - **Recovery & Cooldown:** Full recovery needs **~62 min of absolute quiet** (F31 probe: 60m24s still 🔴, 62m09s 🟢). Probes during the window do **not** reset the timer (pure rolling leaky bucket), so probing is safe. The cooldown is an escalating probe ladder **20m → 40m → 65m** (`M365_USER_THROTTLE_PROBE_SEC = "1200,2400,3900"`, ceiling `M365_USER_THROTTLE_COOLDOWN_SEC = 3900`): each window's expiry is a probe opportunity (the next real client request), and a clean response resets to the first rung. *(The earlier flat 1200s/20m calibration was wrong and is corrected 2026-10-13 — it contradicted F31 and caused production re-trips 42–61 min after resumption.)*
   - **Contingency Note:** If the deployed cap (currently **110** turns/60m; code default) ever trips under strict serialization, upstream reasoning/thinking tokens (e.g. DeepLeo CoT generation) may factor into Microsoft's hidden account quota; do not raise it further without tool-enabled evidence. (125 and 135 both tripped under real tool-enabled load on 2026-10-11/12 — see F36.)
   - **Mitigation (LOCAL CONSERVATIVE POLICY, not an upstream value):** The **Two-Layer Turn Governor & Priority FIFO Gatekeeper** (`paceTurnVelocity`):
     - **Layer A — hard dual sliding-window log (exact caps):** Never more than **110** dispatches in any trailing **60 min** (`M365_SUSTAINED_MAX_TURNS = 110`, `M365_SUSTAINED_WINDOW_MS = 3600000`), and never more than **8** in any trailing **60 s** (`M365_BURST_MAX_TURNS = 8`, `M365_BURST_WINDOW_MS = 60000`). This is a **timestamp log**, not a counter: when a window is full the wait is the exact drain time until its oldest entry leaves — `next >= (L-th newest turn) + W`. Only the timestamp lookback is exact; the count is a lagging, uniform-arrival-only proxy (the same `count60` can imply wildly different safe intervals — 100 turns spread over the hour each exit soon → ~36 s/turn safe; 100 turns inside the last 5 min exit together in 55 min → ~5.5 min/turn required). The old 10-minute burst bucket (**35/10m**) is **removed**: the remote's measured burst ceiling is **~10–17/min** (≤9/min safely tolerated), so 35/10m (=3.5/min) was ~3–5× over-conservative and bit on long-horizon tasks; the 10m turn count is now **informational only**. See `docs/hypotheses.md` F37.
      - **Layer B — GCRA virtual schedule (lossless, smooth):** A **Generic Cell Rate Algorithm** paces turns against a persistent *theoretical-arrival-time* (`tat`): a dispatch is admissible when `now >= tat - τ`, with `τ = burstAllowance × intervalMs` (`M365_PACE_BURST_ALLOWANCE = 6`, `intervalMs = window/max = 3600/110 ≈ 32.7 s`). After each **real** dispatch, `tat = max(tat, dispatchTime) + intervalMs`. An idle gap is forgiven (the `max` snaps `tat` forward), but a sustained over-rate accumulates debt continuously — the schedule does **not** go dormant and is **not** bypassed at the cap. This replaced the F37 proportional-taper, which measured its debt from the window's *oldest* entry and therefore applied **zero** pacing after an idle gap while the account refilled above the sustainable rate — the root cause of the 2026-10-13 630.8 s stall (see `docs/hypotheses.md` F38). Steady-state rate = `window/max = 110/hr`; **zero wait** at or below it.
      - **Conservation law (lossless).** A rolling-window cap is a budget: any burst is repaid inside the same window. GCRA + the exact hard windows guarantee `≤110/60m` and `≤8/60s`; and for a self-throttling (synchronous) client every wait is bounded by `(burstAllowance+1) × intervalMs ≈ 229 s` (adversarial zero-think), with ≈89.5 s at the real 112/hr endpoint. The governor is **lossless** — it never returns HTTP 429. Under *concurrent* offered load persistently above 110/hr, per-request latency grows without bound (a conservation result, not an algorithm defect): cap concurrency at the source.
      - **Priority FIFO Serialization:** Replaces old barrier-based pacing with a serialized FIFO queue. When forcing retries occur (`attempt > 0`), turns are enqueued with `{ priority: true }`, jumping ahead of un-dispatched normal turns while preserving FIFO among retries. Priority affects ordering only — it cannot bypass the GCRA schedule or either hard window.
     - **Live Recalculation:** Every turn re-checks window timestamps live before release, eliminating thundering herd stampedes.
     - **Wire-Level Turn Spacing:** Enforces a minimum spacing of 1500ms between consecutive turn dispatches (`M365_MIN_TURN_SPACING_MS = 1500`) to prevent parallel packet bursts.

- **Local Circuit Breaker Shielding (`packages/core/src/auth-recovery.ts`):** Upon detecting either `PerScenarioThrottled` or `PerUserThrottled`, the proxy arms its circuit breaker. Subsequent requests are intercepted locally and return **`HTTP 429 Too Many Requests`** with a client-capped **`Retry-After: 60`** header (`M365_MAX_RETRY_AFTER_SEC = 60`). **Zero traffic is sent to Microsoft** during the cooldown, allowing the account to self-heal while standard OpenAI clients (OpenCode, Pi) loop cleanly.

**Operational implications.**
- Keep tasks inside persistent long threads wherever possible. Spawning 10 subagents consumes 10× more thread budget than sending 100 messages in a single continuous thread.
- If `HTTP 429` is returned with `Retry-After`, let the client sleep and auto-retry without killing the session.

**Monitoring before changing throughput (policy).**
Do **not** raise the local caps speculatively. The proxy already emits the raw signals on
`/api/metrics`: local queue delay (`turnQueue.depth`, `governor.*.currentDelayMs`,
`history[].maxPacingDelayMs`), achieved turn rate (`history[].turns`), retry/salvage pressure
(`quality.*`), and explicit upstream throttles (`circuitBreaker.reason`,
`totals.lifetimeThrottles`). Watch these — ideally separated by **model** and **agent attachment**
(tool-enabled vs agent-less) — and only investigate higher limits if the current pacing *materially
delays real work*. The next useful comparison uses the **actual tool-enabled production path**, not
another short acknowledgement-message campaign. The 2026-10 campaign (F35) deliberately did **not**
establish a maximum; do not raise the sustained cap toward the observed ~140/hr failure region on the
strength of it. (Per-model / per-agent breakdown is not yet exposed by `/api/metrics` — an
instrumentation gap to close before tuning.)

---

## 8. Conversations & sessions

- A "conversation" = a stable `ConversationId` (+ `X-SessionId`). M365 keeps **server-side context** for it.
- Each **turn opens a fresh WebSocket** (with `invocationId:"0"`), but reuses the same `ConversationId`/`sessionId`, so the server threads them together. `isStartOfSession:true` only on turn 0.
- Because the server remembers prior turns, follow-ups should send **only the new messages** (the delta), not the whole history. Re-sending the full history confuses it and burns quota. See `ModelSession`/`CopilotSession` and `SessionPool` (`handler.ts`).
- **Session Isolation & Fingerprinting (`SessionPool`):** The proxy resolves conversation states using explicit session headers (`x-session-id`, `x-conversation-id`, `x-opencode-session`, `body.user`) combined with SHA-256 fingerprints of `system prompt + first user message + tool definitions`. This isolates concurrent subagents and title generators cleanly.
- **Idle-TTL eviction (`MAX_IDLE_MS`, 30 min default; env `M365_SESSION_IDLE_TTL_SEC` in seconds):** a conversation idle for longer than the TTL is dropped, so its next request opens a **brand-new remote conversation** (fresh `ConversationId`, full-history replay, plus the new-session stagger). The reaper (`SessionPool.evictStale`) runs from `resolve()` **and** from `getSessionsSnapshot()` — i.e. the dashboard's `/api/metrics` poll every 2 s. Two guards make it safe for slow reasoning turns: (1) a conversation with an in-flight turn (`activeTurns > 0`, set by `beginTurn`/cleared by `endTurn` in `handleChatCompletion`) is **never** reaped, and (2) the countdown restarts when the turn **ends**, not when it starts — otherwise a 45-min turn would land its own follow-up on a fresh session.
- **Estimated Token Usage Metrics:** Character counts are mapped to estimated `prompt_tokens`, `completion_tokens`, and `total_tokens` (using ~3.8 chars/token ratio) so OpenAI client status bars and context window meters reflect real session usage.

---

## 9. The "Disengaged" filter

The single biggest gotcha for agentic use.

When M365 dislikes a prompt — **looks like a jailbreak / prompt injection**, or carries a heavy tool block — it returns a bot message:

> **Update (June 2026, F10):** *raw size alone does not trigger Disengaged.* 2M chars (~500k tokens) of benign filler never disengaged and never raised `dea_violation`. The trigger is **shape** (jailbreak framing, large *tool-block* count), not byte count. Read the "too large" lore below as "too large **and** tool-block-shaped." See `docs/hypotheses.md` F9/F10.

```json
{ "author": "bot", "messageType": "Disengaged",
  "hiddenText": "> Conversation disengaged", "offense": "None" }
```
…and **no answer text**. `offense` is usually `"None"`, so it's not a content-policy block per se — it's a "I'm not going to engage with this" refusal.

**Why it bites agents:** the response has empty content, which is indistinguishable from rate-limiting unless you specifically look for `messageType:"Disengaged"`. Our handler historically retried it as a rate limit (`Please continue.`), which just disengaged again and burned the 600 quota.

**What triggers it (observed):**
- Large injected tool blocks. Empirically: ~1 tool is fine; **~12 tools is borderline** (disengages once, recovers on retry); a full coding-agent toolset (~15+, e.g. opencode's) disengages **persistently**. (opencode's count has since dropped to 9 — see "Trimming a heavy harness" below.)
- Aggressive, jailbreak-shaped instructions: fake `<system>`/`<user>`/`<assistant>` turns, "output ONLY JSON", "STRICT RULES", "never describe your intent". These read as manipulation.

**Mitigations:**
- Keep the **toolset lean** (a handful of tools). Lean harnesses like [pi](https://pi.dev/) stay under the threshold; heavy ones trip it.
- Prefer a **Copilot Studio agent** (§10) whose tool-calling instructions live server-side, so the per-request prompt can be gentle instead of a wall of rules.
- Detect `Disengaged` explicitly and surface it rather than retrying blindly.

### Trimming a heavy harness: opencode

> **Scope:** contributed from outside; everything here is measured against **opencode
> 1.18.18**, not against M365. Whether the trimmed payload actually clears the Disengaged
> threshold is **not** verified — no live tenant was involved. Read it as "how to get a
> heavy harness under the limit", not as a new measurement of the limit.
>
> One number worth re-checking: opencode 1.18.18 offers **9** tools, not ~15 — the count
> has moved across releases. Nine is *below* the ~12 borderline stated above, so on tool
> count alone current opencode may no longer be the persistent-disengage case this
> section describes. What is unambiguous is the size and shape of the prompt around those
> tools (below); whether trimming it is still necessary is a live-tenant question we
> could not answer.

"Keep the toolset lean" is the right instruction, but opencode gives a plugin **no
supported way to follow it**. Measured against 1.18.18:

| Lever | What actually happens |
|---|---|
| `config.tools` from a plugin's `config` hook | Resolved into the config — `opencode debug config` shows it correctly — and then **ignored**. A config disabling eight tools still produced a request offering all nine. |
| `experimental.chat.system.transform` | Fires, accepts a replacement `system` array, and the request still carries the **original** prompt. |
| `agent.<name>.prompt` from the `config` hook | Ignored the same way. |

So the trim has to happen in whatever sits between opencode and this API — a proxy sees
the final OpenAI request and is the only place it reliably lands.

**Most of the payload is a catalogue of things the model cannot use.** On one agentic
turn the system message was 53,676 chars, of which **`<available_skills>` alone was
34,263 (64%)** — an inventory of every skill on the machine. Once the toolset is trimmed
there is no `skill` tool left to invoke any of them, so it is pure weight advertising
capabilities the model does not have. Dropping that block and the harness persona prose,
and cutting 9 offered tools to 4, took the same turn to **1,853 chars**.

Two traps for anyone else doing this:

- opencode injects `AGENTS.md` and global rules **as prose** inside the system message,
  under an `Instructions from: <path>` line — not in a structured block. A "keep only the
  `<tag>` blocks" rule silently deletes the user's own project rules.
- opencode 1.18.18 ships **`apply_patch`** as its editing tool where other versions ship
  `edit`/`write`. A name-based allowlist that covers only one of those leaves the model
  unable to edit files at all, with only the shell to fall back on.

---

## 10. Tool calling & Copilot Studio agents

M365 Copilot has **no native `tool_calls`**. We emulate it:

1. Format tools as Markdown fenced code blocks (`packages/core/src/fenced.ts`) using **Universal Advisor Framing** ("You write the shell commands; I run them and paste the real output back to you...").
2. The model emits single fenced code blocks (e.g. ```bash, ```read_file), eliminating JSON string-escaping friction and aligning with chat pretraining.
3. Parse the fences back into OpenAI `tool_calls`, routing shell blocks (`SHELL_LANGS`) directly to the harness's command executor (see [`docs/tool-calling.md`](tool-calling.md)).

> **Legacy JSON format retired:** The earlier JSON object format (`{"tool":"name","arguments":{…}}`) scored 0/5 on real agentic tasks due to string escaping friction and prompt-induced confabulation ([`docs/hypotheses.md` §9](hypotheses.md)). Tool calling is now exclusively fenced Markdown with shell-routing.

**The catch:** with prompt-injection alone, M365 **ignores the instructions and answers in prose, or hallucinates tool *results*.** The thing that actually makes it comply is a **server-side system prompt**, delivered via a **Copilot Studio agent**. The agent's instructions provide the anchor that prevents the model from defaulting to standard conversational chat.

### Model behaviour under tool calling (measurement traps)
Two behaviours of the chat-tuned model distort any naïve "is it tool-calling yet?" read:

- **It hallucinates success on *fakeable* tasks.** Asked to do something it can answer from
  its own knowledge (write fizzbuzz, count lines), the model emits a confident *"created and
  ran it"* prose claim with **zero tool calls** — it "knows" the answer, so it shortcuts the
  loop. It only reliably calls a tool when the task is **unfakeable** — when proceeding
  *requires* real file/command state it cannot guess (fix a bug it must read first, find a
  value in a file, edit an exact config). So a compliance scoreboard built on fakeable tasks
  flatters the model; weight the unfakeable ones (`needsTool` in `scripts/bench/tasks.mjs`).
  This is the §9 F-series "create-from-scratch still fakes it" gap.
- **The harness's own system prompt changes compliance.** The same model is *more* compliant
  under the bench's short, blunt system prompt than under pi's longer, polished assistant
  prompt — a strategy can score well on the bench and still confabulate turn-1 ("I can't
  access the files, please paste them") under real pi (§9 F14). Consequence: the bench picks
  the *direction*, but a win isn't real until a live **pi/openclaw** run confirms the model
  actually drives the loop end-to-end.

### Creating the agent (`agent.ts`)
1. **Discover the environment** via the BAP API:
   `GET https://api.bap.microsoft.com/providers/Microsoft.BusinessAppPlatform/environments/~default?api-version=2023-06-01`
   → `name` like `Default-<tenantGuid>`.
2. **Build the Power Platform host.** `envId` is the tenant GUID with dashes stripped. Power Platform splits it across **two DNS labels**: everything but the last two characters, then those two characters as a label of their own —

   ```
   default<envId[..-2]>.<envId[-2..]>.environment.api.powerplatform.com
   ```

   e.g. `…9a0eeaa273df` → `default…9a0eeaa273.df.environment.api.powerplatform.com`.

   **This was previously documented (and implemented) as a hardcoded `.df.` plus a "trim the last 2 characters" DNS quirk.** That is wrong, and it was invisible here because this tenant's env ID *ends in* `df` — so the trimmed candidate landed on the correct host by coincidence. Any tenant whose env ID ends in something else got two names that don't resolve, and provisioning failed outright. Measured (@FreemindTrader, [#8](https://github.com/cramt/m365-copilot-proxy/issues/8)): for an ID ending `df` the old and new forms hit the same host (200, byte-identical bot list); the full-length label `ENOTFOUND` either way. Implemented in `getEnvironmentUrl()`.
3. **Create a bot** via the Copilot Studio `minimalBots` API (`…/copilotstudio/minimalBots/api?api-version=2022-03-01-preview`), with the tool-calling instructions as the GPT component's `instructions` text.
4. **Publish** it → returns a `TitleId`.
5. The usable **agent id** is `T_{titleId}.{botId}.gpt.default`, cached in `~/.config/opencode-m365/agent-id.json`.

### Referencing the agent in a chat turn
Instead of `plugins`, set on the chat message:
```json
"threadLevelGptId": { "id": "<agentId>", "source": "MOS3" },
"gpts": [{ "id": "<agentId>", "source": "MOS3", "version": "1.0.0",
           "clientOverrides": { "capabilities": [], "deepResearchModels@odata.type": "Collection(String)" } }]
```

### Versioning the agent by instructions hash
The agent's instructions are **baked in at create time** and can't be cheaply updated in place (the update API needs a `changeToken` only returned by *create*). So instead of editing in place, the agent is **versioned by name**:

- Name = `m365-tool-agent-<hash>`, where `<hash>` = first 8 hex of `sha256(getAgentInstructions())`.
- `getOrCreateAgent()` computes the wanted name, looks for it via `listBots`, and **creates a fresh agent** if absent (instructions are baked into `createBot`). The local cache (`agent-id.json`) stores `instructionsHash`; a mismatch forces a rebuild.
- Stale `m365-tool-agent-*` bots are **never deleted** — we removed the cleanup pass entirely (multi-host safety, see below). A few orphaned lightweight bots per instruction change are harmless.
- Hosts sharing a tenant compute the **same name for the same instructions**, so they converge on one agent with no coordination.
- **Empirically verified:** Copilot Studio reflects the `displayName` we set → `shortBotName` **byte-for-byte** (hyphens, length, case all preserved), which is what makes name-based lookup reliable.

> ✅ Multi-host footgun (resolved by design): editing the instructions changes the hash, so a host on the new build creates a new agent — but it **never deletes the old one**, so hosts still running the old build keep working. (This is *why* there's no cleanup: the previous deletion pass would pull an in-use agent out from under another host mid-conversation.)

> ⚠️ **The deleted-agent trap (observed live, June 2026; now largely moot).** This was *caused* by the cleanup pass, which has since been **removed** — agents are never auto-deleted, so this trap can now only occur if a bot is deleted manually. Kept for diagnostics. A long-lived host (e.g. the systemd service) resolves its agent **once** at first request and keeps the id in memory for the whole process lifetime — `ModelSession.cachedAgentId` is only set when `=== undefined`, and `reset()` does **not** clear it. So a host **cannot self-heal**: once its agent is deleted from the tenant, every subsequent request keeps sending `threadLevelGptId` pointing at a **bot that no longer exists**, and M365 returns an **instant empty reply** (`hasContent=false`, `throttle=null`, ~0.7 s). Symptoms: plain chat hangs (old builds retried empties forever; see quirk #16), tool chat reports a bogus **"rate limited"**. Meanwhile the browser UI works fine because its session is independent of this agent/token state, and `getToken()` is healthy — which makes it look like a token/throttle problem when it is neither.
>
> **How to tell it apart:** an empty reply with `throttle: null` returning in well under a second is a dead/invalid agent, **not** throttling (real throttling carries `throttle.current >= throttle.max`). Confirm by listing tenant bots (`scripts/listbots-probe.mjs`) and checking the host's `agent-id.json` `botId` is still present.
>
> **Immediate fix:** restart the host (`systemctl restart m365-copilot-proxy`) — it re-resolves/recreates the agent at startup. **Avoid recurrence:** now automatic — agents are never auto-deleted, so an agent only disappears if someone deletes it by hand. **Durable code fix:** clear `cachedAgentId` on an empty reply (and in `reset()`) so the next `run()` re-resolves the agent and the host recovers without a restart.

### Agent types: declarative (`minimalBots`) vs Studio/Dataverse — and why you can't bind a model
A natural idea is "give each model its own agent with the right system prompt." **You can't, with our agent type.** Reverse-engineering the real Copilot Studio UI (drive it with Playwright, capture its network — see `scripts/studio-dig.mjs`) shows there are **two different species of agent**:

| | **Declarative agent (ours)** | **Studio / PVA bot** |
|---|---|---|
| Created via | `copilotstudio/minimalBots/api` | Dataverse + `powervirtualagents/bots/<id>/api/botcomponents` |
| Stored in | M365/MOS3 declarative-agent layer | **Dataverse** (`<org>.crm4.dynamics.com/api/data/v9.2/bots`) |
| Plugs into BizChat | ✅ (this is the whole point) | ❓ (untested) |
| Has a **model field** | ❌ none (only `aISettings.useModelKnowledge` + `gptCapabilities`) | likely (the Studio "model picker" targets these) |
| Shows in `bots` Dataverse table | ❌ (table is **empty** for us) | ✅ |

Evidence (`scripts/dataverse-bot-probe.mjs`, with a `<org>.crm4.dynamics.com/.default` token):
- `GET bots(<ourBotId>)` → **404, "Entity 'bot' Does Not Exist"**.
- Listing **all** Dataverse `bots` → **0 rows**. Our `minimalBots` agents simply aren't Dataverse bots.
- Copilot Studio *does* ship an agent-model feature — its ECS config (`ecs.office.com/config/v1/CopilotStudio`) exposes `displayModelPicker=true`, `AgentModelSelectionV2`, `isReasoningCardEnabled=true`, even `cuaAnthropicModels` with `modelHint: "sonnet4-6"/"opus4-6"`. But that picker operates on **full Studio/Dataverse bots**, which we neither have nor create.
- `msdyn_aimodels` exists but is **AI Builder** (invoice/receipt/sentiment/OCR models), unrelated to the Copilot chat LLM.

**Conclusion:** our declarative agent has **no model knob**. The model is *only* the BizChat chat-layer `tone` (§5). While declarative agents cannot bind a specific model on the server side, reasoning models (`gpt-5.5-think-deeper`, `gpt-5.6-think-deeper`) are robust, highly compliant tool-callers when paired with fenced/shell-routing and delta turn `<tools>` re-injection. The earlier June 2026 notes suggesting that the reasoning pipeline (`contentOrigin: "DeepLeo"`) meta-analyzed prompts and reasoned itself out of calling tools applied strictly to the legacy bare-JSON `{"tool":...}` format and few-shot wrappers. Under the current fenced/shell routing architecture, reasoning models naturally emit ```` ```bash ```` and other tool fences, making them the recommended engines for complex multi-turn coding loops.

**Open frontier:** create a *full* Studio/Dataverse PVA bot (which *can* bind a model) and test whether it's reachable over the same BizChat WS. Different APIs (Dataverse write + PVA `botcomponents` + a different publish path) and unknown BizChat compatibility — filed as the next experiment, not yet done.

---

## 11. Quirks cheat-sheet

| # | Gotcha | Where |
|---|---|---|
| 1 | Token goes in the **WS URL query**, not a header | `copilot.ts`/`session.ts` |
| 2 | Node native `fetch`/`WebSocket` fail; use `ws` + browser `Origin`/`User-Agent` | `session.ts` |
| 3 | Frames terminated by `0x1E` (RS); multiple per WS message | everywhere |
| 4 | **Metrics frame required** in the same send as the chat frame | `sendChat()` |
| 5 | Model chosen by `tone` string, not model id | `MODEL_TONES` |
| 6 | `nativeclient` redirect bounces to `/common/wrongplace`; scrape `code` from the request | `runBrowserLogin()` |
| 7 | Hidden duplicate password inputs on the AAD page | `fillVerified()` |
| 8 | `Disengaged` returns empty content (≠ rate limit) | §9 |
| 9 | Tool calling needs a Copilot Studio agent | §10 |
| 10 | Power Platform env host needs last-2-chars trimmed to resolve DNS | `getEnvironmentUrl()` |
| 11 | 600 messages **per conversation**; reuse + delta to conserve | §7/§8 |
| 12 | Only bot messages **without** `messageType` are real content | `handleMsg()` |
| 13 | **Reasoning models** (`gpt-5.5-think-deeper`, `gpt-5.6-think-deeper`) work robustly with the agent using fenced/shell routing and delta `<tools>` re-injection | §5/§10 |
| 14 | Our `minimalBots` agents are **not** Dataverse bots (that table is empty) and have **no model field** — can't bind a model | §10 |
| 15 | Agent is **versioned by name** (`m365-tool-agent-<sha256-prefix>`); editing instructions auto-provisions a new one (stale bots are preserved for multi-host safety) | §10 |
| 16 | `PerScenarioThrottled` is now parsed directly on `type: 2` completion frames; fast-fails with 429 and arms circuit breaker without retries | `handler.ts`/§7 |
| 17 | M365 invents `{"confidence":N}` / `{"final":"…"}` JSON and batches calls + premature `✅ SUCCESS`; proxy strips them + enforces one call/turn | `tools.ts`/`handler.ts` |
| 18 | **Deleted-agent trap:** a long-lived host caches its agent id for life (`reset()` won't clear it) and can't self-heal when its bot is cleaned up; dead agent → instant empty reply (`throttle:null`, ~0.7s) misread as "rate limited". Restart, or clear `cachedAgentId` on empty | `model.ts`/§10 |
| 19 | **Cancel** = send `{"type":1,"target":"stop","invocationId":"1","arguments":[{}]}` then close; server acks `type:3` and wipes the partial answer. Still costs 1/600; context persists. **Proxy now sends this on client-abort** | §6/F11 |
| 20 | **I/O is asymmetric:** input is retrieval-backed ≥500k tokens (benign size never Disengages); output soft-caps ~3k tokens by *concluding early*, not truncating — so big writes look complete but aren't. Proxy advertises 128k window + emits `finish_reason:"length"` near the cap | §6/F9/F10 |
| 21 | **The agent overrides Claude `tone` → GPT-5.** Non-GPT tones (e.g. Claude) only take effect with NO agent attached; with the agent they silently route to GPT. Proxy attaches the agent only for tool requests | §5/§10 |
| 22 | **`tone` is server-validated** (unknown → `type:3` error), so an accepted tone is real. `Claude_Sonnet` = real Claude Sonnet 4.5; `Gpt_5_5_*` current gen; `Claude_Reasoning` accepted but actually GPT | §5 |
| 23 | **Code interpreter is real:** `cwc_code_interpreter*` optionsSets + `GeneratedCode` msg type → genuine server-side Python execution. **Proxy does NOT enable it** — self-execution hijacks the shell handoff (wrong-machine transcripts) | §5 |
| 24 | **`optionsSets` was sent empty** — leaves code-interpreter/memory/custom-instructions/image off the table. Reference impls (PyRIT, kuchris) populate it | §5/hypotheses §8 |

---

## 12. Source map

| File | Responsibility |
|---|---|
| `packages/core/src/auth.ts` | MSAL PKCE, silent refresh, automated Playwright login, token-for-scope |
| `packages/core/src/copilot.ts` | One-shot WS chat, `decodeJwt`, `MODEL_TONES`, `VARIANTS` |
| `packages/core/src/session.ts` | Stateful `CopilotSession` (reconnect per turn, reuse ids), SignalR frame handling |
| `packages/core/src/model.ts` | `ModelSession` — auth + agent + conversation continuity, string-in/stream-out |
| `packages/core/src/agent.ts` | Copilot Studio agent create/publish, BAP env discovery |
| `packages/core/src/fenced.ts` | Fenced tool definitions, Universal Advisor Framing, shell-routing (`SHELL_LANGS`), opaque tool-body parsing (nested fences, heredocs, SEARCH/REPLACE) |
| `packages/core/src/classifier.ts` | Dual-Engine SLM turn classifier (remote OpenAI / local Gemma 4 E2B ONNX) evaluating refusals vs deliverables |
| `packages/core/src/auth-recovery.ts` | Degradation backoff & circuit breaker controller; distinct-conversation empty response tracking and pacing |
| `packages/core/src/schemas.ts` | Zod schemas for SignalR frames & JWT claims |
| `packages/core/src/tools.ts` | Tool definitions, clause-based refusal/confabulation NLP heuristics, parameter normalization |
| `packages/proxy-lib/src/handler.ts` | OpenAI ↔ M365 translation, `SessionPool`, priority FIFO pacing (`paceTurnVelocity`), stagger queue, shielding |
| `packages/proxy-lib/src/persistence.ts` | Atomic state persistence (`proxy-state.json`) for governor history, stagger queue tokens, and circuit breaker |
| `packages/proxy-lib/src/metrics.ts` | In-memory and persisted telemetry collector (turn quality, first-pass yield, pacing delay, session pool snapshots) |
| `packages/proxy-lib/src/dashboard-html.ts` | Embedded single-page HTML5/SVG observability console served at `/dashboard` with zero external CDN dependencies |

### Reverse-engineering probe scripts (`scripts/`, read-only)

| Script | What it digs |
|---|---|
| `listbots-probe.mjs` | Dumps `minimalBots` list — shows `displayName`→`shortBotName` round-trip, existing agents |
| `agent-model-probe.mjs` | Full `minimalBots` agent definition; hunts for a model field (there is none) |
| `studio-dig.mjs` | Logs into the real Copilot Studio UI (Playwright + TOTP) and **captures every API call** → revealed Dataverse + PVA + ECS layers |
| `dataverse-bot-probe.mjs` | Queries Dataverse (`<org>.crm4.dynamics.com`) directly — proved our agents aren't Dataverse bots |
| `proxy-verify.mjs` | End-to-end proxy check (`--agent --multiturn --manytools`) — reproduces disengagement, verifies the tool loop |
| `frame-dump-probe.mjs` | Sends one chat turn and dumps every field of every WS frame; flags token/usage-shaped keys/values. Hunts for hidden metrics. |
| `tool-compliance-experiment.mjs` | A/B harness over prompt variants × prompts. Scores tool-call compliance and Disengaged rate per variant. Burns ~30 messages. |
| `usage-endpoint-hunt.mjs` | Sweeps Sydney/Power Platform/BAP REST endpoints looking for token-usage / context-window data outside the WebSocket. |
| `variants-bisect.mjs` | Bisects the 40-flag `VARIANTS` query-string list to find which flag controls Disengaged / streaming routing. ~10 messages per target. |

Run unsandboxed with `CHROMIUM_PATH` set and `M365_NO_INTERACTIVE=1`. They reuse the stored MSAL cache / automated login. Output (screenshots, captured network) lands in `scripts/*-out/` (gitignored).

### Frame dumping at runtime (`M365_DUMP_FRAMES=1`)

When set, `CopilotSession` appends every WS frame (both `send` and `recv`,
both raw chat invocation and bot updates) to
`~/.config/opencode-m365/frames/<requestId>.ndjson`. Use this in production
to catch a regression mid-flight: ship the suspect NDJSON to a dev box and
diff against a known-good capture. Negligible overhead since the data is
already in memory.

---

*If a future reader finds any of this is now wrong: M365 Copilot is an undocumented,
first-party-only surface and Microsoft changes it freely. Re-capture a real session
from `m365.cloud.microsoft` (browser devtools → WS frames) and diff against the above.*
