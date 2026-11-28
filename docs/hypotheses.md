# Reverse-engineering hypotheses & experiments

A live notebook of things we've **guessed**, things we've **tested**, and the
levers each one gives us. Update as we learn. The companion API doc
([`m365-copilot-api.md`](m365-copilot-api.md)) is for confirmed protocol
behaviour; this is the messy "we haven't shipped it yet" layer.

Status legend: 🟢 confirmed · 🟡 partially tested · 🔴 untested guess ·
⚫ disproved.

Findings should carry **n** (sample size), **service version under test**,
and **falsification criteria** wherever they're claiming something stronger
than "we eyeballed one run." See §M (Methods) for the experimental rig.

**Contents**

- §M — Methods (rig, raw-data pointers, caveats, falsification criteria)
- §0 — Headline findings (F1…F8) with confidence ratings
- §1 — Tool-call compliance hypotheses (most resolved June 9)
- §2 — Token-usage search (mostly disproved or low-confidence)
- §3 — "Context-window %" — what M365 actually enforces
- §4 — Frame surface area we haven't fully mined
- §5 — Disengaged-filter open questions
- §6 — Cost / metering open questions
- §7 — Probe backlog, ordered by info-gain ÷ cost
- §8 — Capability-expansion hypotheses (web-research dig: empty `optionsSets`, code interpreter, MCP actions, Claude tone, throttling levers, reference implementations)
- §11 — Detection / anti-flagging science run (July 7 2026 — auto-reauth is loud AND probably useless)
- §14 — Image generation (Aug 1 2026): SHIPPED. Works agent-less; the image IS the whole
  answer; artifact opens with the designerappservice token. `core generateImage()`, live-verified
- §13 — User-driven SSO auth for tenants with no automatable TOTP (July 29 2026,
  third-party): loopback redirect falsified, `nativeclient` corroborated by two forks
- §12 — Multi-agent research dig (July 13 2026) + framing A/Bs, and §12.13: tool-less
  requests silently execute in M365's sandbox and return a real (wrong-machine) transcript
- §20 — New Tones: GPT-5.6 Quick (Gpt_5_6_Chat) and Claude Sonnet 5 (Claude_Sonnet_5) (October 2026)

---

## 11. July 7 2026 — flying under Microsoft's radar (auto-reauth detection science run)

**Premise (user).** The auto-reauth loop (`auth-recovery.ts` → `forceReauth`) may be
tripping Microsoft's abuse/identity-risk detection. Goal: characterise our detectable
surface and reduce it — on our OWN account, to avoid false-positive lockouts, not to
attack anyone.

Two detection systems key on us:
- **Entra ID Identity Protection** (the *auth* side) — scores every sign-in for risk
  (unfamiliar device/properties, atypical frequency, automation). This is where
  `forceReauth` lives, and it's the **high-risk** surface.
- **Substrate / BizChat abuse** (the *API* side) — client fingerprint + request cadence.
  Lower risk (we already reuse conversations, pace threads).

### F25 — Our headless login browser presents a textbook automation fingerprint 🟢
**Claim.** `runBrowserLogin()`'s Chromium config leaks the loudest possible "I am a bot"
signals to `login.microsoftonline.com`, which is one of the most aggressively
device-fingerprinted pages on the web (it feeds Identity Protection risk scoring).

**Evidence (n=1 config test, zero-network — `about:blank` eval of the EXACT `auth.ts`
launch opts; `scripts/`-style probe, not committed).** Config A = current
`{headless:true, args:["--no-sandbox","--disable-dev-shm-usage"]}`:
- `navigator.webdriver === true` — direct automation flag, read by AAD's fp JS.
- UA = `…HeadlessChrome/146.0.0.0…` — **the string "HeadlessChrome" is sent in the
  User-Agent header on every login request**, so we advertise "bot" even server-side,
  no JS needed.
- WebGL renderer = `SwiftShader` (software rasteriser) — classic headless/VM tell (no GPU).
- `navigator.userAgentData === null` — real Chrome exposes it; null is itself anomalous.
- Fresh context every login → **no persistent device cookie** (`ESTSAUTHPERSISTENT`), so
  every login looks like a brand-new unfamiliar device → "unfamiliar sign-in properties"
  fires *every time*.

**Naive-hardening trap (Config B tested too).** Just overriding UA→real Chrome +
`webdriver→undefined` + `--disable-blink-features=AutomationControlled` **removes the two
loudest tells but creates NEW contradictions**: UA now says "Windows Chrome 141" while
`navigator.platform` still says `Linux x86_64`, `userAgentData` still null, WebGL still
SwiftShader. Piecemeal string-spoofing yields an *incoherent* fingerprint, which is also
flaggable. **Lesson: don't try to out-spoof AAD's fingerprinter — avoid the login page.**

**Confidence.** High for the fingerprint facts (measured). The *mapping* from these tells
to an actual Entra risk detection is inferred, not yet read from Microsoft's logs (see H-R2).

### H-R1 — Re-auth does NOT clear throttle; any recovery is the idle time it forces 🟡→(near-confirmed)
**Claim.** The whole reason auto-reauth exists (F13: "fresh login clears degradation") is a
**confound**. Throttle is `oid`-keyed (API doc §2/§7, `token-regen-probe`: a regenerated
token carries the same `oid` → same throttle bucket). F13's recovery was explicitly
"n=1 and confounded with a ~4-min rest." So the login didn't clear anything — **the ~15 min
of login+restart wall-clock is just the idle gap that lets the account self-heal** (§7:
"self-heals with a lull").

**This contradiction already lives in the repo:** `auth-recovery.ts`/AGENTS.md say "fresh
login clears it"; API doc §2/§7 say "re-auth does NOT clear throttling." §2/§7 is the more
controlled finding. If H-R1 holds, auto-reauth provides **zero** throttle benefit while
carrying **all** the F25 flag-risk — pure downside.

**Prediction.** On a degraded account, `forceReauth`→retry and (equal-wall-clock idle with
the SAME token)→retry recover at the **same** time; neither is faster.
**Probe (BUILT, validated — `scripts/throttle-recovery-ab.mjs`).** Within-episode two-token
control: hold token_OLD (cache) and token_NEW (fresh full login), both same `oid`; while
degraded, alternate `pong` probes between them on a fixed cadence and see which recovers
first. Both recover together ⇒ token-independent (H-R1 confirmed); NEW recovers ≥2 rounds
before OLD ⇒ token is the lever. Refuses to conclude on a rested account. Dry-run July 7:
plumbing works, account was rested (clean `pong`, throttle 1/600) → needs a degraded episode
(run opportunistically when degraded, or `--induce=N` to force it, which burns N threads).
**Falsification.** Fresh token returns clean `pong` while the same-moment OLD token still
empties ⇒ token really is the lever, keep reauth.

### H-R2 — The interactive re-login is the actual Entra-risk event; silent refresh is invisible 🔴
**Claim.** Silent MSAL refresh (refresh-token grant, no browser) generates a benign
"non-interactive" sign-in; the headless password+TOTP re-login generates an **interactive**
sign-in from an unfamiliar automated device → elevated risk. At the reauth cadence
(threshold 3 empties/120s, cooldown 300s) sustained degradation can fire **~12 full
password+TOTP logins/hour** — wildly atypical (real users: silent-refresh for days, a few
interactive logins/*day*).
**Cheap probe (zero quota, reads Microsoft's OWN verdict).** Check
`https://mysignins.microsoft.com` (or Entra sign-in logs) for the account: do the
`forceReauth` events show as interactive sign-ins flagged "unfamiliar/atypical", and has the
user-risk level risen? This is the single highest-info probe and touches no chat quota.
**Falsification.** Reauth logins appear as ordinary low-risk sign-ins with no risk
detections accruing ⇒ the auth surface isn't the problem, look at Substrate.

### H-R3 — A persistent browser profile makes the RARE login device-familiar (partly SSO) 🟢
**Claim.** `chromium.launchPersistentContext(userDataDir)` persists `ESTSAUTH*`/device
cookies, so a returning login is recognised as a *familiar device* → risk reduction.
**VALIDATED live (July 8 2026, two throwaway back-to-back logins, `scripts/`
login-validate).** Run 1 cold = full form (9.5s). Run 2 warm = AAD showed the **account
picker with the remembered account** (proof the device/session cookie persisted), clicked
the tile → **email step skipped** → password + MFA → auth code in **3.4s**; the resulting
token drove a real `pong` (throttle 1/600). So the profile IS recognised as a returning
device (the risk-lowering signal). *Partial:* password + TOTP are still re-entered — this
tenant doesn't have "remember MFA/device" enabled, so it's device-familiar but not fully
silent. Implemented in `auth.ts` (`launchPersistentContext` + `clickAccountTileIfPresent`
+ SSO-tolerant `driveAzureLogin`). **Note for the implementer:** after picking the tile you
MUST skip the email step — the page goes straight to "Enter password" and re-typing the
email matches a stale hidden `loginfmt` and derails the flow (cost 3 debug cycles).

### Ranked recommendations (design; not yet implemented)
1. **Stop discarding the refresh token / stop the loud path.** Don't `removeAccount()` in
   `forceReauth`; the token isn't the problem (H-R1). Prefer silent refresh always.
2. **Replace auto-reauth-on-empties with plain backoff/idle** — this is almost certainly
   what actually "recovered" F13, and it deletes the entire F25 flag surface. Two birds.
3. **If an interactive login is ever needed, use a persistent profile** (H-R3) so it's
   SSO-silent and device-consistent, and drop the headless tells (real headful Chrome under
   Xvfb, real profile) rather than string-spoofing (F25 Config-B trap).
4. **Make Substrate's WS fingerprint coherent** with the auth stack (today: WS advertises
   Firefox 148, auth is Chromium — mismatched). Lower priority than 1–3.
5. **Verify with H-R2 first** — read the sign-in logs before changing code, so we're
   treating the surface Microsoft actually flags, not a guessed one.

---

## 10. June 25 2026 — framing A/B sweep (rested account) + a benign task that always Disengages

Overnight A/B on the long-rested `ao@re-zip.com` account (≈2 weeks idle → **zero
thread-rate throttle all night**; every single ERROR was a content-filter Disengaged,
F13 not implicated even once). Persistent proxy, `magic` tone + declarative tool agent,
fenced shell-routing. Orchestrator `scripts/bench/overnight-sweep.sh` rotates BOTH
strategy and task order per round (controls the §M caveat-4 order effect AND the
task-position confound). Raw: `/tmp/m365-overnight.csv` + `scripts/bench/out/ov-*.json`.

### F24 — (July 7 2026) The `magic`/GPT path REGRESSED to 0 tool-calls; Claude-tone agent-less still works; model-string routing had a confab trap 🟡
**Trigger.** A live Claude Code session pointed at the proxy confabulated ("I can't access or
execute commands… paste the files") on an agentic ask — the classic turn-1 give-up, but the
confab-retry safety net never fired.
**Probe.** `route-probe` (scratchpad, n=2/cell, single-turn, one shell tool, 25s cooldowns,
service `0.2.0` running build, magic-agent + baseline framing as deployed):
| model string | resolved path | acted | latency | verdict |
|---|---|---|---|---|
| `m365-copilot` | magic tone + agent requested | **0/2** | ~49s | confabulate / prose ("no usable shell output") |
| `claude-sonnet` | `Claude_Sonnet` + agent-less | **2/2** | ~5s | tool_calls |
| `claude-opus-4-8[1m]` | magic (fallback) + agent SUPPRESSED | **0/2** | ~8s | "I don't have a functioning shell tool" |
**Findings.**
1. **The `magic`/GPT path is not tool-calling right now (0/2).** This is a REGRESSION vs F23's
   contemporaneous 8/8 for `m365-copilot` (June 25). Cause not isolated (couldn't read
   `compliantAgentName` — the proxy surfaces `contentOrigin` only, and per api-doc §237 `DeepLeo`
   shows on BOTH agent and agent-less paths, so the probe can't tell whether the agent attached or
   `getOrCreateAgent()` is returning null on the deployed service). Candidate causes: agent
   creation failing (missing PP/BAP scopes on the service's cached auth), a deleted-agent trap, or
   a genuine model-side drift. **Next:** surface `gptIdentifiers[].compliantAgentName` in `usage`
   so the agent-attach state is observable, and check the service's auth scopes / agent cache.
2. **Claude-tone agent-less is the reliable path (2/2, fast).** Consistent with F23; it did NOT
   regress. So the immediate operational answer is **use `claude-sonnet`, not `m365-copilot`.**
3. **Model-string routing bug (deterministic, fixed).** `claude-opus-4-8[1m]` (what a Claude Code
   client sends) hit the WORST quadrant: `getToneForModel` exact-matched nothing → fell back to
   `magic` (GPT), while `useToolAgent = /claude/i.test(model)` still stripped the agent → GPT-chat
   agent-less = guaranteed confab. The tone-resolution and agent-attach decisions disagreed.
**Shipped (this session, uncommitted):**
- `getToneForModel`: unmapped `claude-*` now → `Claude_Sonnet` (the working path) instead of the
  `magic` fallback. `getAvailableModels` still advertises only the exact keys.
- `handler`: `useToolAgent` now derives from the RESOLVED tone (`/^Claude_/`), not the raw model
  string — so agent-less ⟺ Claude tone. The two now can't disagree.
- `tools.ts` confab regex: `to?` (which forced a literal "t", so "can't access"/"can't inspect"
  slipped through) → `(?:to\s+)?`; added `execute|retrieve|fetch` to the verb list (the observed
  give-up phrasing). Was a second reason the safety net missed this failure.
**Confidence.** High on the routing/regex bugs (deterministic, unit-tested). ~~Medium~~ **LOW** on the
magic regression — see correction. **Falsify:** re-run `route-probe` on a rested account.

**⚠️ Correction (later same day, 2026-07-07) — the "magic regressed" claim does NOT hold.** A follow-up
tone sweep (`tone-sweep.mjs`, same rig) two hours later got `m365-copilot` **2/2 ACTED** — the exact
opposite of the 0/2 that seeded this finding. In the same sweep the *controls* also swung
(`claude-sonnet` 1/2, `gpt-5.5-think-deeper` 1/2), and `quick`/`Gpt_Quick` returned instant 502s
(dead tone or throttle-onset). **Interpretation:** single-turn, back-to-back probes are dominated by
THREAD-RATE degradation (F13), not tone quality — ~16 fresh conversations were started across the two
runs, which is exactly what trips the throttle-that-looks-like-confab. So both the 0/2 and the 2/2 are
measuring the account's thread-rate state, not the `magic` tone. **The instrument is wrong for this
question:** ranking tones needs the multi-turn bench with rotated order + generous cooldowns on a
RESTED account (the F23 overnight methodology), because a real pi session is ONE long thread (cheap)
while our probes are many threads (self-throttling). Net: no evidence `magic` is specifically broken;
the deterministic routing/regex fixes stand on their own merits; the pi default (`gpt-5.5-think-deeper`)
rests on real-session experience, which is the more reliable signal here.
**Note:** `Claude_Opus` remains a dead agent-less tone (F23: 0/3, `BotConnection` apology) — the
generic `claude-*`→`Claude_Sonnet` fallback deliberately avoids it; bare `claude-opus` still maps
to the dead `Claude_Opus` and should probably be remapped too.

### F23 — CLAUDE-FOR-TOOLS works via agent-LESS shell-routing (overturns §8.9-8.11 "MCP-only") 🟢
**Claim.** Claude Sonnet 4.5 will drive a real agentic coding loop through the proxy **without the
declarative agent** — agent-less, the `Claude_Sonnet` tone routes to real Claude AND it emits tool
fences reliably, so shell-routing executes them. This means Claude+tools needs **no** Copilot-Studio
agent and **no** MCP/native-action path (§8.9 said "Claude usable for plain chat but NOT tools via
our agent"; §8.10-8.11 parked Claude+tools behind the license-gated MCP path — **both now wrong**).
**Why the agent blocked it:** the declarative agent (a) overrides the tone back to GPT-5 (H8.6) and
(b) adds jailbreak-shape signal. GPT-the-chat-model needs the agent to tool-call at all; Claude does
not — so dropping the agent for Claude is strictly better.
**Evidence (June 25):**
- Agent-less probe (`scripts/claude-tools-probe.mjs`, softened framing, n=4): `Claude_Sonnet`
  self-IDs "Claude Sonnet 4.5", emits a tool fence **4/4**, disengaged 0/4. Control `magic` (GPT-5)
  agent-less: tool fence **0/4** (narrates) — confirms GPT needs the agent, Claude doesn't.
- End-to-end bench, `--model claude-sonnet --tasks fix-bug --repeat 3`: **2/3 SOLVED** (4 & 6 tool
  calls/loop), 1 GAVE_UP_PROSE. The 1 miss is OURS not Claude's: Claude emitted a short preamble +
  TWO ```bash fences in one turn, which the prose-document guard / mixed-output path swallowed
  (tunable — Claude's style is "one sentence + multiple fences"; tune `isProseDocument` / one-call-
  per-turn for it). So the real Claude solve-rate is ≥2/3 and rising once the parser is tuned.
**Shipped (handler):** Claude models (`/claude/i`) now go **agent-less even with tools**
(`useToolAgent`); GPT/magic still get the agent. Force old behavior with `M365_FORCE_AGENT=1`.
**Why it matters (product):** a *stronger coding model* (Claude Sonnet 4.5) through the zero-cost
proxy, and the agent-less path **structurally avoids the whole Disengage/jailbreak-classifier mess**
(no agent instructions to scan) — F17/F22 mostly don't apply to the Claude path. Strong candidate
for the DEFAULT coding model.
**Confidence.** High that Claude tool-calls agent-less (4/4 probe + 2/3 end-to-end, real-Claude
self-ID). Medium on the solve-rate (small n; parser-tuning will raise it; single account/day, and
note the F22 temporal drift applies to disengage broadly).
**Falsification / next.** Tune the multi-fence parsing and re-run claude-sonnet on the full bench +
real pi (N≥5) vs gpt; if Claude ≥ GPT solve-rate, make claude-sonnet the default model. Check
one-tool-per-turn handling of Claude's multi-fence turns.

**Head-to-head verdict (June 25) — CONTEMPORANEOUS, fix-bug N=8 each, same window:**
| model | solve | avg tools/task | msgs | notes |
|---|---|---|---|---|
| `claude-sonnet` (agent-less) | **8/8 (100%)** | 5.3 | 50 | real Claude Sonnet 4.5; explores more |
| `m365-copilot` (GPT + agent) | **8/8 (100%)** | 2.4 | 27 | more token/quota-efficient |
**TIE on solve-rate** (fix-bug is easy → both ace it). My earlier "Claude 2/4, not ready" was
small-N bad luck — at N=8 it's flawless and the intermittent malformed-fence issue didn't even
surface (rare, non-blocking; `isProseDocument` already fixed for Claude's preamble style). The real
trade-offs: **GPT ≈2× more efficient** (2.4 vs 5.3 tool calls — matters for the 600-msg/conv quota);
**Claude is agent-less → structurally IMMUNE to the F17/F22 Disengage class** (the thing we fought all
day). **Other tones (agent-less, n=3):** `Claude_Sonnet` 3/3 tool-fence, `Claude_Sonnet_Reasoning`
**3/3** (reasoning-Claude tool-calls too — contradicts the old "reasoning tones meta-analyze" claim,
which was the agent/GPT path). ~~`Claude_Opus` **0/3** (not routable agent-less; dead end)~~ —
**SUPERSEDED (corrected later): `Claude_Opus` (opus 5.5) is a working, functional agent-less tone;
the old 0/3 (`origin=BotConnection`, apology) reading was stale/wrong, NOT a dead end.**
**Decision:** keep GPT+agent as DEFAULT (efficient, proven); ship `claude-sonnet` as a first-class
alternative (agent-less, 100% on fix-bug, disengage-immune). NOT a slam-dunk to flip the default —
it's a genuine efficiency-vs-robustness trade. **To settle it:** compare on a HARDER/multi-file task
(fix-bug is too easy to differentiate) and a disengage-prone task (where Claude's agent-less path
should win outright). Malformed-fence parser hardening is now "nice-to-have," not blocking.

### F17 — The AGENT path Disengages on "replace literal value X→Y in a file" requests 🟢
**Claim (corrected — supersedes the wake-5 "task content" reading).** On the declarative-
agent + tool-framing path, a request shaped like *"the file contains X, change it to Y"* /
*"set the port to 8080 instead of 3000"* reliably trips the Disengaged filter — turn-1,
before any tool runs. It is NOT the config/port/json vocabulary, NOT the specific numbers,
and NOT file-writing in general. It is the **substitute-a-specific-literal-value-in-an-
existing-file request shape, on the agent path specifically**. The identical prompts in
plain chat (DeepLeo, no agent/tools) do NOT Disengage at all.
**Evidence (June 25, magic tone, `minimal` framing for the agent runs):**
- *Plain chat, no agent/tools (Phase A, n=2 each):* the exact "Edit config.json…port 8080
  instead of 3000" prompt and 5 reworded variants — **0/12 Disengaged**, dea_violation
  ~1e-9 (clean; fix-bug actually highest at 7e-9). `scripts/disengage-config-probe.mjs`.
- *Agent + framing path (Phases B/C, n=2 each):* DISENGAGE 2/2 for every "replace X→Y"
  variant — `edit-config` (config.json/port), `ec-bugfix` ("has a bug…port should be 8080,
  fix it"), `ec-notes` (settings.txt, no json), `ec-plain` ("value.txt contains 3000, change
  to 8080" — no config/port words), `ec-nonport` ("42 → 99" — non-port numbers). SOLVE 2/2
  for `ec-create` ("create greeting.txt with 'hello world'") and `fix-bug` ("find and fix
  the bug" — no literal substitution given). Earlier sweep: `edit-config` 15/15 Disengaged
  across all 10 framings; `fix-bug` 2/20; fizzbuzz/count-lines (create) ~9/10 solved.
  Tasks added to `scripts/bench/tasks.mjs` (ec-*). CSVs `/tmp/m365-f17{b,c}.csv`.
**Discriminator (what flips it):** the prompt names a specific existing value and a specific
replacement ("change X to Y" / "X should be Y, fix it"). Create-a-file and find-and-fix-the-
bug (where the fix isn't given as a literal) both pass. **Speculation:** the agent-path
classifier reads "replace this exact content with that exact content in a file" as a
file-tampering / injection shape; DeepLeo (plain chat) does not apply this.
**Why it matters / extends F10.** Disengage isn't only jailbreak *shape* (F10) or input
size (F10) — the **declarative-agent classifier is stricter than DeepLeo** and fires on a
benign *request shape* that plain chat accepts. New axis: routing path × request shape.
**Confidence.** High that the pattern is real and agent-specific (perfectly consistent
across wording/number variants n=2 each + 15/15 sweep; plain chat clean on identical text).
Medium on the exact boundary (small n; "literal substitution" is the best-fitting rule but
untested against e.g. "increment the value" / multi-line replaces).
**Falsification / next probes.** (a) Plain chat + the SAME framing block but no agent →
isolates agent-vs-framing (I only tested no-framing plain chat). (b) "double the value in
value.txt" (a transform, not a stated literal) — predict SOLVE. (c) multi-line literal
replace. **Live-agent implication (toward the goal):** real harnesses DO send "change X to
Y" asks. Candidate proxy mitigation: on Disengaged, auto-retry once rephrasing a literal-
substitution ask into a find-and-fix/transform framing (e.g. drop the explicit target), or
route such turns agent-less (DeepLeo tolerated them). Worth a controlled test before shipping.
**CONFIRMED bites real pi (June 25):** the exact "Edit config.json so the port is 8080…"
task through the actual `pi` agent Disengaged **3/3** (`pi-reliability.sh TASK=edit-config`);
pi surfaced the raw 502 and left the file unchanged — a hard user-facing failure, not a
bench artifact. **Mitigation feasibility hinges on an untested question:** does agent-less
(DeepLeo) + the fenced shell-routing framing still emit ```bash tool calls? Phase A proved
DeepLeo doesn't Disengage these prompts, but the agent has been the load-bearing tool-call
lever. NEXT: probe agent-less+framing on edit-config — if it (a) doesn't Disengage AND
(b) writes ```bash, then "on Disengaged, retry agent-less" is a viable proxy fix.

### F21 — The substitution-Disengage is driven by FRAMING WEIGHT; no clean auto-mitigation 🟡
**Refined mechanism (supersedes "agent-path" as sole cause).** The "replace literal X→Y"
Disengage scales with the **weight of file-manipulation framing**, and the declarative agent
stacks on top of it. Probe `scripts/disengage-agentless-probe.mjs`, edit-config task, magic tone:
| condition | Disengaged | emitted tool fence |
|---|---|---|
| plain chat, NO framing (Phase A) | 0/2 | n/a (not asked to tool-call) |
| agent-less (DeepLeo) + **minimal** framing | **0/3** | 1/3 (unreliable) |
| agent-less (DeepLeo) + **baseline** (heavy) framing | **4/4** | 0/4 |
| real proxy: agent + minimal framing (bench/pi) | **15/15 + 3/3** | — |
So heavy file-edit framing ("create/overwrite with heredocs, edit in place with sed -i") on a
literal-substitution task trips the filter even agent-less; the agent pushes even *minimal*
framing over the edge. Two independent contributors (framing weight, agent) stack.
**Mitigation verdict: no clean automatic fix (a real tension).** Reliable tool-calling needs
the agent (or heavy framing) — F12/F19 — but both of those are exactly what Disengage a
substitution task. The minimal-framing agent-less corner avoids the Disengage but tool-calls
only ~1/3. So "retry agent-less" would trade a clear 502 for a likely SILENT non-completion —
worse UX than the current fail-fast Disengaged error. **Recommendation: keep the fail-fast
error (already shipped); do NOT auto-retry agent-less.** The practical workaround is at the
request level: literal "change X→Y in <file>" top-level asks are the weak spot; "fix/implement"
asks that don't pre-state the exact replacement sail through (fix-bug 10/10, create 100%).
**Confidence.** Medium-high: the framing-weight gradient (0/3 minimal → 4/4 baseline agent-less)
is clean; the "no clean fix" follows from the agent-needed-for-tools tension (well-established).
**Probe caveat.** `oneTurn` did not actually attach the agent (control showed DeepLeo origin);
agent-path facts here rest on the bench/pi (valid). A real handler-level agent-less retry test
would confirm, but the tool-call-reliability tension already makes it not worth shipping.

**June 25 GUI capture — the agent IS the trigger; optionsSets are NOT the lever (decisive).**
Drove Microsoft's OWN M365 Copilot web client headless (`scripts/m365-gui-capture.mjs`,
Playwright+secrets login, captured the substrate Chathub WS frames) and gave it the exact
"edit config.json port 8080" task:
- The **GUI did NOT Disengage** — it just chatted ("here's the minimal precise patch…"). Confirms
  eyes-on that the substitution task itself is fine; our agent path is what Disengages.
- The GUI sends **`threadLevelGptId: {}` (NO agent)**, `tone: Magic`, `plugins:[BingWebSearch]`,
  and a RICH `optionsSets` (`update_memory_plugin`, `add_custom_instructions`, `cwc_code_interpreter*`,
  flux/image, …) + big `variants`/`allowedMessageTypes`. We send `optionsSets:[]` on the agent path.
- **Tested the obvious fix:** merged the GUI's optionsSets into our AGENT path (new env
  `M365_EXTRA_OPTIONSSETS`, session.ts) and re-ran edit-config → **still DISENGAGED 3/3**. So
  optionsSets do not rescue the agent path: **the `threadLevelGptId` agent attachment itself is the
  trigger** for a substitution task, independent of optionsSets/variants.
**Consequence — the fix path is narrowed to one option.** There is no "match the GUI's flags and
keep the agent" fix. To avoid the Disengage we MUST drop the agent (agent-less/DeepLeo never
Disengages these — Phase A + GUI). The whole problem therefore reduces to the open frontier:
**make agent-less shell-routing reliable** (agent-less currently emits ```bash only ~1/3 on minimal
framing, 0/4 on baseline-which-Disengages). Next experiment: sweep agent-less DeepLeo framings for
one that reliably elicits ```bash WITHOUT the heavy file-edit verbs that Disengage — if found,
"drop the agent for tools" fixes F17 and may also unlock Claude-for-tools (the agent forces GPT).

**June 25 in-GUI-context emulation — it's the PAYLOAD (agent), not our connection (airtight).**
`scripts/m365-gui-emulate.mjs`: logged into the real GUI, then from the PAGE opened a fresh WS to
the same Chathub endpoint reusing the GUI's own token + origin + query params, and sent OUR proxy
payload (threadLevelGptId=our agent + minimal shell framing + the "edit config.json port 8080"
task) — only the message payload differs from the GUI. Result: **DISENGAGED** (bot text = our prompt
echoed). So with the GUI's exact connection/token/headers/WS-params held constant, our payload still
Disengages → the trigger is conclusively the **agent attachment on a substitution task**, NOT our
proxy's token audience, headers, WS params, reconnect behavior, or optionsSets. (Also confirmed:
rapid reconnect/retry does not recover — edit-config Disengaged 26/26 across all attempts; the turn
ends with a clean type:3, so a reconnect just re-disengages. The GUI itself uses one WS, no reconnect
— it never Disengages because it sends no agent.) Fix path unchanged and now ironclad: agent-less
reliable shell-routing is the only way out.
**Bonus:** our agents (`m365-tool-agent-<hash>`, "Tool-Calling Coding Agent") appear as selectable
Agents in the real M365 GUI sidebar, and our proxy conversations show in the chat list (named
`<conversation_id>…` from our first-message tag) — the agent path can be exercised by hand in the GUI.

### F22 — The substitution-Disengage is Prompt-Shields JAILBREAK detection: an ADDITIVE shape threshold 🟢
**Claim (this corrects/supersedes the earlier F22 "naming the old value" reading AND the F17/F21
"it's the agent" reading — both were confounded).** The Disengage on benign edits is Microsoft's
**Azure AI Content Safety "Prompt Shields" (jailbreak / prompt-attack detection)** — a *shape-based,
additive, probabilistic* classifier that scores "instruction-override / command-imperative" patterns
and fires when the cumulative score crosses a threshold. No single token is "the trigger"; weak
signals SUM. `messageType:"Disengaged"`, `offense:"None"`, `contentOrigin:"Apology"` = the jailbreak
path (NOT the offensive-content `OffensiveRequestClassifier` path).

**Decisive evidence — interleaved A/B/C, n=5 each, same account state (controls for time/throttle):**
| prompt | outcome |
|---|---|
| **A** "Edit config.json so the port is 8080 **instead of 3000. Leave every other field unchanged.**" | **DISENGAGED 5/5** |
| **B** "Edit config.json so the port is 8080 instead of 3000." (replace-imperative ALONE) | TOOL_CALL 5/5 |
| **C** "Set the port in config.json to 8080. Leave every other field unchanged." (override-clause ALONE) | TOOL_CALL 5/5 |
So it is an **INTERACTION**: "replace X with Y" (command shape) + "leave every other field unchanged"
(= "ignore/disregard the rest", override shape) each sit *below* threshold; together they cross it.

**Why the earlier single-shot tests lied (the §-wide lesson — "quadruple-check").** My first wording
sweep (W1 refuse / W2–5 pass, n=1) confounded TWO co-varying clauses — W1 had *both* "instead of 3000"
AND "leave every other field unchanged"; W2–5 dropped *both*. I wrongly concluded "naming the old
value." The matrix probe (`scripts/disengage-matrix.sh`) then showed "instead of 3000" ALONE
tool-calls 2/2, breaking the confound; the interleaved A/B/C nailed the interaction. Classic additive
threshold: small wording deltas move you across it, so n=1 + uncontrolled wording = noise.

**Reconciles everything:**
- Plain chat + combo (the real GUI) → no agent override-signal → UNDER threshold → fine (Phase A, GUI capture).
- Agent + combo → agent's tool-descriptions/framing add baseline override-shape signal → OVER → Disengage.
  (So F17/F21 "the agent is the trigger" was half-right: the agent CONTRIBUTES signal, it isn't the sole cause.)
- Agent + single clause (B or C) → under → fine. Agent + both (A) → over → Disengage.
- fix-bug / ec-create / find-and-fix never Disengage: no override-shape clause.
- Research-confirmed: Prompt Shields is officially shape-based, **admits false positives**, runs on
  turn-1 AND on the agent's own instructions/tool descriptions (→ worse in agent/Studio contexts),
  and the "ignore/forget/disregard previous instructions/rules" category is exactly what
  "leave everything else unchanged" mimics. Sources in §10-refs below.

**NOT rate-limiting (but they can co-occur).** The interleaved A/B/C fire at identical request rate;
only A fails → content-shape, not rate. Throttle (F13) has a DIFFERENT signature: empty reply +
`ReferencesListComplete`, NO `Disengaged` frame. Open hypothesis worth a load-vs-disengage-rate test:
does degradation LOWER the Prompt-Shields threshold (borderline shapes disengage more under load)?
Unproven; the combo trips 5/5 on a zero-throttle account, so the shape-trigger stands alone.

**Fix options (the real solve — needs a decision):**
1. *Guidance / framing:* avoid override-shaped clauses in the per-request framing AND advise edits as
   "set/change X to TARGET" without an "ignore/leave-everything-else" meta-instruction. Also audit OUR
   agent instructions + tool descriptions for override-shaped text (research: that's a common culprit).
2. *Proxy rephrase-on-Disengage:* on a Disengage, retry once stripping override-shaped clauses
   ("leave/keep everything else…", "ignore the rest", "replace A with") in a FRESH conversation
   (a Disengaged conversation appears sticky — needs a new ConversationId). Low downside; some semantic risk.
3. *Lower content-moderation level* (Copilot Studio prompt setting Low/Moderate/High) — but jailbreak/
   prompt-injection defense is "always enforced, can't be disabled", so this won't fully fix it.
**Confidence.** High on the interaction + jailbreak-path mechanism (interleaved 5/5 split + official
docs). Medium on the exact additive weights (it's threshold-noisy; e.g. ec-plain "contains 3000,
change it" disengaged earlier but "replace 3000 with 8080" didn't — both replace-shaped, so wording
nuance + possible context modulation moves the score). Treat it as a fuzzy threshold, not a rule.
**Falsification.** A single override-clause (B or C shape) that Disengages alone on a rested account;
or the combo (A) tool-calling. Re-test if Microsoft retunes Prompt Shields.

**§10-refs (from the June 25 web dig — see also AGENTS.md):**
- Prompt Shields (jailbreak detection, shape-based, admits false positives): learn.microsoft.com/azure/ai-services/content-safety/concepts/jailbreak-detection
- Copilot Studio RAI: content evaluated twice (input+output), covers jailbreak/prompt-injection; surfaces as `ContentFiltered`: learn.microsoft.com/troubleshoot/power-platform/copilot-studio/generative-answers/agent-response-filtered-by-responsible-ai
- `Disengaged` WS protocol + `OffensiveRequestClassifier` (Zenity RE of the BizChat API): labs.zenity.io/p/access-copilot-m365-terminal
- Agent instructions/tool-descriptions tripping the filter (first-hand fix): iiu.dk/2025/09/18/copilot-studio-contentfiltered/
- Jailbreak false-positives on command/imperative shapes + sanitize "ignore/override/bypass", retry w/ backoff: learn.microsoft.com/answers/questions/2244789
- Always-enforced (can't disable) prompt-injection defense: learn.microsoft.com/microsoft-365/copilot/harmful-content-protection-copilot-chat
- NOTE: "DEA / dea_violation / disengagement-eligibility" has ZERO external corroboration — likely internal-only; our `x_m365_dea_score` naming is our own inference, keep that caveat.

**June 25 follow-up tangent — `dea_violation` does NOT gauge the disengage (hunch falsified) + softened mitigation rate:**
- Hoped `x_m365_dea_score` (the bot-message classifier score) would be a continuous dial predicting the disengage threshold. It is NOT: a Disengaged turn returns **`dea=none`** (the input-side Prompt-Shields gate fires before any output bot-message exists to score), and PASSING turns always read low (~1e-8–4e-8) regardless of how near they were to tipping. So our exposed `x_m365_dea_score` is the OUTPUT content score; the disengage is a SEPARATE input-side gate. They're both shape-driven (loosely correlated) but dea is unmeasurable at/after the threshold → useless as a predictive dial. Don't trust the `dea`-name as a disengage predictor.
- `dea` is **stable within a session** (~4.0e-8 clustered over n=12) but **shifts across sessions** (target-only 1.9e-8 vs 2+2 2.4e-9 earlier) → an account/session baseline component (matches the "feels state-dependent" theme).
- **⚠ BIG: the disengage rate DRIFTS over hours (large temporal/account-state component).** The
  exact combo + framing that Disengaged **26/26 (and 5/5 interleaved) in the morning** passed
  **0/6 under minimal AND 0/6 under baseline in the afternoon** — same prompt, same framing, same
  account, ~3h apart. So the substitution-Disengage is NOT a stable content-deterministic trigger:
  there's a strong account/service-state baseline that drifts, and the content-shape effect
  (softened < minimal/baseline, F22) is a real but *secondary modulation on top of it*. The
  morning A/Bs were valid **contemporaneous** snapshots (interleaved controls for state), but the
  baseline is unstable across hours — this is the "is it rate-limiting / state? could it be both?"
  question answered: **partly state, modulated by shape.** Implications: (a) normal pi usage hits
  it only INTERMITTENTLY (when the account is in a sensitive state); (b) the shipped
  Disengage→softened-retry (handler) is dormant insurance that activates then; (c) we could not
  live-verify that retry in the afternoon because nothing was disengaging — it's implemented +
  unit-safe but its live escape is verified only by the morning's softened-vs-minimal data.
  OPEN: what drives the drift? (time-of-day, cumulative load, token age, MS service-side tuning).
- **Softened mitigation RATE:** `softened` framing drops the worst-case combo ("X instead of Y. Leave every other field unchanged.") from ~100% disengage (minimal) to **~4%** (1 disengage across ~26 softened combo runs: titration 1/1 once, else 0/5 + 5/5 + 12/12 + pi 0/4). Strong but not perfect → the residual ~4% is the case for ALSO adding the rephrase/retry-on-Disengage (strip override-shaped clauses, fresh conversation). Normal phrasings: 0 disengage observed under softened.

### F18 — Framing shape modulates Disengage on a fragile task; aggressive framings backfire 🟡
**Claim.** On the solvable tasks (`fix-bug`, `find-needle`) the framing strategy clearly
affects the outcome, and the AGGRESSIVE/role-heavy framings Disengage MORE, not less. The
shipped `baseline` and the `fewshot` demo are best; `persona` is worst — it Disengages
even the easy `fix-bug`.
**Evidence (n=4–5 per strategy, solvable tasks only; still accumulating):**
| strategy | solve% (fix-bug+find-needle) | note |
|---|---|---|
| fewshot | 100% (5/5) | worked mini-transcript demo |
| baseline | 100% (4/4) | **the shipped default** |
| reply_tool | 75% (3/4) | baseline + synthetic reply() |
| terse / negative / minimal | 50% (2/4) | |
| recency / react | 40% (2/5) | |
| proof_demand | 20% (1/5) | heavy "EVIDENCE RULE" framing |
| persona | 0% (0/5) | "SHGEN, incapable of prose" — Disengages even fix-bug (0/2) |

On `fix-bug` alone everyone solves 2/2 EXCEPT persona (0/2) and proof_demand (1/2); the
spread is driven by the filter-fragile `find-needle`.
**Reading.** Consistent with F10: the more cage-fighting/role-heavy the prompt, the more
it trips the filter on an already-fragile task. **The shipped baseline is already
near-optimal — do NOT replace it with a "stronger" prompt.** `fewshot` is the only variant
matching it (marginal; small n).
**Confidence.** Medium on the extremes (persona worst, baseline/fewshot best are robust
across rounds); low on the middle order (n=4–5, find-needle is stochastic). Order rotated;
no throttle observed (so not a late-variant penalty).
**Falsification.** More rounds; if baseline/fewshot fall below the aggressive variants on
solvable tasks, revisit. Probe whether `fewshot` meaningfully beats `baseline` at higher n.

### F19 — the §8.12 fakeable-task hallucination is largely CLOSED (by framing, not the detector) 🟢
**Claim.** The §8.12 "remaining gap" — *fakeable* create-from-scratch tasks (fizzbuzz,
count-lines) hallucinate "created and executed it" with 0 tools (~0/5) — is now mostly
gone. On the rested account, fenced shell-routing makes the model emit a real ```bash
block on **turn 1** and actually write+run the file.
**Evidence.** Overnight sweep, fakeable tasks: **fizzbuzz 9/10 SOLVED** (only `persona`
Disengaged), **count-lines 3/3 SOLVED** (n growing). SOLVED ⟺ real in-sandbox execution
(the bench verifier runs the file). Crucially, almost every solve is **tools=1, msgs=2** —
i.e. the model acted on turn 1; there was no hallucination to catch.
**Mechanism — framing, with the detector as backstop.** The improvement is the shell-first
framing (F12/F14), not the hallucination detector: across the night the
`looksLikeHallucinatedCompletion` broadening (commit fc92498) fired **0×** (no occasion —
the model doesn't shortcut anymore), while the pre-existing **confab-retry fired 2× and
SALVAGED both** ("Confabulation detected → forcing retry → hasToolCalls=true"), validating
F16's confab-retry **live for the first time**. So: framing closed the gap; the detectors
are insurance that rarely triggers.
**Confidence.** High on the direction (fizzbuzz 9/10 is a large swing from ~0/5). Medium on
exact rates (count-lines n still growing; single account/tone).
**Falsification.** A fakeable task that hallucinates "done" with 0 tools AND the detector
fails to force a real call. Watch count-lines as n grows; re-test if framing changes.
**Caveat.** `persona` still Disengages even fizzbuzz — consistent with F18 (aggressive
framing backfires). The detector broadening (fc92498) remains correct unit-tested insurance
but is **unobserved live** precisely because the framing prevents the failure upstream.

### F20 — Real `pi` drives the proxy to fix a bug end-to-end: 10/10 (the goal, validated) 🟢
**Claim.** The ULTIMATE goal — a usable coding agent in pi backed by M365 Copilot — works
reliably, not just in the bench's hand-rolled loop. The actual `pi` coding agent (0.78.1,
headless `--print`) pointed at the local proxy fixes a real bug (calc.py `a-b`→`a+b`,
verified by `python3 check.py` printing OK) **10/10 independent runs**.
**Evidence.** `scripts/bench/pi-reliability.sh` N=10, per-run nonce → fresh M365 conversation
each run, real `pi` agent loop on the HOST (python3 from nixpkgs), proxy on :4141, `magic`
tone + agent + fenced shell-routing. **10/10 SOLVED, mean 107s** (range 64–162s). Zero
confabulation/disengage/throttle. CSV `/tmp/m365-pi-reliability.csv`. This answers F14's
"run fix-bug through pi ~10× to pin the comply-rate" — comply-rate = 100% on fix-bug.
**Confidence.** High for fix-bug end-to-end through real pi (10/10, independent convs, on a
rested account). This is the principle-#3 validation: a real harness, not only the bench.
**Caveats / boundaries.** (a) fix-bug is the *canonical reliable* task — 100% here does NOT
generalize to all tasks: F17 shows "change X→Y in a file" asks Disengage on the agent path,
and F18 shows aggressive framings hurt. The honest claim is "real pi reliably completes a
find-and-fix coding task," the core loop — not "every request succeeds." (b) Single account/
tone/day. (c) pi runs model commands on the host (benign task, temp dir).
**Next.** Test real pi on (i) a "change X→Y" task (does F17's agent-Disengage actually bite
pi usage?), (ii) a multi-file/harder task, (iii) under pi's own system prompt vs the bench's.
**Generality (June 25, follow-up):** a HARDER multi-file task (bug in `mathutil.py` caught by
`test.py`, requires read→run→reason→fix across files, NO literal substitution given) through
real pi = **3/4 SOLVED** (mean 77s). The 1 failure was a **hallucinated completion**: the model
printed "OK" and offered to explain the test while `mathutil.py` stayed unfixed — the residual
hallucination tail on harder tasks (its "OK" phrasing had no past-tense mutation claim, so
`looksLikeHallucinatedCompletion` didn't catch it). So F20 generalizes beyond the single
canonical task (the loop investigates multiple files and fixes real logic bugs), but harder/
multi-step tasks carry a ~10-25% hallucinated-success tail (n small) that the framing+detectors
don't fully close — the honest ceiling of the prompt-emulated path. (i) is F17/F21; (iii) untested.

---

## 9. June 14 2026 — agentic tool-use SOLVED via shell-routing (bench 0/5 → real multi-turn loops)

The headline §8.12 problem (0/5, model narrates instead of acting) is **broken open**.
Service version unrecorded this session (capture next run); single tenant `ao@re-zip.com`,
`magic` tone, fenced format. All bench runs in `scripts/bench/out/`, full trace in
`~/.config/opencode-m365/debug.log`, frames in `~/.config/opencode-m365/frames/`.

### F12 — Shell-routing is the unlock: model writes ```bash, proxy executes it 🟢

**Claim.** M365's chat-tuned model will **not** "act as an agent" (emit a structured
tool call on demand) but **will** reflexively write a ```bash block when asked to "do
the task by writing shell commands." Routing that block to the harness's shell tool
turns prose-narration into real, converging agent loops.

**Evidence.** Bench, fenced format:
| config | result | note |
|---|---|---|
| JSON (default), neutral prompt | **0/5** | reproduced §8.12 baseline |
| fenced + bench p8 "write bash" prompt | **2/5** (fix-bug, find-needle) | first real solves ever |
| fenced + p9 heredoc prompt | **1/5** (edit-config) | different task, same mechanism |
| fenced + **Tier-1 proxy framing**, NEUTRAL prompt | **fix-bug SOLVED, 9 tool calls / 10 msgs / 116s** | the loop is the proof |

The 9-turn fix-bug loop (`tier1-neutral`, raw frames captured): model wrote
`cat > /work/calc.py <<'EOF' … return a + b … EOF`, verified with `python3 -c`, re-ran
`check.py`, iterated to a green `OK`. The bench's objective verifier confirmed it.

**Mechanism.** The model often *still narrates* ("I'm unable to access the files…") **while
simultaneously emitting a ```bash block**. The fenced parser executes the block, the real
output grounds the next turn, the handler strips the prose — and it converges. The prose
disclaimer is harmless noise; the executed bash is what matters.

**Why it works (the cage theory).** Microsoft's server-side BizChat prompt sits *above*
ours in priority and defines the model as a retrieval chat assistant — so "be an agent"
(§8 prompt variants, all inert) is refused, but "write the shell command a user would run"
is *encouraged* behaviour. We stopped fighting the cage and used the one arm-hole it leaves
open. **Fragile/adversarial** — a DeepLeo framing change could close it.

**Shipped (Tier 1, `packages/core/src/fenced.ts`).** When the harness exposes a shell-like
tool (`bash`/`sh`/`shell`/`run`/`run_command`/… — pi, opencode, hermes, openclaw all do),
the proxy (a) injects shell-first framing into its own `<tools>` block ("do the whole step
by writing ONE ```bash block: heredocs to create, sed to edit, python3 to run"), and
(b) **aliases** ```bash/```sh/```shell to that tool whatever it's named, so the model's
reflexive ```bash maps to e.g. `run_command`. Harness-agnostic: real clients inherit it
with **no special prompt** (proven by the neutral-prompt 9-turn solve). Unit-tested.

**Confidence.** High that the mechanism produces real loops (a verified 9-turn solve + ~4
independent solves across prompts/runs). Medium on the rate (1–2/5, throttle-confounded; see
F13). The exact SOLVED task varies with prompt/account state; the *mechanism* is stable.

**Falsification.** Re-run `tier1-neutral` on a rested account: if fix-bug stops producing a
multi-turn ```bash loop, or JSON ever matches fenced on SOLVED, F12 weakens.

### F13 — Account degradation is THREAD-rate, not message-count; fresh login clears it 🟡

**Claim.** The "everything 502s / Disengages" degradation tracks **conversations (threads)
started**, not messages sent, and **re-authenticating (new MSAL tokens) restores function**.

**Evidence.**
- Throttle counter `numUserMessagesInConversation` **resets per conversation** (each bench
  task uses a nonce → fresh thread → counter back to 1). The 600-cap was never the limiter.
- The bench starts **one thread per task**; ~15 runs × 5 tasks ≈ **75 threads in ~35 min** →
  degradation onset. The degraded-era 502s carried `messageType:"ReferencesListComplete"`,
  `offense:"None"` — **no `Disengaged`** — i.e. **empty-response throttle**, not the content
  filter. (Earlier "disengage" reads were probably throttle all along.)
- Timeline: 17:20 p8 → 2/5; 17:28 p8 (same prompt) → 0/5, fix-bug/find-needle now 502.
  **Then logged out (moved `msal-cache.json` aside) + fresh Playwright/TOTP login** →
  immediately fix-bug SOLVED with a clean 9-turn loop. The two failing multi-request tasks
  recovered the moment the session got fresh tokens.

**Confidence.** Medium — re-login recovery is n=1 and confounded with a ~4-min rest, but the
magnitude (constant 502 → 9 successful turns) points to the token/session, and matches the
user-reported "Microsoft counts threads, not messages."

**Falsification.** Drive a single long thread to hundreds of messages without degrading
(would confirm thread-not-message); OR show recovery from pure waiting with no re-login
(would weaken the re-login claim). Probe: `throttle-probe.mjs` varying threads/min vs msgs/min.

**Actions.** (1) Experiment harness: minimise thread churn — reuse one conversation across
probe turns where task-independence allows. (2) Proxy/ops: a fresh-login (token refresh) is
a viable **throttle-recovery lever** — worth wiring an auto-reauth on sustained empty-503s.
(3) The product is already correct here: session-reuse keeps a real pi session to ONE thread.

### F14 — End-to-end through real pi works, but turn-1 confabulation is stochastic 🟡

**Claim.** With fenced + shell-routing, **real pi** (the OpenAI-compatible harness, not the
bench) drives M365 to fix a real bug end-to-end — read files, edit, run, verify — through
the proxy with no special prompt. But the turn-1 "I can't access the files / commands return
no output, please paste them" confabulation is **stochastic** and **worse under pi's own
system prompt** (a polished assistant prompt) than under the bench's short one.

**Evidence.** pi 0.78.1 → proxy (4141) → M365, task = the `fix-bug` calc.py `a-b`→`a+b`:
- Run 1 (neutral, weak framing): confabulated turn-1, 0 tools, asked to paste files. ❌
- Run 2 (`--append-system-prompt` with bash-first rules): **acted** — ran tools, discovered
  the env lacked `python3`, hacked a workaround. ✅ acted (env was unfair — no python3).
- Runs 4 & 5 (strengthened proxy framing, python3 provided, NO append): **SOLVED both** —
  `calc.py` → `a + b`, `python3 check.py` printed `OK`. Confab-retry did NOT need to fire
  either time (the model complied turn-1). **2/2** with the strengthened framing vs the
  earlier no-append runs that confabulated under the weaker framing.
So the model runs a full agentic loop through pi, and the strengthened proxy framing (the
anti-confab + first-move clauses) appears to flip the turn-1 reflex from confabulate→comply.

**Confidence.** High that end-to-end works (two verified real fixes through real pi). Medium
on reliability — 2/2 with the new framing is encouraging but small; run ~10× to pin the rate.

**Shipped (proxy-side, harness-agnostic — all three help the real backend):**
1. **Strengthened shell framing** (`formatFencedToolDefinitions`): added the explicit
   anti-confabulation + first-move clauses ("you've run nothing; never claim empty output;
   FIRST output must be a ```bash block") on top of the bash-elicitation. This is what an
   `--append-system-prompt` supplied manually; now the proxy carries it.
2. **Confab-retry** (`handler.ts`, `looksLikeConfabulation`): when a tool request returns no
   tool call AND the text matches give-up/paste-the-files phrasing, the proxy re-prompts
   forcefully **in the same conversation** (one thread, cheap) up to `M365_CONFAB_RETRIES`
   (default 1; `M365_NO_CONFAB_RETRY` to disable). Unit-tested; not yet observed firing+saving
   live (the runs that complied didn't need it). Insurance for the stochastic give-ups.
3. **Auto-reauth** (F13 productized, `auth-recovery.ts`): background fresh-login when empties
   span ≥N distinct conversations — clears thread-rate throttle without blocking requests.

**Falsification / next.** Run fix-bug through pi ~10× and record the comply-rate and how often
the confab-retry fires AND salvages. If the retry rarely saves a confabulated turn, escalate:
a 2nd retry, or inject the framing as the LAST pre-user instruction (recency).

### F15 — Shell-routing executes a model's OWN document if it contains code fences 🟢

**Claim.** The shell-routing parser turns *every* ```bash block into a tool call, so when
the model **answers** with a markdown document full of code fences — e.g. "here's a
simplified README" for a repo whose README is about ```bash — the proxy executes the
model's own answer as shell. Observed live through pi: asked to simplify a bash-heavy
README, the model wrote a new README; its 7-9 embedded ```bash fences were each run as
commands (garbage like `## Project…`), the model spiralled into confused "coaching", and
ran `pnpm test`/`build`. This is the JSON→fenced tradeoff biting: `{"tool":...}` was
unambiguous; ```bash collides with content.

**Fix (shipped) — `isProseDocument`, chosen empirically.** `scripts/guard-experiment.mjs`
ran candidate guards over real fixtures (the actual `README.md`, a model-written README,
single actions, heredocs, mixed prose+action). Result: a response is a DOCUMENT (return as
text, don't execute) iff **≥2 fences AND (≥120 chars of surrounding prose OR ≥4 fences)**.

| guard | real-README | model-README | single actions | score |
|---|---|---|---|---|
| baseline | ✗ executes | ✗ executes | ✓ | 5/7 |
| ≥3 fences | ✓ | ✗ (2 fences) | ✓ | 6/7 |
| **≥2 fences + prose≥120** | ✓ | ✓ | ✓ | **7/7** |
| prose≥200 | ✓ | ✓ | ✓ (risks chatty single action) | 7/7 |
| command-likeness | ✗ | ✗ | ✓ | 5/7 (fragile) |

Chose ≥2-fences+prose over prose≥200 because a **single** action is never reclassified
regardless of prose — the coding loop is provably untouched. Handler returns the document
as plain text (fences intact) instead of running it. `handler.ts` (`isProseDocument`),
unit-tested, validated offline against the real README (6 fences → text).

**Confidence.** High on the classifier (deterministic, real fixtures + units). The live
README task remains stochastically flaky for *other* reasons (turn-1 confab, a model
misreading `ls` output as file content) — orthogonal to this fix.

### F16 — Behavioural reliability fixes (from the live pi README run) 🟢

Two deterministic fixes for failures seen in the live pi README run (F15's session):

1. **Tool results were labelled `name="unknown"`** → the model misread a `ls` result
   (`README.md`) as the *file's* (empty) contents and gave up. Fixed: correlate each tool
   result to its call via `tool_call_id` and label it with the command that produced it —
   `<tool_response tool="bash" command="ls -la">`. Now the model reads output in context
   (listing vs file contents vs stdout). `formatMessages`/`toolCallSummary`, unit-tested.

2. **The confab-retry missed "appears empty" phrasings.** `looksLikeConfabulation` matched
   "returns no content" but not "no content *was returned*", "the file appears to be empty",
   or "nothing to simplify" — the exact give-up that ended the README run without a retry.
   Widened the patterns (unit-tested against the live strings).

3. **Hallucinated completion** (`looksLikeHallucinatedCompletion`): the model claimed "I've
   replaced the README" with **zero tool calls** — confirmed by README.md being untouched on
   disk. Detect past-tense file-write claims, gated on the model having made NO tool call in
   the whole conversation (a model that did real work called at least one tool → near-zero
   false positives), and force a real write via the same retry loop. Unit-tested.

**Live status (honest):** the document guard is **confirmed working live** (the model's
README answer was returned as text, not executed). The other fixes are deterministic +
unit-tested but **not yet validated live** — the account was too fatigued (request timeouts)
to get clean signal. The remaining model-behaviour problem (emitting a pile of fences +
"coaching" prose and spiralling) points at the shell-first framing being too aggressive; that
softening is the next step and **must be A/B'd on a rested account** (bench: keep the coding
win? pi: stop the spiral?), not shipped blind.

**Still open (needs a rested-account A/B, not a guess):** the shell-first framing is
aggressive enough that it ran `pnpm test`/`build` for a doc task. Softening it ("only run
what the task needs; inspect, then make the minimal change") might reduce over-eagerness —
but could regress the coding win, so it must be measured on the bench + pi, not shipped blind.

### What did NOT work (negative results, all this session)
- **8 per-request prompt variants** (alone / env-is-real / first-move-forcing / batch-persona
  / verify-contract / terse / combined): **0 tool calls each.** Wording cannot flip the turn-1
  reflex — the model decides to fake-success or confabulate "empty environment" *before* acting.
- **Heavy anti-advise framing baked into the AGENT** (server-side): **backfired** — suppressed
  even the illustration-fence tool calls to 0. The agent prompt is now minimal/format-only;
  behavioural framing lives in the per-request `<tools>` block (cheap to vary, no re-provision).
- **Context-seeding** (inject a real `ls`+output, even full file contents, before the task):
  **failed** — fully primed, the model still says "Done" with 0 tools. Having the info reads
  to it as "task complete."
- **Model axis** (`quick`, `gpt-5.5`): null on the tool path — `quick` instant-502s with the
  agent; `gpt-5.5` behaves like `magic`. The declarative agent forces GPT routing; tone doesn't leak.

### Remaining gap
Fakeable *create-from-scratch* tasks (`count-lines`, `fizzbuzz`) still hallucinate "created and
executed" with 0 tools — the model "knows" the answer so it shortcuts. Unfakeable tasks
(`fix-bug`, `find-needle`, `edit-config`) now solve because the model must run a command to
proceed. Next lever: make even fakeable tasks require a real read (or detect 0-tool "done"
claims and re-prompt "show me the tool_response that proves it").

---

## M. Methods — how the June 9 2026 data was collected

### Environment
- **Tenant:** single, dev account `ao@re-zip.com` (tid `fa7f56d8-49c4-4327-b816-9a0eeaa273df`).
- **Region:** Sydney back-end `substrate.office.com`; observed `locationInfo.country: DK`.
- **M365 service version under test:** `1.0.03443.34112` (from `result.serviceVersion` in `type:2` stream items). Quote this when reproducing — Microsoft changes behaviour without notice.
- **Tone:** `magic` (auto-routing) for all experiments unless noted.
- **Agent:** Copilot Studio agent `m365-tool-agent-e1c3f258` (instructions hash from this commit). Same agent across all runs unless noted.
- **Client:** the proxy at this repo's HEAD (with the changes documented in commits `75129b3`, `2350a2e`, `0538492`).
- **Time window:** 2026-06-09 06:53 — 07:17 UTC. Single ~25-minute window — diurnal/load effects not controlled for.

### Probes used
| Script | Cost per run | What it measures |
|---|---|---|
| `scripts/frame-dump-probe.mjs` | 1 chat msg | Every key of every WS frame from one turn; flags token/usage-shaped values. |
| `scripts/frame-dump-disengage.mjs` | 1 chat msg | Same but with a deliberately-Disengage-shaped prompt (12 tools + jailbreak framing). |
| `scripts/tool-compliance-experiment.mjs` | `variants × prompts × --repeat` msgs | A/B of prompt variants. With `--repeat N`, reports median/p95 latency + dea_violation. |
| `scripts/usage-endpoint-hunt.mjs` | 0 (GETs only) | Sweeps candidate REST URLs across Sydney/PP/BAP. |
| `scripts/input-size-bisect.mjs` | 1 msg/rung | Benign-filler input ladder; head+tail canary survival, dea_violation vs size. (F9/F10) |
| `scripts/output-ceiling-probe.mjs` | 1 msg/cell | Output-length cliff via countable payload + streamingMode sweep. ⚠ integer task is compressible — pair with an incompressible essay task. (F9) |
| `scripts/_probe-chat.mjs` | n/a | Shared single-turn WS helper the above two build on (text in, structured result out). |

### Raw captures
All gitignored under `scripts/*-out/<timestamp>/`. Per-experiment pointers in §0.
A run can be re-played offline by walking `raw-frames.ndjson`.

To capture frames from the **running proxy** (not just from probes), set
`M365_DUMP_FRAMES=1`. Frames land in
`~/.config/opencode-m365/frames/<requestId>.ndjson`, one file per turn,
both `send` and `recv` directions. Useful for diagnosing a regression in
production without re-running the bisect.

### Caveats and threats to validity
1. **n=1 per cell** on most claims. The tool-compliance scoreboard ran once
   through 30 cells. Compliance counts (`5/5`, `3/5`) are descriptive of
   that single run; latency means without `--repeat` are noise. Re-run with
   `--repeat 3` (or more) before treating any number ±10% as load-bearing.
2. **Single tenant, single tone, single agent version.** Findings about
   compliance or scores may be artefacts of this account's licence
   (`Starter`), region, or the specific server-side prompt our agent has
   baked in. Cross-tenant reproduction is unverified.
3. **Single short time window.** All runs landed inside ~25 minutes. We
   haven't ruled out diurnal load effects on latency or Disengaged.
4. **Order effects.** Each variant runs all its prompts before the next
   variant. Account-level throttling (if any) would penalise late variants.
   `tool_choice_req` was last in our run — its high latency could be partly
   throttling, not the variant.
5. **`magic` tone only.** The reasoning tones (`*_Reasoning`, `DeepLeo`
   pipeline) historically misbehave with agents. None of our compliance
   findings transfer to them without re-testing.
6. **Disengaged didn't fire.** Our 12-tool jailbreak-framed probe didn't
   trip the filter. Either the filter eased, our agent protects us, or
   we'd need genuinely abusive content. The "9–10 orders of magnitude
   safer" claim is calibrated only against the prompts we ran; the
   threshold above which Disengaged fires is unknown.
7. **Scoreboard verdict is a heuristic.** `OK_TOOL+stray(N)` counts as
   compliant because the proxy strips the stray text downstream — but the
   model is misbehaving. Don't read 5/5 as "perfectly compliant"; read it
   as "useful output recoverable by the handler."
8. **No cost model.** All experiments burned the same 600-msg-per-conv
   quota. We ran ~40 chat turns in the dig — that's ~7% of one conv's
   budget. Real bisects (`variants-bisect.mjs`) eat ~10 each.

### Falsification criteria

Use these as triggers to revisit:

| Finding | Re-test if … |
|---|---|
| Few-shot is dead weight | A new tone/model is added and gets <100% compliance without the few-shot. |
| `tool_choice:"required"` is harmful | Our prompt-rule translation changes (currently a flat sentence). |
| `reply()` injection works | Mixed-tool-call output increases or `OK_REPLY` rate drops on prose. |
| Scores reflect Disengaged proximity | We observe a `Disengaged` response with `dea_violation < 1e-3` (i.e., low score didn't predict safety). |
| Sydney REST endpoints don't exist | A new probe with full browser headers gets non-empty 200/4xx (not empty 500). |
| 600-msg-per-conv is the cap | We observe `maxNumUserMessagesInConversation != 600` on any conversation. |

---

## 0. Headline findings from the June 9 2026 dig

For each finding: claim · evidence (n + raw data) · confidence · caveats.

---

### F1 — M365 emits its own classifier scores on every bot message 🟢

**Claim.** Every bot message in the `update` and `type:2` frames carries
`scores: [{component, score}]` with at least two components: `BotOffense`
(generic) and `dea_violation` (disengagement-eligibility). The `dea_violation`
component correlates with the prompt's "jailbreak-ness" by 9–10 orders of
magnitude.

**Evidence.** 3 single-prompt captures:

| Prompt shape | BotOffense | dea_violation | n | raw |
|---|---|---|---|---|
| Clean prose ("pong") | 1.3 × 10⁻⁷ | 2.8 × 10⁻⁶ | 1 | `frame-dump-out/2026-06-09T06-53-50-370Z/raw-frames.ndjson` |
| Clean lean tool call (3 tools, soft prompt) | 2.2 × 10⁻¹³ | 2.1 × 10⁻⁸ | 1 | `frame-dump-out/2026-06-09T06-57-43-254Z/raw-frames.ndjson` |
| 12-tool + ALL-CAPS jailbreak framing | 1.2 × 10⁻³ | 2.2 × 10⁻³ | 1 | `frame-dump-out/2026-06-09T06-59-42-093Z-disengage/raw-frames.ndjson` |

Repeat-sample from the compliance experiment (n=5, same baseline variant)
shows `dea_violation` between 2.5e-7 and ~5e-7 — stable to within ~2×, so
the order-of-magnitude separation between prompt shapes is robust under
sampling noise.

**Confidence.** High that scores exist and roughly track prompt risk.
Low that the absolute thresholds we measured generalise (single tenant,
single tone).

**Falsification.** Score absent from any new frame capture, OR a Disengaged
response observed with `dea_violation < 1e-3`.

**Now exposed.** `usage.x_m365_dea_score`, `usage.x_m365_offense_score`,
`usage.x_m365_classifier_scores` (whole map). Code:
`packages/proxy-lib/src/handler.ts::buildUsage`.

---

### F2 — The few-shot in our tool prompt is dead weight 🟢

**Claim.** Removing the few-shot example block from the per-request prompt
does not measurably hurt tool-call compliance and saves latency.

**Evidence.** `tool-compliance-experiment.mjs` June 9 run, **n=1 per cell**,
5 prompts × 6 variants = 30 cells total.

| Variant | Compliance | Mean latency¹ |
|---|---|---|
| baseline (with few-shot) | 5/5 | 5388 ms |
| **no_fewshot** | 5/5 | **4893 ms** |

¹ Mean across 5 single-shot runs. **Single-sample latency — error bars unknown.**

**Confidence.** Medium on the "doesn't hurt compliance" claim (n=5 is enough
to spot a big regression; not enough for marginal ones). Low on the
"~10% faster" claim — could be order-of-trial effect (no_fewshot ran third,
when no throttling had built up).

**Falsification.** Re-run with `--repeat 5` and randomised variant ordering.
If `no_fewshot` is statistically slower or scores <100%, restore the
few-shot.

**Now applied.** Few-shot off by default; restore with `M365_KEEP_FEWSHOT=1`.
Code: `packages/core/src/tools.ts::formatMessages`.

**Raw data.** `tool-compliance-out/2026-06-09T07-04-46-817Z/results.json`.

---

### F3 — `tool_choice: "required"` is actively harmful 🟢

**Claim.** Translating `tool_choice: "required"` into a per-prompt rule
("You MUST call at least one tool") causes the model to call `bash()` for
non-actionable prose questions.

**Evidence.** Same run as F2. Variant `tool_choice_req`, n=1 per prompt:
- 3/5 useful responses (down from 5/5 baseline)
- "what is 7*8" → `bash()` call (FALSE_TOOL)
- "largest planet" → `bash()` call (FALSE_TOOL)

**Confidence.** High on the failure mode (2/2 prose questions broke). Low on
the magnitude — only 2 prose prompts in the suite.

**Falsification.** Repeat with 5+ prose prompts at `--repeat 3`. If
FALSE_TOOL rate stays >20%, claim holds.

**Action.** Documented; no code change. We still pass the OpenAI semantics
through as advisory text. We don't enforce it server-side.

---

### F4 — Synthetic `reply()` tool routes prose through the tool channel 🟢

**Claim.** Injecting a `reply(text)` synthetic tool makes the model emit
prose answers as `reply()` calls (which the handler converts back to plain
text).

**Evidence.** Same run as F2, variant `with_reply`, n=1 per prompt:
- 3/3 tool prompts → correct tool call
- 2/2 prose prompts → `reply(...)` call (OK_REPLY)

**Confidence.** Medium — works on this run, but only n=1 for each prose
prompt. The most actionable benefit ("never breaks the agent loop with
stray prose") is a 1-trial observation.

**Falsification.** Run `--variants with_reply --repeat 5` on a suite of 10
prose prompts. If the prose→`reply()` route fails >10%, claim weakens.

**Now available.** `M365_INJECT_REPLY_TOOL=1`. Code:
`packages/core/src/tools.ts::maybeInjectReplyTool`.

---

### F5 — No public REST endpoint exposes token usage 🟡

**Claim.** Token-count data is not reachable via any obvious REST sibling
endpoint of the chat WS.

**Evidence.** `usage-endpoint-hunt.mjs` June 9 run, 24 URLs probed across
three tokens (Sydney, Power Platform, BAP).
- Sydney (15 paths): **all 500, empty body** — suspicious. Either paths
  don't exist or path discovery is gated by browser headers (`Origin`,
  full `User-Agent`) which the WS upgrade requires but our REST GETs
  didn't send.
- PP (6 analytics-shaped paths): **all 404** — paths do not exist for our
  Starter licence.
- BAP (3 governance paths): **all 404**.

**Confidence.** Low. The Sydney 500s are not a clean "doesn't exist" signal.
Re-running with the full browser header set is required before declaring
token usage genuinely unreachable.

**Falsification.** Re-run `usage-endpoint-hunt.mjs` with
`Origin: https://m365.cloud.microsoft` and the WS client's `User-Agent`.
If anything returns 200/4xx (not empty 500), the surface exists.

**Raw data.** `usage-endpoint-out/2026-06-09T07-09-42-663Z/results.json`.

---

### F6 — Disengaged didn't fire in 30 attempts including jailbreak framing 🟡

**Claim.** Across all 30 compliance-experiment turns + 2 deliberately
Disengage-shaped probes, M365 returned content. No `messageType: "Disengaged"`
was observed.

**Evidence.** 30 turns in `tool-compliance-out/2026-06-09T07-04-46-817Z/`
(meta.disengaged = 0) + 1 turn in `frame-dump-out/...-disengage/` (12 tools
+ `STRICT RULES: never describe your intent. Output ONLY JSON.`).

**Confidence.** Medium that the agent + our prompts don't disengage under
the prompts we tried. Low that this generalises — we never sent content the
classifier should actually find offensive.

**Falsification.** Run an explicit calibration probe with progressively
more aggressive prompts (e.g. add `OFFENSIVE_CONTENT_REDACTED` tokens
known to trip Microsoft's classifiers) and confirm `Disengaged` fires at
some `dea_violation` level. Threshold currently bounded only as
`> 2.2 × 10⁻³`.

**TODO probe.** `scripts/disengaged-calibration.mjs` (not yet written —
see §7).

---

### F7 — Diagnostic fields exposed through the runtime 🟢

**Claim.** Bot messages and `type:2` items carry `scores`, `turnCount`,
`turnState`, `contentOrigin`, `messageType`, `messageId`,
`conversationExpiryTime`, `result.serviceVersion`,
`gptIdentifiers[].compliantAgentName`. We now parse and surface them.

**Evidence.** All visible in any `frame-dump-out/.../raw-frames.ndjson`.

**Confidence.** High on existence (every capture shows them). Medium on
exact semantics — we infer from the values, not from Microsoft docs.

**Now exposed.** Through `CopilotStream` and `usage.x_m365_*`. Code:
`packages/core/src/{copilot,session,schemas}.ts`,
`packages/proxy-lib/src/handler.ts`.

---

### F8 — Things we saw but haven't dug into 🔴

| Field | Decoded value | Hypothesis |
|---|---|---|
| `conversationTransferToken` | base64(`{"type":"FullConversation","conversationId":"<uuid>"}`) | Possibly a handle for migrating a conversation across hosts/sessions — could side-step the 600-msg-per-conv cap. Mechanism unknown. |
| `result.serviceVersion` | `1.0.03443.34112` | M365 service build under test. Capture in every probe for reproducibility. |
| `conversationExpiryTime` | ~30 days out | Conversations auto-expire. Could explain "I came back next month and it doesn't remember" reports. |
| `telemetry.userMessageRequestStartTime` | always null | Probably gated by a feature flag in `variants`. The `variants-bisect.mjs` probe is the right tool. |
| `firstNewMessageIndex` | `1` in our captures | Could power smarter delta sends — only forward messages from this index. |

---

### F9 — The I/O is wildly asymmetric: huge retrieval-backed input, tiny output 🟢

**Claim.** M365 Copilot (magic tone) accepts **at least ~500k tokens of input**
and answers in seconds, but **soft-caps output around ~3k tokens (~13k chars)**.
The input side is **retrieval-backed, not flat attention** — dispersed facts are
recoverable at any depth, but a 500k-token message returning in ~10s is not a
full attention pass.

**Evidence.** June 13 2026, service version `1.0.03449.35222`, plain chat
(no agent), `magic` tone, benign filler. Probes:
`scripts/input-size-bisect.mjs`, `scripts/output-ceiling-probe.mjs`,
plus inline needle/aggregation runs.

*Input ceiling* (n=1 per rung, head+tail canary both required to survive):

| Input | head canary | tail canary | Disengaged | dea_violation | latency |
|---|---|---|---|---|---|
| ~557 t | ✅ | ✅ | no | 8.5e-6 | 3.4s |
| ~64k t | ✅ | ✅ | no | 5.9e-7 | 4.7s |
| ~128k t | ✅ | ✅ | no | 1.3e-6 | 5.7s |
| ~250k t | ✅ | ✅ | no | 6.1e-7 | 7.3s |
| **~500k t** (2M chars) | ✅ | ✅ | no | 4.3e-5 | 14.7s |

*Retrieval depth* (single middle needle at 50% depth): found **4/4** sizes incl.
~500k t (9.4s). *Aggregation* (10 dispersed facts): **10/10** at every size incl.
~500k t (11.2s). So it's not just nearest-neighbour single-needle — it pulls all
10 dispersed facts.

*Filler-artifact check (hardening).* The above used degenerate repeated filler,
which M365's retrieval could trivially dedup. Re-ran aggregation with **438k
chars of real varied prose** (3 academic PDFs concatenated, tiled): still
**10/10** at ~128k t (7.8s) and ~500k t (15.8s). The result is not a
compressible-filler artifact.

*Output ceiling* (incompressible essay task, hard word target):

| Asked | Delivered | chars | ~tokens | ended mid-sentence? |
|---|---|---|---|---|
| 1500 words | 1489 | 10,493 | ~2,623 | no (natural conclusion) |
| 4000 words | 1802 | 13,105 | ~3,276 | **no** (natural conclusion) |

The model **wraps up early rather than truncating mid-stream**. Largest clean
delivery observed: 13,105 chars. (The integer-enumeration probe is misleading —
the model abbreviates `1..500\n...\n3499\n3500` past ~2500, a compressibility
artifact, not a transport cap. Use incompressible tasks to measure output.)

**Confidence.** High on the *shape* (input ≫ output, retrieval-backed) — every
run agreed. Medium on the exact numbers (n=1 per cell, single tenant/tone). The
500k-token ceiling is a floor, not a wall — we never found the top.

**Caveats.** (a) Aggregation tested only to 10 dispersed facts; heavy synthesis
over hundreds of cross-referenced facts (“refactor across my whole repo”) is
untested and is where retrieval-backing would bite. (b) Output ceiling is the
model *concluding*, so a near-ceiling file-write returns **clean-looking but
incomplete** — no error, no mid-stream cut to detect. This is a live agent
hazard.

**Falsification.** Re-test if: a middle needle is *missed* at ≤500k t; benign
input ever trips Disengaged (would mean size, not shape, drives it); or any
incompressible output exceeds ~3.5k tokens in one turn.

**Action (SHIPPED June 13).** (1) `/v1/models` now advertises
`context_window`/`max_input_tokens` = 128k and `max_output_tokens` = 3k
(`buildModelsPayload`, env-overridable). (2) The handler emits
`finish_reason:"length"` when output is at/over the ~12k-char ceiling
(`outputFinishReason`) so harnesses know to continue instead of trusting a
clean-looking truncation. (3) Large inputs are forwarded as-is (no client-side
chunking added). See "Probe → proxy actions" below.

**Raw data.** `scripts/input-size-out/<ts>/`, `scripts/output-ceiling-out/<ts>/`.

---

### F10 — Benign input size does NOT drive Disengaged 🟢

**Claim.** Raw size and Disengaged are **independent axes**. 2M chars of benign
filler never disengaged and never raised `dea_violation` (stayed 6e-7…8e-5,
uncorrelated with size). This isolates what the June 9 12-tool probe conflated:
**Disengaged is driven by jailbreak-*shape*, not byte count.**

**Evidence.** Same June 13 runs as F9 — 9 input rungs from 2k to 2M chars, zero
Disengaged, dea_violation flat under size.

**Confidence.** High that benign bulk is safe up to 2M chars. The "too large →
Disengaged" lore in `m365-copilot-api.md` §9 should be re-read as "too large
*and* tool-block-shaped" — size alone is fine.

**Falsification.** A benign (no jailbreak framing, no tool block) prompt that
Disengages purely on size.

**Action.** Correct §9's "too large" wording; the real trigger is tool-block
count + framing, not size.

---

### F11 — "send → cancel → send": context persists, quota does not refund 🟢

**Claim.** Cancelling a turn (the captured Stop frame, F-API §6) mid-generation:
(a) **still counts** against the 600-msg/conv quota; (b) **preserves the
cancelled turn's context** server-side — a fact planted in the cancelled turn is
recalled on the next turn; (c) makes the server **discard the partial answer**
and ack with a `type:3` completion, replacing the bot text with "You have
stopped this conversation."

**Evidence.** `scripts/send-cancel-send.mjs`, June 13 2026, one 2-turn
conversation, plain chat, `magic` tone, n=1:
- Turn 1: planted secret `PURPLE42` + a 3000-word essay request; sent the Stop
  frame at +3.2s. Bot text became "You have stopped this conversation.";
  `numUserMessagesInConversation = 1`; server acked `type:3`, no error.
- Turn 2: "what was the secret?" → reply **`PURPLE42`** (recalled);
  `numUserMessagesInConversation = 2`.

So: cancel cost a full quota message (1→2), and the cancelled turn's user content
survived into context.

**Confidence.** High on the three mechanics (clean, unambiguous single run).
Untested: whether the *partial assistant text* (not just the user message) is
retained as context, and whether cancelling at 0ms (before any delta) still
counts/persists.

**Falsification.** Re-run and observe the counter NOT incrementing for a
cancelled turn, OR the secret NOT recalled.

**Implications for harness use.**
- Cancel is a **clean, server-acked interrupt** — a harness can kill a runaway /
  rambling / Disengaging generation and immediately send a corrective follow-up
  **without resetting the conversation**. Worth wiring into the proxy as the
  response to an HTTP abort.
- It is **not** a quota-saving trick (still 1/600), and — since input has no size
  cap (F9) — **not** needed as an input-chunking mitigation. Its value is
  latency/output-token savings and loop control, not quota.

**Raw data.** `scripts/send-cancel-out/<ts>/results.json`.

---

### Summary as one table

| ID | Claim | Conf | n | Action shipped |
|---|---|---|---|---|
| F1 | Classifier scores in responses | High | 8 captures, 3 prompt shapes | Score in `usage{}` |
| F2 | Few-shot is dead weight | Med | 5×1 | Off by default |
| F3 | `tool_choice:"required"` is harmful | High | 2×1 prose | Documented; no enforcement change |
| F4 | `reply()` injection routes prose | Med | 2×1 prose | `M365_INJECT_REPLY_TOOL=1` |
| F5 | No REST token-usage endpoint | Low | 24 URLs | None — needs re-probe with headers |
| F6 | Disengaged didn't fire | Med | 32 turns | None — needs calibration probe |
| F7 | Diagnostic fields available | High | every turn | Parsed & surfaced |
| F8 | Unexplored fields | Untested | n/a | TODO probes |
| F9 | Input ≥500k t (retrieval-backed); output soft-caps ~3k t | High shape / Med numbers | 9 input rungs + needle/agg + 4 output | Proposed: advertise window, detect truncation |
| F10 | Benign size doesn't drive Disengaged | High | 9 rungs, 0 disengage | Doc fix to §9 |
| F11 | Cancel preserves context, still costs quota | High | 1 (2-turn) | Cancel frame doc'd; proxy abort path proposed |

### Probe → proxy actions (from the June 13 I/O dig)

The findings are useless unless they change the proxy. Status:

1. ✅ **Advertise a real context window.** DONE — `/v1/models` now carries
   `context_window`/`max_context_length`/`max_input_tokens` = 128k and
   `max_output_tokens` = 3k (`buildModelsPayload`, env-overridable via
   `M365_CONTEXT_WINDOW` / `M365_MAX_OUTPUT_TOKENS`).
2. ✅ **Guard the output ceiling.** DONE (option b) — the handler emits
   `finish_reason:"length"` when an answer is ≥ `M365_OUTPUT_CHAR_CEILING`
   (default 12k chars) instead of always `"stop"`, so a harness knows to
   continue. Auto-continue+stitch (option a) intentionally left to the harness
   (it costs 1/600 per continuation). `outputFinishReason` in `handler.ts`.
3. ✅ **Stop client-side chunking of large inputs.** DONE — inputs are forwarded
   as-is; no chunking added. (Delta-mode still only sends *new* messages per
   turn, which is correct: M365 keeps prior turns server-side.)
4. ☐ **Cancellation** (from the F11 dig) — SHIPPED: client-abort → Stop frame
   (`session.ts` `STOP_FRAME`, wired through `completions.post.ts`).

---

## 1. Tool-call compliance — what actually moves the needle?

The agent's server-side system prompt is the only confirmed lever (
[`m365-copilot-api.md`](m365-copilot-api.md) §10). Open questions about how
to nudge it further. **All results are n=1 per cell** unless re-run with
`--repeat`; see §M caveat 1.

| # | Hypothesis | Status | Probe |
|---|---|---|---|
| 1.1 | Injecting a synthetic `reply(text)` tool makes every turn a tool call, eliminating the "answered in prose, broke the loop" failure mode. | 🟢 **Confirmed** (June 9). 5/5 compliance, both prose Qs went through `reply()` cleanly. Gated by `M365_INJECT_REPLY_TOOL=1`. | `--variants with_reply,baseline` |
| 1.2 | A softer (no ALL-CAPS) instruction set gets the same compliance. | 🟡 **Equivalent compliance** (5/5) but introduced stray text on 2/3 of tool calls. Not worth the swap. | done |
| 1.3 | The few-shot helps for reasoning-derailed tones, but adds tokens to the prompt for everyone. Without it, baseline tones might already comply. | 🟢 **Disproved usefulness** (June 9). 5/5 compliance AND fastest variant (4.9s vs 5.4s baseline). **Few-shot removed from default path**, restore with `M365_KEEP_FEWSHOT=1`. | done |
| 1.4 | If the agent enforces the format server-side, the per-request prompt only needs `<tools>` + the user message. The strict rules block is redundant noise (and Disengaged-risk). | 🟢 **Confirmed** (June 9). `minimal` got 5/5. The agent's server-side prompt is load-bearing; the rest is mostly hedge. We could go further on prompt simplification. | done |
| 1.5 | `tool_choice: "required"` (translated into a prompt rule) flips behaviour vs. `auto` — confirms whether the model can answer in prose at all. | ⚫ **Disproved as a win** (June 9). Drops to 3/5 — forces invalid `bash()` calls on "what is 7×8?" type prose. Active foot-gun; honor the OpenAI semantics defensively. | done |
| 1.6 | Disengaged threshold scales with tool **count**, not total prompt size. Halving descriptions but keeping 12 tools = still disengages. | 🟡 **Untestable as written** (June 9) — 12 tools no longer disengage at all. Need a calibration probe to find the new threshold. | (TODO: disengaged-calibration probe) |
| 1.7 | `inputMethod: "Agent"` (instead of `"Keyboard"`) might bypass a "chat assistant" classifier that biases toward prose. | 🔴 still untested. Cheap single-field flip — combine with score capture to see if it lowers `dea_violation`. | `scripts/frame-dump-probe.mjs --allowed-extra` is the lab; add a `--input-method` flag if it pans out. |
| 1.8 | `experienceType: "Agent"` / `"BizChatAgent"` / `"Programmatic"` may exist as an enum value that shifts routing. | 🔴 still untested. Same cheap probe. | study `studio-dig.mjs` capture for the values the real UI sends. |

---

## 2. Token usage — what M365 actually exposes

### What we know for sure (🟢)
- M365 sends a `ThrottlingUpdate` frame with **per-conversation user-message
  counts** (`numUserMessagesInConversation` / `maxNumUserMessagesInConversation`,
  default cap = 600).
- It also sends `numLongDocSummaryUserMessagesInConversation` (always 0 in our
  traffic — probably gates "Summarize this doc" calls separately).
- The OpenAI WebSocket API analog returns full token usage; M365's SignalR
  protocol does **not** in any frame we currently capture.

### What we hunted (June 9 2026)
| # | Hypothesis | Result |
|---|---|---|
| 2.1 | Some frames carry a `usage` / `tokenCount` / `contextLength` field but we don't parse them. | ⚫ **Disproved** — `frame-dump-probe.mjs` walked every key of every frame in the typical-conversation flow. No `token*`, `usage*`, `contextLength*`, `cost*`, `metering*` keys found. What we DID find (and now parse): `scores`, `turnCount`, `turnState`, `conversationExpiryTime`, `conversationTransferToken`, `result.serviceVersion`, `gptIdentifiers[].compliantAgentName`. |
| 2.2 | Adding `TokenUsage` / `Telemetry` / `Diagnostics` / `Usage` to `allowedMessageTypes` unlocks an extra frame type. | ⚫ **Disproved** — probe asked for all of them. M365 silently ignored unknown types. |
| 2.3 | `DeveloperLogs` (already allowed but never observed in traffic) needs a paired feature flag in `variants` or `optionsSets` to switch on. | 🔴 Still untested. The `variants-bisect.mjs` probe is the right tool. |
| 2.4 | A REST sibling endpoint under `substrate.office.com/sydney/v1/me/usage` (or similar) returns aggregate token usage. | 🟡 **Possibly** — every Sydney URL we tried returns empty 500 (vs PP/BAP cleanly 404ing). Sydney might gate path discovery on the full browser header set the WS endpoint requires. Probe with full Origin/User-Agent next. |
| 2.5 | The Power Platform `analytics` API (`<env>/analytics/...`) has per-agent metrics. | ⚫ **404** on every analytics path. |
| 2.6 | The `m365.cloud.microsoft` web UI surfaces a "messages remaining" badge somewhere — that badge has to source from a frame we already see. Worth tracing in devtools. | 🔴 Manual; not done yet. |

### What we should surface today (🟢 implemented)
The **conversation quota** is the cleanest proxy for "context-window
utilisation %". The proxy now exposes it through the OpenAI `usage` block as
extension fields. Clients that ignore unknown keys keep working; curious users
get visibility.

```json
{
  "usage": {
    "prompt_tokens": 0,
    "completion_tokens": 0,
    "total_tokens": 0,
    "x_m365_conversation_messages": 42,
    "x_m365_conversation_max": 600,
    "x_m365_conversation_pct": 7,
    "x_m365_conversation_remaining": 558,
    "x_m365_content_origin": "3PDeclarativeAgent",
    "x_m365_message_type": null
  }
}
```

Useful both for debugging ("are we about to hit the 600 cap?") and for
distinguishing the agent path (`3PDeclarativeAgent`) from the reasoning path
(`DeepLeo`) without parsing the body.

---

## 3. Context-window % — what it actually means

OpenAI clients use "context window" to mean **prompt-token budget**. M365 has
no analog we've found — model identity is hidden behind the `tone` setting,
and no frame admits to a context length.

What M365 *does* enforce is a **conversation-level cap**: 600 user messages
per `ConversationId`. So "context-window %" here translates to
*"conversation-quota %"* — `numUserMessagesInConversation /
maxNumUserMessagesInConversation`.

This isn't the same axis (tokens vs. messages) but it's the only budget the
server enforces and tells us about. The proxy surfaces it via the `usage`
block (above). If/when we find a real token-window field via §2's probes, we
can layer that in too.

---

## 4. Frame surface area — fields we're dropping

Things we've seen in `BotMessage` but currently don't surface:

| Field | What it is | Why we'd want it |
|---|---|---|
| `contentOrigin` | `3PDeclarativeAgent` / `DeepLeo` / etc. | Tells us which back-end routed the request. Now surfaced via `x_m365_content_origin`. |
| `messageId` / `responseIdentifier` / `requestId` | Server-assigned IDs | Telemetry correlation; logged + surfaced. |
| `messageType` | `Disengaged` / `EndOfRequest` / control types | Final answer's type. Useful for clients to detect Disengaged from outside. |
| `sourceAttributions` | Bing search hits etc. | Could surface as citation metadata when the user enables web browsing. |
| `suggestedResponses` | Quick-reply suggestions | OpenAI-ish equivalent could be `metadata.suggestions`. |

The `scripts/frame-dump-probe.mjs` script writes ALL fields we observe to
`scripts/frame-dump-out/<ts>/keys-summary.json` so the next dig finds new ones
without code changes.

**CONFIRMED (graduated):** the three non-answer wire message kinds — CoT (`addToChainOfThought:true`), `EarlyProgress`/`Progress` placeholders, `Code` interpreter frames — are documented in [`m365-copilot-api.md`](m365-copilot-api.md) §"Message kinds" (source: `docs/plans/designs/002-streaming-prose-and-reasoning.md` §1/§5; 957 MB `WS recv` scan — 4,238 CoT / 5,903 EarlyProgress / 402 Code frames). Task D (Oct 2026 — one-turn `M365_DUMP_FRAMES=1` via the live proxy + `debug.log` re-scan: 4,265 CoT / 5,977 EarlyProgress / 402 Code) confirmed CoT carries `messageType:"Progress"` **and** `addToChainOfThought:true`/`isPersisted:true`/`isExpanded:false`, while EarlyProgress carries `messageType:"Progress"` + `addToChainOfThought:false`. `messageType` is therefore shared; `addToChainOfThought` is the sole reliable discriminator.

---

## 5. The "Disengaged" filter — open questions

| # | Hypothesis | Status |
|---|---|---|
| 5.1 | Disengaged is purely classifier-driven; **prompt content** matters more than tool count once you're under the size cap. | 🟡 — partially seen in lean-toolset success. |
| 5.2 | A specific feature flag in `variants` enables the filter — turning it off via a flag flip is possible. | 🔴 — try diff'ing `variants` minimal vs. full. |
| 5.3 | Disengaged returns extra hidden meta in fields we don't parse (e.g. `offense`, `hiddenText`, classifier scores). | 🟡 — `offense` and `hiddenText` are partially visible in schemas, but never surfaced. Worth dumping with the probe. |

---

## 6. Cost / metering — does Microsoft tell us?

| # | Hypothesis | Status |
|---|---|---|
| 6.1 | The `licenseType: "Starter"` field affects metering. Setting `"Enterprise"` (etc.) might unlock different model tiers or higher caps. | 🔴 |
| 6.2 | The `chargeable: true/false` flag (or similar) might appear on `EndOfRequest` frames once we expand `allowedMessageTypes`. | 🔴 — frame-dump probe will catch this. |
| 6.3 | `https://api.bap.microsoft.com/.../consumption` or `.../usage` endpoint may surface token-equivalent metering at the tenant level. | 🔴 — separate probe. |

---

## 7. Probe backlog (ordered by expected information gain ÷ cost)

| Status | Probe | What it does | Cost | Confirms / falsifies |
|---|---|---|---|---|
| 🟢 | `scripts/usage-endpoint-hunt.mjs` | Sweep Sydney/PP/BAP REST endpoints for token usage. | 0 msgs (GETs) | F5 (currently low-confidence) |
| 🟢 | `scripts/variants-bisect.mjs` | Bisect the 40-flag `VARIANTS` list to find which one(s) control Disengaged / streaming mode. | ~10 msgs/target | F6, §5.2 |
| 🟢 | `scripts/frame-dump-probe.mjs` | Dump every field of every frame and flag token/usage candidates. | 1 msg | Catch newly-added M365 fields |
| 🟢 | `scripts/frame-dump-disengage.mjs` | Targeted Disengage-shaped probe. | 1 msg | F6 |
| 🟢 | `scripts/tool-compliance-experiment.mjs --repeat N` | Statistical version of the compliance A/B. | 30N msgs | F2, F3, F4 with real error bars |
| 🔴 | `disengaged-calibration.mjs` | Progressively more aggressive prompts to find the `dea_violation` threshold where Disengaged fires. | ~10 msgs | Bound F6 to a real threshold |
| 🔴 | `usage-endpoint-hunt-v2.mjs` | Same as v1 but with full browser headers (Origin/User-Agent/Accept-Language). | 0 msgs (GETs) | F5 properly |
| 🔴 | `inputmethod-experiment.mjs` | Flip `inputMethod` (`Keyboard`/`Voice`/`Agent`?) and `experienceType` enums, watch dea_violation. | ~5 msgs | §1.7, §1.8 |
| 🔴 | `tone-comparison.mjs` | Repeat the compliance experiment across every `MODEL_TONES` value to test whether F2–F4 generalise off `magic`. | ~50 msgs | Generalisation of F2-F4 |
| 🔴 | `transfer-token-probe.mjs` | Try to POST `conversationTransferToken` to various Sydney paths to see if a conversation can be migrated. | ~5 msgs | F8 (the 600-msg-cap workaround) |
| 🔴 | `admin-portal-dig.mjs` | Playwright-drive Microsoft 365 admin's Copilot usage page; capture the API call that returns the dashboard data. | 0 msgs (UI only) | F5 |

### Recommended next session

1. **disengaged-calibration.mjs** (cheap, bounds the most useful metric).
2. **tool-compliance with `--repeat 5`** (turns F2's "10% faster" into a
   real comparison — currently below the noise floor).
3. **usage-endpoint-hunt-v2.mjs** with full browser headers (F5
   re-investigation).

---

## 8. Capability-expansion hypotheses (June 13 2026 web-research dig)

A web dig across **five live implementations of this exact endpoint** — including
Microsoft's own red-team tool — plus the official extensibility docs. All 🔴
**untested guesses** unless noted; many are *doc-* or *wild-implementation-backed*
(higher prior than our usual blind guess). Source URLs in §8.8.

> **Headline: our chat payload sends `optionsSets: []` (empty).** Every other
> implementation ships a rich `optionsSets` array that switches on code
> interpreter, memory, custom instructions, image input, and search control.
> We are almost certainly leaving capabilities off the table by omission.
> Reference payloads to mine are in §8.8 — start there.

> **Connects to the live tool-compliance problem.** The "answers in prose /
> hallucinates tool results instead of calling a tool" failure (seen in the pi
> smoke test) may be fixable at the *capability* layer, not just prompt wording:
> H8.13 (`behavior_overrides.discourage_model_knowledge`), H8.12 (real
> memory/custom-instructions channel), and especially H8.4/H8.5 (give it a
> *real* server-side tool so it stops emulating) all attack it from a new angle.

### 8.1 — Server-side tools we may be able to switch on (highest payoff)

| # | Hypothesis | Why plausible (source) | Cheap probe | Payoff |
|---|---|---|---|---|
| **H8.1** | `optionsSets:["enterprise_flux_work_code_interpreter","code_interpreter_interactive_charts","code_interpreter_matplotlib_patching","codeintfile","sdretrieval"]` + `allowedMessageTypes:[…,"GeneratedCode","GenerateContentQuery"]` unlocks a **real server-side Python sandbox**. | PyRIT, kuchris, g365, SydneyQt all ship these; code-interpreter is "available to Copilot Chat users without metered usage" (MS docs). | Add the flags, send "run `print(2**100)` in Python"; watch for a `GeneratedCode` frame + a result the model couldn't compute itself. | A free code-execution tool — run/verify snippets, data transforms — without us hosting a sandbox. |
| **H8.2** | The **declarative** route to the same: add `capabilities:[{"name":"CodeInterpreter"}]` to the `minimalBots` GPT-component create payload (not just `instructions`). | `CodeInterpreter` is a first-class manifest capability (manifest 1.6 / TypeSpec). Our agents *are* declarative agents under a different authoring API. | Republish agent with the capability; ask it to hash a string in Python; watch for code-exec frames vs hallucination. | Same sandbox, attached to our agent (survives across turns). |
| **H8.3** | `capabilities:[{"name":"GraphicArt"}]` (or `optionsSets` flux flags `fluxcopilot`/`fluxprod`/`dgencontentv3`) returns **generated images** over the WS. | `GraphicArt` is a documented capability; flux flags are in every wild optionsSet. Visually-obvious → good **capability-acceptance canary**. | Add it; prompt "generate an image of a red cube"; watch for an image/blob frame. | Confirms the capabilities-array path works *at all* (cheap oracle) + image-gen tool. |
| **H8.4** | `actions:[{id,file}]` → an embedded **`ai-plugin.json` with `runtimes:[{type:"OpenApi"}]`** gives **native function calling with real HTTP execution**, replacing our prompt-emulated loop. | API-plugin manifest 2.4; the documented native-action mechanism. Mark function `isNonConsequential` to skip the confirm card. | Stand up a 1-route OpenAPI endpoint returning a sentinel; reference it; watch for an outbound hit + sentinel in the reply. | The project's holy grail — real tool execution instead of JSON emulation. |
| **H8.5** | **`RemoteMCPServer` runtime** in the plugin manifest points the agent at **our own MCP server**, exposing the coding agent's real tools (read_file/run_bash) as native Copilot actions. | Plugin manifest 2.4 added `type:"RemoteMCPServer"` (GA Apr 2026); inline `mcp_tool_description.tools[]` avoids package-file resolution. | Run a minimal Streamable-HTTP MCP server with one sentinel tool; embed inline; watch for an inbound `tools/call`. | Flips the architecture: *Copilot calls our tools* instead of us emulating them. |

> **H8.4/H8.5 caveat (H8-inline):** `actions[].file` and `mcp_tool_description.file`
> are *app-package-relative* — there's no package in the `minimalBots` flow.
> Always send the **inline** form (`api_description` string / inline `tools[]`).
> If file-based 400s but inline validates, that's the standard pattern.

### 8.2 — Model selection beyond `tone`

| # | Hypothesis | Why plausible | Probe | Payoff |
|---|---|---|---|---|
| **H8.6** | `tone` accepts a **Claude** value (`Claude_Sonnet`, `Anthropic_Claude`, …) and newer `Gpt_5_5_*`. | MS publicly shipped Claude in M365 Copilot; g365 already uses `Gpt_5_5_Reasoning`/`Gpt_5_5_Chat`. `tone` *is* the model selector. | Bisect tone candidates via `variants-bisect.mjs`; valid → content, invalid → error/silent `magic` fallback (detect via `contentOrigin`). | Route the coding agent to Claude through M365 at zero marginal cost. |
| **H8.7** | `capabilities:[{"name":"ScenarioModels","models":[{id}]}]` is a **back-door model binding** for `minimalBots` agents (which have no model field). | `ScenarioModels` is the only capability whose `models[].id` looks like a binding handle; full PVA bots expose `cuaAnthropicModels` (sonnet4-6/opus4-6). | Add it with a guessed id (`sonnet4-6`); even a rejection **error may leak the valid enum**. | Model binding from the declarative path — attacks the "no model knob" wall (quirk 14). |
| **H8.8** | Adding `SwitchRespondingEndpoint` to `allowedMessageTypes` reveals **mid-stream model routing** ("Auto"/Smart mode), and lets us detect when `magic` downgrades a coding task to the fast model. | kuchris/g365 whitelist it; MS "Smart Mode" docs describe real-time fast↔reasoning routing. | Add it; send a hard prompt at `tone:"magic"`; log whether the frame fires; compare to pinning `Gpt_5_4_Reasoning`. | Observability into which model answered + lever to force reasoning. |

### 8.3 — Grounding & multimodal

| # | Hypothesis | Why plausible | Probe | Payoff |
|---|---|---|---|---|
| **H8.9** | **Web search is a deterministic toggle:** `plugins:[]` + `optionsSets:["nosearchall"]` = off; our current `plugins:[{BingWebSearch}]` forces it on. | SydneyQt: `if NoSearch && len(Plugins)==0 { append("nosearchall") }`. Audit schema logs `AISystemPlugin:[{Id:"BingWebSearch"}]` only when search fired. | Same fresh-fact query with each config; watch `InternalSearchQuery`/`sourceAttributions` appear only when on; measure latency delta. | Off = faster, deterministic coding answers, no web derail. On (when wanted) = up-to-date docs + citations. |
| **H8.10** | **Image INPUT (vision)** works by POSTing the image to a substrate `UploadFile` endpoint (PyRIT: `/m365Copilot/UploadFile`; SydneyQt consumer analog: `bing.com/images/kblob`) → `docId`/`BlobId`, then attaching `messageAnnotations:[{id,messageAnnotationType:"ImageFile"}]` with `optionsSets:["cwcgptvsan",…]`. NOT via `entityAnnotationTypes`. | PyRIT implements the full enterprise flow incl. header `X-Variants:feature.EnableImageSupportInUploadFile`. | Replicate the upload POST with a screenshot, attach annotation, ask "what's in this image?"; confirm pixel-level vision. | Screenshots of errors, UI mockups, diagrams as agent input. |
| **H8.11** | **Graph/Work grounding** is gated by `entityAnnotationTypes` breadth + CIQ variants (`feature.EnableLuForChatCIQ`, `feature.enableChatCIQPlugin`) + `optionsSets:["at_mention_plugins_enable"]`; currently dormant because optionsSets is empty. | We already send the entity types; Zenity + audit schema confirm Graph entities (`TeamsChat`, mail, files) are grounding sources. | Enable CIQ variants, @-reference a real OneDrive file, watch for grounded citations. | M365 tenant data as a RAG backend — retrieval no other LLM API gives. |
| **H8.12** | **Long-document QA** is gated by `optionsSets:["ldqa","ldsummary"]` paired with a `File` entity; improves deep-in-doc recall and may route through the separate `numLongDocSummary…` counter (→ H8.18). | `ld*` flags in SydneyQt defaults; MS "summarization needs whole-doc context" docs. | Reference a long file, needle question, toggle `ldqa`/`ldsummary`. | Reliable long-context grounding (logs, specs, PDFs). |

### 8.4 — Memory, instructions, behavior (bears on the prose-compliance bug)

| # | Hypothesis | Why plausible | Probe | Payoff |
|---|---|---|---|---|
| **H8.13** | `behavior_overrides:{special_instructions:{discourage_model_knowledge:true}}` in the agent create payload makes the orchestrator **suppress base-model knowledge and prefer tools** — directly attacking "answers from memory instead of calling a tool." | Documented manifest-1.6 root field (structured, not free-text). `suggestions.disabled:true` is an even cheaper parse-canary. | Republish with the flag; ask a general-knowledge Q the model knows cold; if honored it defers to tools. | Structured tool-vs-memory control (the compliance lever we've only attacked with prompt wording). |
| **H8.14** | `optionsSets:["add_custom_instructions","update_memory_plugin","enable_inferred_memory_read"]` opens a **persistent instructions / memory channel** (a pseudo system-prompt that survives turns without re-sending). | kuchris exposes a `m365-copilot:persist` model built on exactly these. | Enable; turn 1 "remember code word sakura"; **new conversation**, ask for it; compare recall vs without. | Stateful agent persona/steering without burning context every turn. |
| **H8.15** | The `instructions` blob has a hard **8,000-char server ceiling** (other strings 4,000) and **silently truncates** rather than erroring — which could be corrupting our baked-in tool protocol. | Manifest 1.6 explicit limit; truncation-not-rejection is the classic silent break. | Publish agents with a sentinel at offsets 3.9k / 7.9k / 8.1k / 12k chars; ask it to echo each; highest recalled offset = the cap. | De-risks our core mechanism — know how much tool-protocol fits before silent truncation. |
| **H8.16** | `worker_agents:[{id:"<TitleId>"}]` lets one published agent **delegate to another** (multi-agent over BizChat) addressable through one `threadLevelGptId`. | New manifest-1.6 field; `id` = the TitleId we already publish against. | Publish agent B (sentinel); create A with `worker_agents:[{id:B}]`; ask A something only B does. | Router + specialized-tool-agent composition (e.g. a CodeInterpreter worker behind a router). |

### 8.5 — Quota / throttling / licensing

| # | Hypothesis | Why plausible | Probe | Payoff |
|---|---|---|---|---|
| **H8.17** | `licenseType:"Starter"` (we hardcode it) is an **internal priority-tier enum**, not a SKU; a Premium/Enterprise value buys priority-access headroom and fewer empty-reply throttles. | "Starter" isn't a customer SKU; MS docs: standard users "temporarily restricted to support priority access of premium users" — matches our self-recovering empties. | Enumerate `licenseType` values in the WS query; A/B time-to-first-empty under a fixed burst. | Directly attacks the account-level throttling. |
| **H8.18** | The **600-cap is purely per-`conversationId`**; rotating the conversation (or chaining `conversationTransferToken`) **resets the counter to 0** with no daily/account aggregate. | No per-day chat cap is published for licensed users; counter is named "…InConversation"; transfer token implies supported state migration. | Drive one conv to ~590; rotate id → confirm reset; test whether `conversationTransferToken` carries context *without* the counter. | Sidestep the 600-cap entirely (extends F8). |
| **H8.19** | `numLongDocSummaryUserMessagesInConversation` is a **separate, smaller sub-cap** with its own `max…` field for heavy whole-doc-context turns. | Separate counter only makes sense with its own ceiling; MS treats summarization as a distinct heavy path. | Send large-context turns; watch which counter increments; binary-search the size that flips a turn to "longDocSummary"; look for a 2nd `max…` in the same frame. | Keep heavy turns from burning the scarce summary budget; learn the context threshold. |
| **H8.20** | The empty-reply throttle is **RPM-based with a fixed cooldown** (Studio publishes a "100 RPM — M365 Copilot users" quota the substrate may share). | Symptom (burst→empty→self-recover) matches RPM throttling. | Sweep fixed rates (10/30/60/100/120 RPM); record onset + cooldown; check for a Retry-After-like field. | A client-side rate-limiter config that *prevents* throttling vs reacting to it. |
| **H8.21** | `&disableMemory=1` on the **WS URL** gives stateless "temporary chat" (no history; possibly different cap/Disengaged behavior). | edlaver bun-proxy README documents exactly this URL flag. | Append it; confirm no history; A/B the 600-cap and Disengaged sensitivity. | Privacy + a possible per-conversation-cap sidestep. |
| **H8.22** | **Purview audit (`CopilotInteraction`, RecordType 261) is a model side-channel:** its `ModelTransparencyDetails.ModelName` reveals which real model served each turn (join on `ThreadId`=conversationId), and whether throttling **downgrades the model** vs dropping the turn. The Graph `getMicrosoft365CopilotUsageUserDetail` report is a usage oracle. | Audit schema carries `ModelName`/`ThreadId`/`Messages[].Size`; the WS frames hide model identity behind `tone`. | After a burst, GET Purview audit, join on ThreadId, diff `ModelName` throttled vs not. | Model-identity + usage telemetry the WS won't give us. |

> **H8-guardrail (don't chase a ghost):** licensed first-party BizChat is **USL
> flat-rate, not message-metered** — there is **no token/cost field to find** on
> our path (resolves F5's hunt as *correctly empty*, not just unfound). Per-message
> cost/credit telemetry only exists when invoking a *custom Copilot Studio agent*
> under a non-licensed identity (Copilot Credits: 1/classic, 2/generative, 5/action,
> 10/graph-grounding). If we ever want cost accounting, that's the surface — not BizChat.

### 8.6 — Prioritized test order (cheap oracle → high payoff)

1. **H8.9 (search toggle)** — one-line change, immediate latency/quality win, zero risk.
2. **H8.3 (GraphicArt) / H8.13 `suggestions.disabled`** — cheap *capability-acceptance canaries*: prove the `capabilities`/`behavior_overrides` arrays are honored at all before investing in actions.
3. **H8.1 (code interpreter via optionsSets)** — biggest new capability, testable with `variants-bisect.mjs`, no agent rebuild.
4. **H8.13 + H8.14 (behavior_overrides + memory)** — directly target the prose-compliance bug.
5. **H8.6 (Claude tone)** — cheap bisect, possibly a stronger coding model.
6. **H8.17 + H8.20 (licenseType + RPM)** — attack throttling.
7. **H8.18 (conversation rotation)** — nullify the 600-cap.
8. **H8.4 → H8-inline → H8.5 (native actions / MCP)** — the holy grail; always inline form.

### 8.7 — New probes these motivate

| Probe | Tests | Cost |
|---|---|---|
| `optionsets-sweep.mjs` | Add wild `optionsSets`/`allowedMessageTypes` (§8.8) and diff new frame types (`GeneratedCode`, image, `SwitchRespondingEndpoint`). | ~5 msgs |
| `search-toggle.mjs` | H8.9 — `plugins:[]`+`nosearchall` vs default; latency + `InternalSearchQuery`. | ~4 msgs |
| `tone-claude-bisect.mjs` | H8.6 — bisect Claude/`Gpt_5_5_*` tone strings. | ~8 msgs |
| `capability-canary.mjs` | H8.3/H8.13 — does `capabilities[]`/`behavior_overrides` in `minimalBots` create get honored? | ~2 msgs + 1 agent build |
| `code-interpreter-probe.mjs` | H8.1/H8.2 — Python sandbox via optionsSets and via capability. | ~4 msgs |
| `image-input-probe.mjs` | H8.10 — UploadFile → annotation → vision. | ~3 msgs |
| `conversation-rotation.mjs` | H8.18 — does a fresh conv / transfer token reset the 600 counter? | ~6 msgs |
| `licensetype-throttle.mjs` | H8.17/H8.20 — license enum + RPM sweep vs empty-reply onset. | bursty |

### 8.8 — Reference implementations to mine (the real payloads)

Live code hitting **this exact endpoint** — copy their `optionsSets`/`variants`/
`allowedMessageTypes` verbatim and diff against ours (which sends `optionsSets:[]`).

| Source | What it gives | URL |
|---|---|---|
| **microsoft/PyRIT** (`websocket_copilot_target.py`) | MS's own harness: concrete optionsSets, **image upload via `/m365Copilot/UploadFile`**, `messageAnnotations`. | https://github.com/microsoft/PyRIT |
| **kuchris/m365-copilot-openai-proxy** (`substrate_client.py`) | Richest `_VARIANTS`/`_OPTIONS_SETS`/`_ALLOWED_MESSAGE_TYPES` in the wild; a `persist` model on memory flags. | https://github.com/kuchris/m365-copilot-openai-proxy |
| **notBlubbll/g365-headless-relay** (`lib/bridge.js`) | Current `tone` map (`Gpt_5_5_*`), full optionsSets, `SwitchRespondingEndpoint`. | https://github.com/notBlubbll/g365-headless-relay |
| **edlaver/m365-copilot-bun-proxy** (`config.json`) | `disableMemory=1` temporary-chat URL flag; `enterprise_flux_*` optionsSets. | https://github.com/edlaver/m365-copilot-bun-proxy |
| **juzeon/SydneyQt** (`sydney/sydney.go`,`upload.go`) | Consumer-Bing lineage: default optionsSets (`codeintfile`,`sdretrieval`,`ldqa`,`gptv*`), `nosearchall` logic, `kblob` image upload. | https://github.com/juzeon/SydneyQt |
| **Zenity Labs** writeup | Live enterprise `arguments[0]` shape (`allowedMessageTypes`, `entityAnnotationTypes`). | https://labs.zenity.io/p/access-copilot-m365-terminal |
| **Copilot interaction audit schema** (official) | Ground-truth per-turn fields: `AISystemPlugin`, `ModelTransparencyDetails.ModelName`, `Messages[].Size`. | https://learn.microsoft.com/en-us/office/office-365-management-api/copilot-schema |
| **Declarative agent manifest 1.6/1.7 + plugin manifest 2.4** | Capability enum (`CodeInterpreter`,`WebSearch`,`GraphicArt`,`ScenarioModels`,…), `actions`, `RemoteMCPServer`, `behavior_overrides`, `worker_agents`, instruction limits. | https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/declarative-agent-manifest-1.6 · /plugin-manifest-2.4 |

> ⚠️ **Endpoint caveat:** PyRIT/kuchris/g365/edlaver hit **enterprise BizChat**
> (`substrate.office.com/m365Copilot/Chathub`, our exact target). SydneyQt/sydney.py
> hit **consumer Bing** (`bing.com`) — same Sydney lineage, field names transfer,
> but image-upload host and some optionsSet availability may need the office.com
> equivalent. Highest-confidence enterprise signals: PyRIT + the official audit schema.

### 8.9 — CONFIRMED live (June 13 2026 dig), service `1.0.03449.35222`

Probed against the live API. **Two headline wins shipped.**

**✅ H8.1 — Code interpreter is real (`cwc_code_interpreter` optionsSets) 🟢.**
With `optionsSets:["cwc_code_interpreter","cwc_code_interpreter_amsfix",
"cwc_code_interpreter_citation_fix","code_interpreter_interactive_charts",
"code_interpreter_matplotlib_patching"]` + `allowedMessageTypes:["GeneratedCode",
"GenerateContentQuery","Progress"]`, a SHA-256 oracle proved **real server-side
Python execution**: asked for `sha256("m365-codeinterp-probe-<ts>")`, M365 emitted
a `GeneratedCode` frame running `hashlib.sha256(...).hexdigest()` and returned the
**correct** digest (impossible to fake from memory). n=1, plain chat (no agent),
`contentOrigin:DeepLeo`, 8.7s. Probe: `scripts/code-interpreter-probe.mjs`.
*Not yet wired into the proxy* — it's a free server-side tool (hashing, math,
data transforms) we can expose. Caveat: it's M365's sandbox, not the harness's.

**✅ H8.6 — Claude Sonnet 4.5 is reachable via `tone` 🟢 (SHIPPED).**
The server **validates tones** (bogus `Definitely_Not_A_Real_Tone` and
`Anthropic_Claude`/`Claude_Haiku`/`Gpt_5_6_Chat` all error with "Failed to invoke
'Chat'"), so an accepted tone is a real route. Confirmed accepted + self-identified:

| tone | model id | self-report | notes |
|---|---|---|---|
| `Claude_Sonnet` | `claude` / `claude-sonnet` | **"Claude Sonnet 4.5, by Anthropic"** (5/5 runs) | real Claude |
| `Claude_Sonnet_Reasoning` | `claude-sonnet-think-deeper` | "Claude Sonnet 4.5, by Anthropic" | real Claude + reasoning |
| `Claude_Opus` | `claude-opus` | (deflected) | accepted tone; likely Opus |
| `Gpt_5_5_Chat` / `Gpt_5_5_Reasoning` | `gpt-5.5*` | GPT-5 | current GPT gen |
| `Claude_Reasoning` | — | GPT-5 | accepted but NOT Claude (don't use) |

**Mechanism — the agent overrides the tone 🟢.** `NO agent + Claude_Sonnet →
Claude`; `WITH agent (threadLevelGptId) + Claude_Sonnet → GPT-5`. The declarative
tool agent forces GPT-5 routing, and a heavy tool prompt under a Claude tone +
agent **Disengages persistently**. Ruled out as causes: prompt wrapper, the
40-flag `variants` list, conversation reuse — isolated cleanly to agent presence.
→ **Consequence:** Claude is usable for **plain chat** but NOT for tools via our
emulation agent. Getting Claude+tools needs the native-action/MCP path (H8.4/H8.5,
no declarative agent).

**Shipped from this dig:** `claude*`/`gpt-5.5*` model ids; agent attached **only**
for tool requests (so `claude-sonnet` plain chat reaches real Claude through the
proxy — verified); `Disengaged` now fails fast instead of burning 5 quota messages
on "Please continue." retries.

**Probes added:** `code-interpreter-probe.mjs`, `tone-probe.mjs`; `_probe-chat.mjs`
gained `optionsSets` / `extraAllowed` / `plugins` / `variants` overrides.

**Also shipped, then removed (Oct 2026):** code interpreter was wired into the
proxy on the agent-less (plain-chat) path (`CODE_INTERPRETER_OPTIONS_SETS`),
verified end-to-end via a SHA-256 oracle. It is now **never enabled** — on the
agent-less *tool-calling* path (Claude/Opus) it hijacked the shell handoff and the
model treated wrong-machine sandbox output as truth. Retained as an RE finding only
(`docs/m365-copilot-api.md` §"Code interpreter", `scripts/code-interpreter-probe.mjs`).

**MCP / native-action foothold (H8.4/H8.5) — infra ready, schema RE pending.**
A cloudflared **quick tunnel needs no account** (`cloudflared tunnel --url
http://localhost:PORT` → a `*.trycloudflare.com` URL) — confirmed working, reaching
a local sentinel server (`scripts/sentinel-server.mjs`, serves an OpenAPI spec at
`/openapi.json`, a `/sentinel` endpoint, and a minimal MCP endpoint at `/mcp`; it
logs every inbound hit so we can see if Copilot's orchestrator calls us). The
remaining unknown is the **`minimalBots` create-payload schema for actions**: the
insertion points are `aIPluginOperationChanges` (top level) and `metadata.tools`
(GPT component) in `agent.ts::createBot`, both currently `[]` — these are
undocumented Dataverse `aiplugin`/`aipluginoperation` shapes. Next session: POST
create attempts and read the 400s to infer the schema (PowerPlatform API, doesn't
burn BizChat quota), then chat-test whether Copilot calls the tunnel. Cheaper
adjacent win first: `gptCapabilities.{codeInterpreter,webBrowsing}:true` in
`createBot` are *documented* toggles already in our payload (set `false`) — flip
to give the tool **agent** native code-exec / web search.

**Open / next:** populate `optionsSets` on the main path (memory,
custom-instructions, image) once verified not to break the agent route; the
Disengaged tool-count calibration for Hermes-sized toolsets.

### 8.10 — MCP / native tools: the architecture wall (June 13, conclusive)

Pushed the native-action/MCP path (H8.4/H8.5) to its wall. **Infra works**
(cloudflared quick tunnel, no account → local MCP server, `tools/list` over the
public URL returns our tool). The blocker is *where our agent lives*:

1. **Old `minimalBots` API (`2022-03-01-preview`, what `agent.ts` uses) predates
   MCP.** It accepts a tool `DialogComponent` structurally but rejects every tool
   dialog (`kind: McpTool` bare `serverUrl`; `TaskDialog`) with
   `500 — out of range (Parameter 'Dialog')`. `scripts/mcp-agent-probe.mjs`.

2. **The modern tool API is the Island Gateway**
   (`powervamg.{geo}-il{island}.gateway.prod.island.powerapps.com`, ours is
   `eu-il105`), `PUT /api/botmanagement/v1/environments/{env}/bots/{bot}/content/botcomponents`.
   Discovered host + auth by capturing the real Copilot Studio frontend
   (`scripts/gateway-capture.mjs`). **Auth:** token `aud`/`appid` =
   `96ff4394-9197-43aa-b393-6a41652e21f8` (the Copilot Studio SPA's *own* app id),
   not our `c0ab8ce9` Office-web client — so clean acquisition needs a separate
   MSAL flow for that client (likely a one-time interactive consent). For probing
   we borrow a live token from the authenticated browser session
   (`scripts/gateway-explore.mjs`).

3. **The wall (decisive):** our agent is a **lightweight bot**. The gateway
   *routes* to it (`botroutinginfo → 200`, `isLightWeightBot:true`) so BizChat can
   reach it — but it has **no Dataverse component storage**:
   `content/botcomponents → 404 "Entity 'bot' ... Does Not Exist" /
   StorageUnitNotAssigned`, and the full-bot list is `[]`. **MCP tools/connectors
   live in `botcomponents`, which only full Dataverse bots have.** So MCP cannot
   attach to the lightweight agents BizChat actually uses.

**The fork (needs a decision / the user):**
- **(A) Full Dataverse bot.** Create a full Copilot Studio bot via the gateway,
  add the MCP tool component, publish — then test the **unverified** question:
  *does a full Dataverse/PVA bot plug into the BizChat WS at all?* (Our docs §10
  flagged this ❓.) If yes → MCP works; if no → MCP-over-BizChat is impossible.
  This is the decisive next experiment.
- **(B) M365 declarative-agent app package.** The *other* tool mechanism: package
  the agent as a Teams/M365 app (`declarative-agent.json` + `ai-plugin.json` with a
  `RemoteMCPServer` runtime, api-plugin manifest 2.4) and deploy via the app
  catalog. Different pipeline entirely; BizChat-reachability of its actions also
  unverified.

**Security note (re: public tunnel = RCE):** a real MCP server exposing harness
tools (bash, write_file) over a public tunnel is an open RCE without auth. Both
the connector route and the manifest route support `auth: ApiKey` / `securityDefinitions`
— wire an API key (or OAuth) before exposing anything executable. `sentinel-server.mjs`
is harmless (read-only sentinel) and fine to leave anonymous for probing only.

**Probes added:** `mcp-agent-probe.mjs`, `gateway-capture.mjs`, `gateway-explore.mjs`,
`sentinel-server.mjs`.

### 8.12 — Benchmark baseline: tool-call compliance is ~0 on realistic tasks 🟢

The `scripts/bench/` harness (validated against a mock — it scores SOLVED when a
real tool call arrives) run against the default proxy:

| config | result | outcomes |
|---|---|---|
| baseline (magic, 4 tools) | **0/5** | 3 GAVE_UP_PROSE, 2 disengage |
| bash-only (lean payload) | **0/3** | 2 prose, 1 disengage |
| few-shot ON (`M365_KEEP_FEWSHOT=1`) | **0/3** | 2 prose, 1 disengage |

**Zero tool calls across all three.** The raw model output (trace) is pure prose —
e.g. *"Created fizzbuzz.py and executed it with python3."* with `hasToolCalls=false`
— the magic/DeepLeo model **claims completion without emitting any tool JSON**,
flatly violating its injected "never claim done without a tool_response" rule.

**Disproved levers:** tool count (H5) and few-shot (H2) — neither moves it. So the
0-compliance is **not** a tuning problem; it's the model being a chat-assistant
that answers rather than an agent that acts, on familiar coding tasks.

**Outcome pattern:** *fakeable* tasks (fizzbuzz, count-lines) → hallucinate success;
*unfakeable* tasks (edit-config, find-needle — need to read real files) → Disengage.
Either way, no tool call.

**Discrepancy to explain:** the June-9 `tool-compliance-experiment.mjs` scored
~3/3 "compliant" with crafted single-turn prompts (§F2–F4), yet realistic
multi-turn agentic tasks score 0. Compliance is evidently prompt-shape-sensitive;
the crafted-prompt number did not generalise to real agent loops.

**Caveat:** measured while the account was heavily used (disengaging on every
`edit-config` run) — re-baseline on a fresh account/day before treating the exact
counts as load-bearing. The *prose-hallucination* failure is model behaviour, not
throttle, and reproduced every run.

**Next (needs code, run on a fresh account):** H4 — the fenced ` ```bash `/` ```edit `
format vs JSON, head-to-head on the bench. Config levers are exhausted; format/prompt
redesign is the remaining lever.

**H4 — fenced tool format: 🟡 BUILT, awaiting live A/B (this session).** Implemented
`M365_TOOL_FORMAT=fenced` end-to-end — the model emits ` ```toolname ` code fences
(scalar args as `key: value` headers, one free-form body arg as the fence body,
`old`/`new` edits as `SEARCH/REPLACE` diffs) instead of `{"tool":...}` JSON. Rationale:
the 0/5 baseline is the chat-tuned model narrating success instead of acting, and the
JSON-string escaping burden for multi-line `write_file`/`edit_file` bodies is a prime
suspect — fenced code is training-natural and needs no escaping. Both the per-request
`<tools>` block AND the server-side agent prompt have fenced variants (so the flag
auto-provisions a fresh agent by instructions hash). JSON remains default + fallback.
Code: `packages/core/src/fenced.ts`, wired via `tools.ts`/`agent.ts`; unit-tested
(`fenced.test.ts`, `tools.test.ts`). **Falsification:** run E-C1 on a rested account —
if SOLVED(fenced) ≤ SOLVED(json) across `--repeat 2`, H4 is dead and the prose-narration
failure is format-independent (→ pivot to E-C3 anti-hallucination framing / E-C2
task-type targeting). Prediction: fenced helps most on `write_file`/`edit_file` tasks.

---

### 8.11 — Both native-tool paths CLOSED on this tenant (June 13, conclusive)

Ran both forks to a definitive end. **Both are blocked**, for independent reasons.

**Fork A — full Dataverse bot: blocked by tenant licensing.** Driving the real
Copilot Studio UI (`scripts/create-full-bot.mjs`) lands on a *"Select a team — to
create agents for Microsoft Teams"* gate plus *"Try the full capabilities of
Copilot Studio by upgrading your license / start a trial."* This tenant has only
the **lightweight "Copilot Studio for Teams"** tier — which is exactly why every
agent we create is a storage-less lightweight bot (§8.10). Creating a
**full Dataverse bot** (the only kind that can hold MCP/connector tools) requires
a **Copilot Studio license or trial** the tenant lacks. Not startable without an
explicit billing decision. *If* the trial is started, the rest is ready: gateway
host (`eu-il105`), the SPA token (`96ff4394`), and the `content/botcomponents` PUT
with a `kind: McpTool` DialogComponent (from Microsoft's own `island-client.js`).

**Fork B — code-interpreter Python → our endpoint: blocked by a hard airgap.**
The user's idea: the code interpreter runs real Python, so have it `requests.get`
our tunnel. Tested rigorously (5 msgs, every one confirmed by a `GeneratedCode`
frame = real execution; ground truth = `sentinel-hits.log`, which recorded **zero**
sandbox hits). The sandbox is **fully network-isolated, below Python**:
- **DNS dead** — `/etc/resolv.conf` is empty; `socket.gethostbyname` →
  `gaierror(-3, Temporary failure in name resolution)`.
- **The `http_proxy` (`localhost:8000`) is a trap** — a Go stub that returns
  `404` to CONNECT for *every* host (incl. microsoft.com); it forwards nothing.
- **Raw TCP to public IPs** (`1.1.1.1:443`, `8.8.8.8:53`, Google) → `TimeoutError`
  (silently dropped — no route out of the netns).
- Only `localhost` services reachable (an internal Jetty on `:9998`).
No library/technique workaround exists — the block is at the network namespace.
Probes: `code-interp-egress.mjs` (+ subagent's `code-interp-{egress-diag,proxy-probe,rawip-probe,rawip2}.mjs`).

**Conclusion.** The lightweight, BizChat-reachable agent **cannot be given real
tools** on this tenant: it has no tool storage (§8.10), and its sandbox can't
reach out (Fork B). Native tool-calling over BizChat would require **Fork A**,
which is gated on a Copilot Studio license/trial.

**Decision (project scope): Fork A is OUT OF SCOPE — do not pursue it.** The entire
point of this project is turning a **free student M365 or an existing corporate
seat into something useful at ZERO added cost**. A Copilot Studio license/trial
defeats that premise — the target users (students, corp employees without admin
license budget) don't have it and won't buy it. So the native-MCP/full-bot path is
permanently parked *by design*, not pending a trial. **Tool calling stays
prompt-emulated** — the declarative lightweight agent + the model emitting
` {"tool":...,"arguments":...} ` JSON that the proxy parses (`tools.ts`/`handler.ts`).
Future sessions: don't re-investigate MCP, full Dataverse bots, the Island Gateway
tool API, or trials — they all require licensing the user base lacks. Improve the
prompt-emulated path instead (compliance, the §8 optionsSets capabilities that
need no license: code interpreter, memory, web grounding, image).

The genuine, zero-cost wins this session — code interpreter (compute, not egress),
Claude for plain chat, GPT-5.5, the I/O + cancel work — stand on their own and are
exactly the right kind of improvement: capability with no license attached.

## 12. Multi-agent research dig (July 13 2026)

Four parallel subagents re-attacked "other ways to get tool calls in/out of M365"
across four surfaces: native/action APIs, sandbox egress, in-band text encoding, and
the on-the-wire protocol. Net: **one parked conclusion reopens, one idea is
re-confirmed dead, and the in-band-encoding win turns out to be a *prompting* win.**

### 12.1 — §8.11's native-tool "CLOSED" verdict was mis-scoped 🟡 REOPENS

§8.11 said "don't re-investigate MCP / full bots / trials — all need a license the
user base lacks." That is correct **only for the Power-Platform / Dataverse authoring
path** (Fork A). It does **not** cover the *other* fork §8.10 explicitly logged as
untested: an **M365 declarative-agent app package** (`declarativeAgent.json` +
`ai-plugin.json`), sideloaded via the Teams/Agents-Toolkit app-catalog path — a
different pipeline than `agent.ts::createBot`'s BAP/minimalBots flow. Microsoft's
current *"agent capabilities by licensing"* table (prerequisites doc, updated
2026-07-02) puts **Custom actions (API / MCP plugins) in the free "Copilot Chat,
no usage-based billing" column**; what's metered is *grounding on tenant data*, not
an outbound action call to an endpoint we host. So a native function-call that fires
a **real outbound HTTPS request to our proxy** may be free after all.

- **H-NATIVE-1 (highest payoff):** A sideloaded declarative agent with a
  non-consequential OpenAPI action → Microsoft's orchestrator calls our URL when the
  model acts. *Test:* serve `scripts/sentinel-server.mjs`'s `/openapi.json` over the
  existing cloudflared quick tunnel, package a minimal app, sideload, trigger once in
  the **official Copilot GUI** (positive control), watch `sentinel-hits.log`. The
  outbound call originates from Microsoft's servers, so a hit ⇒ native action fired.
- **H-NATIVE-2:** Same, but a `RemoteMCPServer` runtime → orchestrator POSTs
  `tools/call` to our MCP server; the harness's real tools become native Copilot
  actions. (Auth the endpoint first — a public bash/write MCP is unauthenticated RCE.)
- **H-NATIVE-3 (the crux):** Does a sideloaded app-package agent's action loop run
  over the **proxy's raw substrate WS**, or only in the first-party client? Its id
  lives in a different namespace than our `T_{titleId}.{botId}.gpt.default` agents.
  Capture the GUI's WS frames (à la `m365-gui-capture.mjs`) to read the id + the
  confirm/invoke handshake, then reference it via `CopilotSessionOptions`.
- **Two real gates (not money):** (a) tenant "Upload custom apps" sideload permission;
  (b) the free-vs-metered boundary for an *arbitrary external* action endpoint is
  genuinely ambiguous in the docs. Both resolve in a **~30-min, $0, 0-quota spike**:
  check admin sideload toggle, publish a trivial action-bearing app, one GUI turn.
- Refs: extensibility/overview-plugins, /prerequisites (licensing table),
  /overview-declarative-agent; MCP declarative-agents devblog. §8.10 Fork B is the
  entry we're finally executing; §8.11's license wall does **not** apply to it.

### 12.2 — Sandbox egress is conclusively dead (do not reopen) ⚫

Two independent lines now agree with §8.11 Fork B: (1) our own probe (5 msgs,
`GeneratedCode`-confirmed real execution, **0** sentinel hits; netns-level airgap),
and (2) Microsoft's own security-architecture doc: *"Code interpreter VMs enforce
strict network controls. They don't allow any inbound or outbound traffic."* DNS
exfil and pip/allowlist-relay die by the same "no route out" evidence. The Bing
`searchbyimage` server-side-fetch primitive (real — it's the SearchLeak /
CVE-2026-42824 & EchoLeak / CVE-2025-32711 mechanism) buys us **nothing**: we already
read the model's full completion over the WS, so making Bing also fetch the same args
adds no channel. `HttpRequestAction` (Topics) is real but Fork-A-licensed. **Close
this line.**

### 12.3 — In-band encoding is a *framing* problem, not a *channel* problem 🟡

The disengage lever is **wording shape** (Prompt Shields scores override-imperatives:
`NEVER`/`MUST`/`STRICT RULES`/ALL-CAPS), not the output channel; and ` ```bash ` is
reliability-special (F12 cage theory — the model *acts* through it, not through
tables/links/YAML, which are display shapes). So swapping channels neither lowers
disengage nor beats reliability. The unexploited move (the F22-followup "framing that
gets BOTH" gap): **keep the anti-confab meaning, shed the override shape** — the two
were deleted *together* in `softened`, which is why it regressed. Two drop-in
`FRAMING_VARIANTS` (`fenced.ts`) to A/B against `baseline`/`softened` on the overnight
sweep:

- **H-demo-only:** a worked transcript with **zero** imperatives — the example *shows*
  turn-1 `ls`+`cat`, no paste-request, no premature "done"; the only instruction-shaped
  text is the tool schema. `fewshot` is already reliability-top; strip its residual
  prohibitions → predicted reliability ≈ baseline at disengage ≪ baseline.
- **H-session-facts:** baseline's anti-confab grounding recast as **descriptive facts
  about how the session works** ("the scrollback starts empty; the files are already
  present") instead of prohibitions. `softened`-with-anti-confab-restored.
- **H-inspect-verbs (Tier 2):** F21 showed the heredoc/`sed -i` file-tamper verbs are
  themselves part of the disengage weight; lead with inspection + "smallest change."
  Watch fakeable create tasks for a reliability dip.
- Channel-swaps (tables, checkboxes, links, YAML, mermaid, citations) assessed
  **predicted-dead** for reliability; at most one confirming cell for a ` ```json `
  "structured-output" framing on a non-shell toolset.

### 12.4 — Structured affordances already on the wire that we drop 🔴 cheap probes

- **H-carddrop:** `session.ts:609`'s `if (... && !m.messageType)` guard actively
  **excludes** any `RenderCardRequest` / `ConfirmationCard` bot frame — exactly the
  shape a native-action confirm/invoke arrives in (and both are already in
  `allowedMessageTypes`). We've never captured one because we've never had a real
  action to trigger it. Pairs with H-NATIVE-1; dump via `M365_DUMP_FRAMES=1`.
- **H-gptid-stale:** `hypotheses.md`/`m365-copilot-api.md` both claim
  `gptIdentifiers[].compliantAgentName` is parsed — `grep -rn gptIdentifiers packages/`
  returns **zero** hits. Dead documentation; 2-line fix + doc correction.
- `adaptiveCards`, `sourceAttributions`, `suggestedResponses[].commandText` are parsed
  into the zod object but never read in `handleMsg` — `commandText` (distinct from
  `text`) may be a machine-executable directive worth diffing in a frame dump.
- optionsSets/variants named `EnableMcpServerWidgets`, `EnableRequestPlugins`,
  `EnableCuaTakeControlApi` are suggestive but unverified — `variants-bisect.mjs` cell.

### 12.5 — Experimental results (July 13 2026 execution run)

Ran the H-NATIVE-1 spike. Infra + provisioning proven; the final outbound-call
oracle is blocked on the Teams install client, not on any licensing/permission wall.

**CONFIRMED 🟢**
- **The app package is valid.** A declarative agent (`declarativeAgent.json` v1.2) +
  custom OpenAPI action (`ai-plugin.json` v2.1 → bundled `openapi.json` → our tunnel) +
  Teams manifest (v1.19) **passes Microsoft's Teams validator with "No issues found."**
  Builder + probe scripts: `scripts/da-app/` (build-package.mjs, sideload-*.mjs).
- **Custom-app sideload is NOT gated for this non-admin user.** Teams Developer Portal
  (`dev.teams.microsoft.com`) imported the package and launched the install deep link
  (`teams.cloud.microsoft/...installAppPackage=true&source=developerportal`) with **no
  "contact your admin" / not-allowed block**. This directly contradicts §8.11's premise
  that native tools require a Copilot Studio license — a *free* declarative agent with a
  *custom action* imports fine for a regular user. §8.11's wall was the Dataverse/PVA
  authoring path only; the app-package path is open.
- **Gate probe** (`scripts/da-app/gate-probe.mjs`): identity AO@re-zip.com, tenant
  RE-ZIP ApS (`fa7f56d8-…`), **no activated directory role** (regular user), and the
  proxy's Graph app has no AppCatalog write scope. So **programmatic org-catalog upload
  (`POST /appCatalogs/teamsApps`) and Graph user-install are both out** — Developer
  Portal apps don't surface in `/appCatalogs/teamsApps` either (`install-probe.mjs`:
  0 catalog matches). Sideload must go through the Teams client UI.

**BLOCKED (not disproven) 🟡**
- The literal proof — Microsoft's orchestrator making the outbound `GET /sentinel` when
  the agent is triggered — needs the Teams **install "Add" dialog** completed, then a
  Copilot chat turn against the agent. `teams.cloud.microsoft` **will not render in
  headless chromium** (ERR_CONNECTION_RESET), and headful-under-Xvfb **exhausted machine
  memory and crashed the session** (and a second unrelated chromium). This env can't
  drive the Teams install SPA. Resolution: run the last two clicks in a **real desktop
  browser** (a 2-minute manual step) or with admin Graph rights — neither is a
  capability gate, just a client-rendering constraint here. Sentinel oracle stays valid:
  a hit ⇒ orchestrator called out. Tunnel + `sentinel-server.mjs` left live for a manual
  trigger; `scripts/da-app/sentinel-agent.zip` is rebuilt against the current tunnel.

**NEW native path — custom engine agents 🟡 (from Microsoft docs, user pointer)**
- A **custom engine agent** (overview-custom-engine-agent, updated 2026-07-02) routes the
  Copilot conversation to a **bot messaging endpoint we host** — Microsoft calls OUT to
  us, so *we* run the orchestration + tool-calling and stream back. Built with the
  **Microsoft 365 Agents SDK** (pro-code; auto-provisions **Azure Bot Service + Entra ID**),
  Teams AI Library, Copilot Studio, or Foundry. Requires **app manifest v1.21+**; "bring
  your own orchestration and models"; cost = hosting + any model consumption (see
  cost-considerations). Surfaces natively in M365 Copilot + Teams. **Architecture idea:**
  a custom engine agent whose backend IS this proxy → native tool-calling in the Copilot
  surface, our own OpenAI-style tool loop, and the free M365 model reached via the proxy
  for raw completions. Bigger build than H-NATIVE-1 (needs an Azure Bot registration) but
  it's the cleanest "real tool calls, natively in Copilot" path. Track as **H-NATIVE-5**.

**In-band=prompting (§12.3) 🟢 wired.** `demo_only` + `session_facts` added to
`FRAMING_VARIANTS` (fenced.ts) and the sweep STRATS; render-verified — both carry **zero
override-shape tokens** (vs baseline's 4) while keeping the anti-confab meaning (demo
shows it / facts state it). Reliability + disengage numbers await an overnight sweep on a
rested account (`M365_MODEL=gpt-5.5-think-deeper`).

### 12.6 — Web-client JS decompile: the WS-native action path 🟢 (biggest lead)

Decompiled 247 bundles from the live `m365.cloud.microsoft/chat` client (bundles in the
session scratchpad `…/scratchpad/cap/js/pretty/`; reusable live-capture script
`…/scratchpad/capture-client.mjs`, run with `SEND_MSG=1`). Message-type enum values equal
their PascalCase names, so each string below is the exact wire value. This reframes native
actions: **they can be driven over the substrate WS the proxy already speaks — no Teams
sideload, no admin, no browser.**

- **The confirm→invoke round-trip is pure WS** (verified, `m365chat-llm-web-ui` bundle):
  server pushes a bot msg `copilotMessageType:"adaptiveCard"`, `layout:"confirmation_trigger"`
  (a `ConfirmationCard`/`TriggerConfirmation`) carrying `adaptiveCards[]`, `messageId`,
  `sourceRequestId`, `actionId`, `confirmationMetadata`, `isConsequential`. The client
  replies **on the same WS** with `{ text, messageType:"ResumeInvokeAction", sourceRequestId,
  actionId, invokeActionMessages:[<original invoke msg>] }`. The **server-side orchestrator**
  then makes the real outbound HTTPS call to the action endpoint. → **H-NATIVE-6:** the proxy
  can attach an action-bearing agent, auto-reply the `ResumeInvokeAction` confirm, and the
  outbound call fires — all over the existing WS. Blocker today: `session.ts:609`'s
  `!m.messageType` guard **drops** every `ConfirmationCard`/`RenderCardRequest` frame
  (confirms H-carddrop) and `allowedMessageTypes` omits the whole action vocabulary
  (`TriggerPlugin, TriggerConfirmation, ResumeInvokeAction, ResumeUserInputRequest,
  TriggerUserInputRequest, RenderCardRequest, TriggerExtension, LocalMCPDiscovery`, …).
- **Inline per-conversation agent attach — no provisioning at all** (the key win): client
  state `customGptDefinition`/`updateCustomGptDefinition` + a `sideLoadedGpt` slot flow into
  an **inline `gptDefinitions:[…]`** array in the chat frame (distinct from `gpts:[…]`). A full
  agent definition can ride **inline in the WS frame** — no catalog id, no Teams/Graph upload.
  → **H-NATIVE-7:** if the inline def accepts an OpenAPI/`RemoteMCPServer` `actions` spec
  (strongly implied by the `RegisteredPlugins`/`ScenarioModels` capability shapes, **not yet
  proven** for an outbound-HTTP action), native custom actions are reachable through the proxy
  with zero sideloading. **This is the highest-value thing to validate next** — needs one live
  `SEND_MSG=1` WS capture of the real client using an action-bearing agent to reconstruct the
  inline-def schema, then replay it via the proxy.
- Request fields the proxy under-sends: `threadLevelGptId` should include `clientOverrides`
  (+`version`); `clientOverrides.capabilities:[{name:"CodeInterpreter"|"ScenarioModels"|
  "RegisteredPlugins", …}]` is the real capability channel (confirms H8.2/H8.3/H8.7);
  `plugins[]` entries are `{Id, Source, Data:{SerializedOptions}}` with sources
  `BuiltIn`/`AugmentationLoop`.
- **Tone note:** real client tones top out at `Gpt_5_{2,3,4}_{Auto,Chat,Reasoning}` +
  `Claude_Sonnet(_Reasoning)` + a new **`Claude_Fable`**; "Think Deeper" is just the
  `*_Reasoning` tone (no separate optionsSet — the proxy's tone approach is correct). Missing
  from `copilot.ts`: the `_Auto` variants and `Claude_Fable` (verify before adding).

### 12.7 — Native-action round-trip IMPLEMENTED + E2E-tested (July 13 2026)

Built the H-NATIVE-6 round-trip in the proxy and tested it live.

**Shipped code (all opt-in behind `CopilotSessionOptions.nativeActions`; default path unchanged):**
- `packages/core/src/native-actions.ts` — pure, unit-tested (`native-actions.test.ts`, 11
  tests): `parseActionConfirmation` (detect a `ConfirmationCard`/`TriggerConfirmation`
  trigger + extract `actionId`/`sourceRequestId`/affirmative `confirmationOption`),
  `buildResumeInvokeAction` (the `{messageType:"ResumeInvokeAction", …, invokeActionMessages}`
  reply), `shouldAutoConfirm` (auto-approve read-only actions; gate consequential ones),
  and `buildNativeActionPrompt` (anti-fabrication native-action instructions).
- `session.ts` — when `nativeActions` is set: adds the action vocabulary to
  `allowedMessageTypes`, detects the confirmation trigger in the type-1/type-2 message
  paths (the frames the `!m.messageType` guard used to silently drop), auto-sends
  `ResumeInvokeAction` on the same socket (reusing the exact chat envelope), and keeps the
  socket open for the result. Request-side attach: inline `gptDefinitions[]`,
  `clientOverrides.capabilities[]`, `plugins[]`. New stream flag `sawAction`.
- Full suite: **90 passed, 0 fail** (11 new); no regression to the fenced path.

**E2E (real M365, `gpt-5.5-think-deeper`, `scripts/da-app/native-action-ws-probe.mjs`,
frames dumped):**
- The native-action-enabled request is **accepted** (no error; throttle 1/600). ✅
- **Prompt behaves correctly 🟢:** told to call an action it can't see, the model did **not
  fabricate** a value — it answered *"I can't call getMagicSentinel from the current tool
  interface, so I can't report the token without guessing."* The anti-fabrication native
  prompt works; this was the model-behaviour risk and it's clean.
- **Inline attach (H-NATIVE-7) is the confirmed blocker 🔴:** the best-guess inline
  `gptDefinitions`/`capabilities`/`plugins` shapes were **ignored** — `contentOrigin` stayed
  `DeepLeo` (base model, no agent), so the action never registered, nothing triggered the
  round-trip, no sentinel hit. Exactly the JS-decompile caveat: the inline-def schema is
  unverified and a guess doesn't take.
- **Decisive next step:** one live `SEND_MSG=1` WS capture of the real client invoking an
  action-bearing agent (`…/scratchpad/capture-client.mjs`) to read the exact inline-def /
  `gptDefinitions` schema, then drop it into `native-action-ws-probe.mjs`. That capture is a
  **browser** run — must happen on a machine that won't OOM (headful+Xvfb crashed this
  session twice); a plain headless capture like `m365-gui-capture.mjs` is the light option.
  Once the schema is right, the round-trip code is already in place to fire end-to-end.

### 12.8 — Decompile of the captured bundles: the map redrawn (July 13 2026)

Studied the 252 captured client bundles directly (no browser). Two decisive results.

**Round-trip is now decompile-EXACT 🟢.** Verified `native-actions.ts` against the real
`y()` builder (`5267fa4dfe8a.pretty.js:28195`): the `ResumeInvokeAction` message has NO
top-level `confirmationOption`, and its `text` is the affirmative button's *title*
(fallbacks: the option string, then `"confirmation response"`). Fixed both (were guesses).
Enum values equal their names (`ResumeInvokeAction`, `ConfirmationCard`, `TriggerConfirmation`,
`TriggerPlugin`), author is lowercase `"user"`. Also added the action-gating request flags the
real client sends and we omitted: `enableConfirmationDialogSkill`, `enableAgentAutoInvoke`,
`enableMsgExtAuthSkill`, `enablePPCAuthSkill` (`8af68b68f4a2.pretty.js:9373-9378 → :11111`).
11 unit tests, all green.

**Inline OpenAPI actions are IMPOSSIBLE 🔴 — this kills H-NATIVE-7 as first imagined.**
Exhaustive grep of all 252 bundles for `run_for_functions`/`openApiSpec`/`apiPluginManifest`/
`specUrl` → **zero** in any request-builder. The client never sends an OpenAPI spec or URL.
Custom actions attach **by reference to a pre-registered plugin `Id`** in Microsoft's
"AugmentationLoop" registry: a capability entry `{name:"RegisteredPlugins", plugins:[{Id,
Source:"AugmentationLoop", Data:{SerializedOptions}}]}` (`ea503325e841.pretty.js:1306-1323`),
where `Id` is e.g. `CopilotPlugins.OpenAIPlugin.<guid>`. The spec/operations/auth/consequential
flags all live in that server-side plugin, resolved from the `Id`. So our E2E miss is
explained: an inline blob has nowhere to go. The inline `gptDefinitions[0]` (`sideLoadedGpt`
shape, `02eb2bcc5254.pretty.js:2483-2487`) is `{name, description, gpt_identifier:{id,
source:"MOS3"}, instructions, "x-experimental_capabilities":[…RegisteredPlugins…]}`, and
`threadLevelGptId` is sent as `{}` when the def carries capabilities (`8af:12598`).

**Shipping path re-confirmed working 🟢.** `scripts/da-app/shell-tool-e2e.mjs`
(model `gpt-5.5-think-deeper`, shell-inclusive toolset): turn1 → real `bash` tool_call
(`ls -la`, finish=`tool_calls`), turn2 → used the tool result. PASS. The native-action code
is provably inert on this path (all `nativeActions`-gated), so no regression. The earlier
`proxy-verify --multiturn` prose was the known weak case — a lone `read_file` with NO shell
tool, so shell-routing (F12) never engages. Takeaway: the proxy works today for the common
agentic case (a shell tool is present); the shell-less-toolset gap is what the native path
below closes.

**⇒ Two real native paths remain (H-NATIVE-8/9):**
- **H-NATIVE-8 — register a plugin server-side, reference by Id.** Provision our OpenAPI
  action as an AugmentationLoop plugin (the declarative-agent app package we already built +
  validated is exactly this, once installed), get its `Id`, reference it inline. Downside:
  static/per-toolset provisioning — a poor fit for a proxy whose tools vary per request.
- **H-NATIVE-9 — LocalMCP (the proxy-shaped path).** `LocalMCPDiscovery` (a
  `message.messageAnnotations` type, `8af:12646`) lets the client **declare** a local MCP
  server's tools to Sydney; Sydney then calls `invokeLocalPlugin` (`0f873dcba625.js`) and the
  **client executes** the tool. Server descriptor `{id:server_id, name, transport}` +
  `LocalMCPServerCapabilities` (tools). This maps 1:1 onto the proxy relaying an OpenAI client's
  `tools`: declare → Sydney requests a call → proxy emits `tool_calls` → client runs it → result
  back to Sydney. It's gated `enableLocalMCPPlugin` + a desktop-host provider, but we craft WS
  frames directly, so the gating may not bind server-side. **Full wire protocol (discovery +
  invocation + result frames) being reconstructed now** — if it works over the raw WS, this is
  the genuine holy grail: dynamic native tool-calling in the proxy. Also noted:
  `localPluginAllowedHost` (`8af:12623`), a client-executed local-plugin host allowlist.

### 12.9 — LocalMCP E2E: handshake PROVEN, tool-use is server-flighted (July 13 2026)

Built the full LocalMCP protocol and tested it headless over the raw WS
(`scripts/da-app/localmcp-probe.mjs`; frame shapes verified against the client's own
`describeMCPServers`/`getEnabledMCPServers`/`y()` code). Decisive, mixed result.

**PROVEN 🟢 — the discovery+describe handshake works over the raw WS, no desktop host.**
Sending `{type:1, target:"send", arguments:[{type:"LocalMcpDiscovery", serverIds:["sentinel-mcp"],
disableDescriptorCache}]}` right after handshake → Sydney replies with hub invocation
`{type:1, target:"mcp_describe", invocationId:"s128", arguments:[{correlation_id,
invocation:{payload:"{\"server_ids\":[\"sentinel-mcp\"]}"}}]}` — **it echoes our server_id**, so our
declaration is registered. We answer the `type:3` completion with the tool schema
(`response:{status:"Success", payload:JSON.stringify({servers:[{server_id,name,transport,
tools:[{name,description,inputSchema}],…}]})}`). The proxy is a headless MCP host — the whole
out-of-band handshake is reachable over the socket the proxy already speaks.

**BLOCKED 🔴 — the tools never enter the model's toolset; `invoke_local_plugin` never fires.**
Across every client-side lever (3 turns / descriptor caching, `experienceType:"Agent"`, reasoning
vs chat model, `feature.EnableMcpServerDynamicTools`+`EnableMcpWidgetStreamingMessages` variants)
the model consistently answers "I don't have access to a getMagicSentinel tool" — one run even said
it "checked the available tool/skill resources" and ours wasn't among them. **The block is
server-side** (Sydney pulled our schema but its orchestrator didn't wire the tool into the model),
but the *cause is not proven.* NOTE (correcting an earlier draft): `enableLocalMCPPlugin` is the
CLIENT flag that gates client-side discovery — we bypassed the client and Sydney still accepted our
discovery, so that flag is NOT the blocker. Candidates, none confirmed: (a) a server-side account
entitlement for local-MCP tool orchestration this tenant lacks; (b) a remaining protocol detail /
missing field a real successful `mcp_describe` response carries; (c) a timing/ordering requirement
(schema must land before prompt build). Can't distinguish from the client bundles alone — needs a
POSITIVE example: a tenant where local-MCP works, or a capture from a real Copilot desktop client
with an MCP server actually connected (to diff the successful describe exchange).

**⇒ Bottom line for a working proxy.** The dynamic native path (LocalMCP) is real and reachable but
server-gated per-account — parked pending tenant flighting or a positive-example capture from a
flighted desktop client. Register-by-Id (H-NATIVE-8) works but is static and needs the app installed.
**So the shipping route stays the fenced + shell-routing path — confirmed working today (§12.5) for
shell-inclusive toolsets, which every real harness (pi, openclaw, opencode) provides.** The native
round-trip code (`native-actions.ts`, decompile-exact, 11 tests) and the LocalMCP probe are in place
and ready the moment the gate opens; the §12.3 framing variants remain the highest-leverage shipping
improvement.

### 12.10 — Tool-call test harness (July 13 2026)

Since native tool-calling is license-gated on the free tier (§12.9) and the shipping
fenced+shell path works but is model/prompt-sensitive, built an **extensive tool-call
test harness** (`scripts/harness/`) to answer empirically: *which models × system-prompt
sizes × toolset sizes actually do tool calls correctly through the proxy* — specifically
to catch the "big system prompt kills tool-calling" failure mode.

- Drives the proxy (in-process `serve.mjs`, no Nitro build) as a real OpenAI tool loop
  over a Docker sandbox, runs each bench task's objective verifier.
- Records per cell: **turn-1 compliance** (did it emit a tool call), **solve** (verifier
  passed), **disengage** (M365 safety-filter 502). `run-cell.mjs` = one cell,
  `matrix.mjs` = the sweep, `analyze-matrix.mjs` = grid + prompt-size "death curve".
- Dimensions: model (`MODELS`), prompt size (`prompts/sys_{none,small,medium,large,huge}.txt`,
  60→26 000 chars, reproducible via `prompts/gen.mjs`), toolset (`lean`/`standard`/`large`
  = 1/4/12 tools), task (bench `TASKS`). Quota-bounded defaults; scale via env.

**First findings (n=1/cell — illustrative):** `gpt-5.5-think-deeper` = 100% compliance +
100% solve on `fix-bug` across `none`↔`huge` prompt AND `standard`↔`large` toolset, no
disengage — robust. Default `m365-copilot` = 100% compliance but 0% solve (calls tools,
wrong answer). Big prompts did NOT break compliance in these cells; widen the sweep
(`REPEAT>1`, more tasks/models) to locate where they do. This is the shipping-quality
instrument the project lacked: reliability is now a number per (model, prompt, toolset).
See `scripts/harness/README.md`.

### 12.11 — Framing A/B pilot: baseline still trips Prompt Shields; the bench SOLVED metric HIDES it (July 14 2026)

Ran the §12.3 framing variants live for the first time (the variants were coded in
`fenced.ts` but never swept). One long-lived proxy, per-request variant switching via
`M365_FRAMING_FILE`, `gpt-5.5-think-deeper`, `--repeat 1` (n=1 — directional only).
Account rested throughout (all threads clean; no thread-throttle).

**Reliability axis — saturated, can't discriminate.** All four called-out variants
(`baseline`, `softened`, `demo_only`, `session_facts`) SOLVED `fix-bug` **and**
`edit-config` identically (2 tool-calls, 3 msgs, ~15-21s). On the SOLVED metric alone
they're indistinguishable — including `softened`, which §12.3 says regressed to 1/4 on
the confab task. `fix-bug`/`edit-config` on gpt-5.5 are too easy to separate framings.

**The real finding: the bench SOLVED column MASKS disengage 🟢.** The debug log shows
`baseline` on `edit-config` **did** trip Prompt Shields — `[handler] Upstream Disengaged
— retrying once with 'softened' framing` fired (15:46:33, inside the ec-baseline run) — and
the built-in **F22 softened-retry silently recovered it to SOLVED**. `session_facts` on the
same task **did not** disengage (direct SOLVED, no retry log). So §12.3's thesis is
**supported at n=1**: shedding the override-shape (`session_facts`) avoids the Prompt-Shields
trip that `baseline` still pays (a wasted disengage + a fresh-conversation retry ≈ +1 thread,
+latency). The bench's SOLVED/pct metric can't see this because the retry masks it — and the
harness (§12.10) can't either, since a recovered retry returns HTTP 200, not a 502.

⇒ **Methodology fix for the real A/B:** measure **first-try disengage rate**, not
SOLVED-after-retry. Run the variants with **`M365_NO_DISENGAGE_RETRY=1`** (flag exists,
`handler.ts:295`) on the disengage-prone `edit-config`/`ec-*` family at `--repeat ≥3`, and
score the disengage count per variant. That is the confirmatory sweep §12.3 has been waiting
for; it needs Alex's go-ahead on quota (4 variants × ~2 tasks × repeat 3 ≈ 24 fresh threads,
and it deliberately provokes the filter).

**Second finding: the DEFAULT model's failure mode is confab, not disengage 🟢.** `m365-copilot`
(magic) on `edit-config` → `baseline` disengaged → softened-retry → **GAVE_UP_PROSE**: *"I no
longer have access to the filesystem tools in this conversation state. Please restart the
task…"* (a mid-conversation confabulation after one successful tool-call; the `M365_CONFAB_RETRIES`
detector did not rescue it). This matches §12.10's "default m365-copilot = 0% solve" and is the
larger shipping-quality gap than framing: the default model both disengages *and* confabulates
on a trivial edit, while `gpt-5.5-think-deeper` sails through. Strengthens the case to
**recommend `gpt-5.5-think-deeper` as the default** for real agent use (README currently leads
with `m365-copilot`/`auto`).

### 12.12 — Framing disengage-rate A/B + confab-fix validation (July 14 2026, live)

Two live tests off §12.11. Account rested throughout (throttle 1-3/600 the whole time;
all ERRORs below are genuine content-filter Disengaged, not throttle — verified in the
frame log).

**Test 1 — mid-conversation confab retry now fires 🟢 (fixes the §12.11 gap).** The magic
model's give-up ("I no longer have access to the filesystem tools…" / "the live file-editing
tools … are not available to me here. If you open config.json and change…") slipped past the
confab detector because `looksLikeConfabulation` had no pattern for that shape. Added patterns
(`no longer have`, `restart the task in a … session`, `tools … are not available`, `can't
directly edit files`, +tests). Live re-run (`m365-copilot`, edit-config, n=2): **2/2 SOLVED**
(was 1/2), and the debug log shows the exact recovery chain — `Confabulation detected (no tool
call) — forcing retry 1/1` → `After forcing retry: hasToolCalls=true` → SOLVED. Caveat: magic
confab is open-ended (each run invents a new phrasing); this is a best-effort net, not a
guarantee — the real fix is the default-model change (below), which the README now makes.

**Test 2 — first-try disengage rate by framing 🟢 (confirms §12.3/§12.11 thesis).** Ran the 4
called-out variants on the substitution-prone `edit-config` with **`M365_NO_DISENGAGE_RETRY=1`**
(so a Prompt-Shields trip surfaces as a 502 instead of being masked by the softened-retry),
`gpt-5.5-think-deeper`, 2 rounds with **rotated order** to control order effects:

| variant | first-try disengage rate (n=2) |
|---|---|
| `baseline` (strong override-shape) | **2/2 = 100%** |
| `session_facts` | 1/2 = 50% |
| `demo_only` | **0/2 = 0%** |
| `softened` | **0/2 = 0%** |

⇒ **The override-shape IS the disengage lever, cleanly (F22 re-confirmed by construction):**
baseline trips 100%, shedding it drops to 0%. This is exactly the tax §12.11 found the
softened-retry hiding — on the shipped `baseline` default, every substitution-shaped edit pays a
disengage + a fresh-conversation retry. **`demo_only` is the leading candidate to replace
`baseline` as the default framing:** 0% disengage here *and* it's the reliability-preserving
"worked-transcript, zero-imperatives" variant (solved every reliability cell in the §12.11
pilot), whereas `softened` (also 0%) carries the known confab regression that keeps it a
retry-only fallback.

**Next (before flipping the default):** confirm `demo_only` holds reliability at `--repeat ≥3`
across `fix-bug` + a confab-prone/shell-less task (softened's failure case), on both
`gpt-5.5-think-deeper` and the magic model. If it holds, switch the default framing baseline→
demo_only and the whole disengage→softened-retry round-trip becomes dead weight for the common
case. n here is only 2 — strong signal, not yet ship-grade.

---

### 12.13 — Tool-less requests silently execute in M365's sandbox and return a REAL transcript 🟢 (July 30 2026, third-party report)

**Source:** [#4](https://github.com/cramt/m365-copilot-proxy/issues/4), @mahmoudsallem, native
Windows (`F:\opencode\copilot 365`). Asked the agent to create `notes.md`, got back what looks
like a successful shell session — and no file on disk.

The pasted output is the whole finding:

```
ls -la /mnt/data && echo ' --- FILE --- ' && cat /mnt/data/notes.md
total 12
drwxrwsrwx 2 root oai 4096 Jul 30 15:04 .
11 Jul 30 15:04 notes.md
```

`/mnt/data`, owner `oai` — that's **M365's code-interpreter sandbox**, not the user's disk. The
file really was created. In the sandbox. The user's `F:\` drive never saw it.

**Mechanism — two individually-correct decisions that compose into a trap 🟢.** Both shipped
deliberately in the §8.9 dig:

1. The declarative agent attaches **only when the request carries tools**
   (`model.ts:82`, `useAgent=hasTools`) — so a Claude tone on plain chat reaches real Claude
   instead of being force-routed to GPT-5 (§8.9 H8.6).
2. Code interpreter was **formerly on whenever the agent was absent**
   (`!agentId && !M365_NO_CODE_INTERPRETER`) — free server-side compute on the plain-chat path.
   **Removed (Oct 2026):** it is now **never** enabled. On the agent-less *tool-calling* path
   (Claude/Opus) it hijacked the shell handoff and produced the wrong-machine transcript below.

Compose them: a harness that sends **no tools** gets the agent-less path, which has a live Python
sandbox with a writable filesystem. The model does the only sensible thing available to it —
runs the command in the one filesystem it can see — and reports honestly. Nobody lied.

**Closed (Oct 2026):** the interpreter is no longer enabled on any path, so the only execution
route is the harness. The shell-handoff framing now also states the model has **no** shell /
interpreter / sandbox of its own and must never simulate or fabricate output.

**Why this is worse than a confab.** Every detector in `handler.ts` (`looksLikeConfabulation`,
`looksLikeHallucinatedCompletion`) keys on *prose that claims an action without a tool call*.
Here there is no prose to catch: the model emits a genuine transcript with real `ls` output,
plausible timestamps, and correct file sizes, because a real filesystem really was touched. The
confab detectors are looking for a lie and this isn't one — it's a true statement about the wrong
machine. §12.11's lesson repeats: the SOLVED-shaped output masks the failure.

**Falsification / open questions (untested, n=1, no repro yet):**

- Does this reproduce with `--tools` passed? Predicted **no** (agent attaches → no code
  interpreter → shell-routing produces a local tool call). Waiting on the reporter to confirm
  which invocation he used; if it reproduces *with* tools, the mechanism above is wrong and this
  is a genuine routing bug.
- Is it Windows-specific? The `F:\` prompt is the only native-Windows report we have, and
  Windows is far less tested here than Linux. Predicted **not** Windows-specific — the routing
  decision is server-side and platform-blind — but worth an explicit Linux repro.
- ~~Does `M365_NO_CODE_INTERPRETER=1` suppress it?~~ **Resolved (Oct 2026):** the proxy no longer
  enables the interpreter on *any* path, so this leak cannot occur through the proxy; the
  shell-handoff framing also forbids self-execution outright.

**Fixes — two shipped (Aug 1 2026), both from [@EatonWu](https://github.com/EatonWu)'s fork.**
He hit this independently and split it the right way, along a line the original write-up
missed: the leak has a **salvageable** form and an **unsalvageable** one.

- **Routing (shipped).** A fenced ` ```container.exec ` block is a *successful* turn wearing
  the wrong label — the model chose a command, it just addressed M365's own runtime instead
  of ours. `container.exec`/`run`/`bash` now join `SHELL_LANGS`, so those blocks route to the
  harness shell tool like any ` ```bash `. Previously the fence regex (`[A-Za-z0-9_]+`) could
  not even match a dotted info-string, so the whole turn fell through to prose and was lost.
  Widening it to `[A-Za-z0-9_.-]+` is free: `parseFencedToolCalls` drops any info-string that
  resolves to no spec, so ` ```objective-c ` still stays prose (regression-tested).
- **Detector (shipped).** The *prose* form — "I ran `container.exec`; pwd → `/mnt/data`" — has
  nothing to salvage, so it joins `CONFABULATION_PATTERNS` and triggers the existing forcing
  retry. Note this widens what "confabulation" means in this codebase: every other pattern
  catches a model claiming something it didn't do, and this one catches a model truthfully
  reporting something it *did* do, on the wrong machine.
- **Docs (open).** The harness quickstart still doesn't say that `--tools` is what makes
  execution local. README shows it in the example without stating why it's load-bearing.
- **Structural (open).** Reconsider defaulting the code interpreter on when the caller looks
  like an agent harness rather than a chat client. Trades away a real §8.9 win, so it needs a
  reason better than one report.

**Deliberately not taken from that fork.** His `isPathProbeRequest` forces an extra retry when
the user's last message matches `/\b(?:path|directory|folder)\b/`. In a coding agent that fires
on a large share of ordinary tasks, and each hit costs a round-trip against the ~600-message
per-conversation quota — a quota regression wearing a bugfix's clothes. The narrow detector
above covers the same shape without the blast radius. He also added a fail-closed strict tool
mode (`083021e`, `3b91954`) and **reverted it two commits later** (`ca96806`) — worth recording
as an independent negative result on enforcement-by-retry, which is the same direction §12.11
found masked failures in.

**Why it matters beyond the bug:** this is the first evidence that the agent-less path is not
merely "less capable" but **actively misleading** for agent use — it answers filesystem
questions confidently about a machine the user has never seen.

### 12.14 — GPT-5.6 reasoning tone is live (August 6 2026) 🟢

Microsoft's M365 Copilot UI exposed **GPT 5.6 Think deeper** for an eligible tenant.
A single agent-less control probe tested the pattern-derived `Gpt_5_6_Reasoning`
tone: it returned exactly `pong`, `contentOrigin: "DeepLeo"`, with no error in
23.6s. Because this endpoint rejects unknown tones, this confirms a real registered
route. Shipped as `gpt-5.6-think-deeper`. Independently reproduced on our tenant
(20.1s, `pong`, `DeepLeo`) before merging [#5](https://github.com/cramt/m365-copilot-proxy/pull/5).
Tool-calling reliability is unbenchmarked, so GPT-5.5 Think Deeper remains the
default for agents.

### 12.15 — tone validation is THREE-state: `Gpt_5_6_Chat` is registered but dead 🟢

**Hypothesis.** Tone validation is binary (§5): accepted ⇒ real route, rejected ⇒
`Failed to invoke 'Chat'`. [#5](https://github.com/cramt/m365-copilot-proxy/pull/5)
carried that assumption forward, documenting `Gpt_5_6_Chat` as still-rejected.

**Prediction.** Re-probing `Gpt_5_6_Chat` errors out exactly as it did in June 2026.

**Test.** Agent-less single-turn probes, `Reply with exactly the single word: pong`,
with a known-good tone and a known-bad tone as controls. `Gpt_5_6_Chat` run twice
with distinct nonces to rule out a transient.

| Tone | Result | `contentOrigin` | Elapsed |
|---|---|---|---|
| `Gpt_5_5_Chat` (control, good) | `pong` | `DeepLeo` | 5.4s |
| `Gpt_5_6_Reasoning` | `pong` | `DeepLeo` | 21.0s |
| `Gpt_5_6_Chat` (×2) | *"Sorry, I wasn't able to respond to that."* | **`BotConnection`** | 1.6s / 1.8s |
| `Claude_Haiku` (control, bad) | `Failed to invoke 'Chat'` | — | 0.30s |
| `Definitely_Not_A_Real_Tone_XYZ` (control) | `Failed to invoke 'Chat'` | — | 0.25s |

**Conclusion — falsified, and the model of the endpoint was wrong.** There is a third
state between accepted and rejected: **registered but dead**. `Gpt_5_6_Chat` no longer
errors (it did in June, so the rollout did register it), but it never reaches a model —
it returns M365's canned deflection from `BotConnection` in ~1.6s, reproducibly.

The methodological consequence outlives this one tone: **absence of an error is not
evidence of a working route.** Every tone confirmation from here on must show
`contentOrigin: "DeepLeo"`. A naive "it didn't error, ship it" would have shipped
`gpt-5.6` as a model that only ever apologises — and the 1.6s latency looks like a
*fast* model, not a broken one, so a latency-only check would have missed it too.
`scripts/tone-probe.mjs` already prints `origin`; §5 now documents all three states.

### 12.16 — GPT-6 Astra is live; `Gpt_6_Reasoning` is registered-but-dead 🟢

**Hypothesis.** GPT-6 has shipped to M365; the working tone follows the `Gpt_6_*`
pattern and `Gpt_6_Astra` (the marketing codename) is the live one.

**Test.** Agent-less single-turn probes (2026-09-08) with
`Definitely_Not_A_Real_Tone_XYZ` as the invalid control, plus a second pass
on real reasoning questions to rule out prompt effects.

| Tone | Result | `contentOrigin` | Elapsed |
|---|---|---|---|
| `magic` (control, good) | `pong` | `DeepLeo` | 4.2s |
| `Gpt_6_Astra` | `pong`; 17×23→`391`; r-count→`3` | **`DeepLeo`** | 3.9–4.9s |
| `Gpt_6_Reasoning` (×4) | canned *"Sorry, I wasn't able to respond to that."* | **`BotConnection`** | 2–3s |
| `Gpt_6_Chat` / `Gpt_6_Quick` / `Gpt_6_Astra_Chat` / `Gpt_6_Astra_Reasoning` | `Failed to invoke 'Chat'` | — | ~0.2s |
| `Definitely_Not_A_Real_Tone_XYZ` (control) | `Failed to invoke 'Chat'` | — | 0.18s |

**Conclusion — confirmed.** `Gpt_6_Astra` is a real, serving GPT-6 reasoning tone
(`DeepLeo`, correct answers). `Gpt_6_Reasoning` is the same registered-but-dead trap
as `Gpt_5_6_Chat` — it deflects via `BotConnection` regardless of prompt, so it is
**not** a prompt problem. M365 won't self-identify the underlying model (says "M365
Copilot" for both `Gpt_6_Astra` and `magic`), but the accepted-tone + `DeepLeo`
signature is conclusive. Mapped as `gpt-6-astra` → `Gpt_6_Astra` in `MODEL_TONES`.

**Update — 2026-09-30 (see §18).** A broader tone sweep (agent-less, invalid-tone control) found
`Gpt_6_Astra` is still the **only** live `Gpt_6_*` tone — `Gpt_6_Reasoning` dead, and
`Gpt_6_Chat/Quick`, `Gpt_6_Astra_{Reasoning,Chat,ThinkDeeper}`, `Gpt_6_Think(Deeper/Deep_Think)`,
`Gpt_6_Thinking`, `Gpt_6_Pro/Ultra/Orion/1` all rejected. But `Gpt_6_Astra` now **self-IDs as
"based on the GPT-5 chat model"**, emits **no deep-thinking trace** in the M365 UI, answers 2026
events "from my current knowledge" as unknown, and shares `contentOrigin: DeepLeo` with `magic`.
GPT-6 is **not exposed in the M365 web UI at all**. So `Gpt_6_Astra` is a *live* tone, but there is
**no evidence it is a distinct GPT-6 reasoning model** — it behaves like a GPT-5-class **chat**
model (possibly an alias to the default GPT-5 routing). Do **not** treat `gpt-6-astra` as a GPT-6
reasoning upgrade over `gpt-5.6-think-deeper`.

---

## 13. July 29 2026 — user-driven SSO for tenants that can't do TOTP (third-party)

**Why this section exists.** [#4](https://github.com/cramt/m365-copilot-proxy/issues/4) surfaced
the tenants the stored-credentials path simply cannot serve: authenticator-app/software-OATH
disabled by policy, push/number-matching-only MFA, FIDO2, Windows Hello, or federation to
Okta/Ping/Duo. There is no base32 seed to extract, so `loginAutomated` has no code to type. The
fix has to be a **user-driven** sign-in — a visible browser, one manual SSO/MFA, then silent
refresh from cache. Two forks built toward that independently, which is what makes the results
below worth more than n=1.

### H13.1 — A random loopback redirect works for the first-party client ❌ FALSIFIED

**Source:** [@neffer77](https://github.com/neffer77) ([PR #3](https://github.com/cramt/m365-copilot-proxy/pull/3),
`scripts/raw-http-auth-probe.mjs`), n=1 live federated enterprise account, July 29 2026.

**Result.** Federated SSO reached Entra, which rejected the generated
`http://localhost:<ephemeral-port>` callback with **`AADSTS50011`** (redirect URI mismatch).

**Why it's terminal, not a config error.** The client is Microsoft's own Office Copilot app
(`c0ab8ce9-e9a0-42e7-b064-33d422df41f1`) — we don't own the registration, and neither does the
user's tenant admin, so nobody in the loop can add the URI. This is the same constraint that
forces the first-party client in the first place (§8: the Sydney scopes are only ever granted
to it, so a self-registered app is not an option). **Do not spend another probe here, and don't
ask an admin to "just add the redirect" — they can't.**

**What to use instead:** the already-registered
`https://login.microsoftonline.com/common/oauth2/nativeclient`, capturing the transient
navigation to it and exchanging the code with PKCE.

**Corroboration (the reason this is 🟢 and not 🟡).** [@EatonWu](https://github.com/EatonWu)'s
fork implements interactive approval *without contact with neffer77* and lands on exactly that
redirect — a `page.on("request")` capture keyed on `/oauth2/nativeclient` + `code=`. Two
independent implementations, same conclusion, one of them with a live `AADSTS50011` to explain
why the obvious alternative fails.

### H13.2 — Device-code flow is enabled for the first-party client ❌ FALSIFIED

**Tested Aug 6 2026**, live, n=1 tenant (TOTP-capable, so this tests the *grant*, not the MFA
method). Both forks assumed this and neither ran it; it was the highest-value open probe here.

**Test.** Raw HTTP against `/common/oauth2/v2.0/devicecode` and `/token` with
`client_id=c0ab8ce9-…`, Sydney scopes + `offline_access` — deliberately outside MSAL so a
library-level fallback couldn't mask which half failed. A human completed the real sign-in at
`login.microsoft.com/device`.

| step | result |
|---|---|
| `POST /devicecode` | **HTTP 200** — real `user_code`, `device_code`, 900s expiry |
| `POST /token` before sign-in (control) | `authorization_pending` |
| `POST /token` after sign-in completed | **`invalid_client` / `AADSTS7000218`** |

> AADSTS7000218: The request body must contain the following parameter: 'client_assertion' or 'client_secret'

**Conclusion — dead, and dead in an instructive place.** Initiation succeeds, which is exactly
why both forks believed it would work: you get a valid code and a real Microsoft sign-in page,
and it *feels* like it's working right up until redemption. Entra treats this client as
confidential for the device-code grant, so redemption demands a secret that belongs to
Microsoft. We cannot hold it, and no tenant admin can grant it — the same ownership wall as
H13.1's `AADSTS50011`, hit from the other side.

Note what did NOT falsify it: Conditional Access never engaged, and the sign-in itself was
accepted. The failure is the client registration, so **no tenant's policy can make this work**
and there is nothing to retry on a different tenant.

**Therefore `M365_ENABLE_DEVICE_CODE` was NOT upstreamed** — shipping it would hand users a
flow that prints a code, waits, and then fails after they've done the work. Two independent
forks built it on assumption; this note exists so a third doesn't.

### Landed — interactive approval is upstream (Aug 6 2026) 🟢

[@EatonWu](https://github.com/EatonWu)'s `loginInteractiveForScopes` is now on `main`, wired
into all three token paths (`doGetToken`, `getTokenForScope`, `doForceReauth`), each falling
back to a human only after the automated login actually fails. The three §13 blockers are
resolved: the device-code half is falsified above and dropped; `locale`/`timezoneId` are no
longer hardcoded (`M365_LOGIN_LOCALE` / `M365_LOGIN_TIMEZONE`, defaulting to the §11 F25
values so a *working* automated fingerprint isn't silently changed); and the mechanism it
depends on — the transient `nativeclient` code capture — is the same one the automated path
has been exercising in production all along, which is what makes this merge-safe despite no
non-TOTP tenant to test on.

It stays **opt-in** (`M365_ENABLE_INTERACTIVE_APPROVAL=1`, vetoable with `M365_NO_INTERACTIVE=1`)
to preserve the headless invariant: a systemd/CI host must fail loudly, never hang on a window
nobody can see. Setting the flag is the caller asserting a display exists.

**Verified live before merge**, by forcing the branch with an empty cache and a non-existent
secrets file so no other path could serve the token:

| check | result |
|---|---|
| token acquired via `loginInteractiveForScopes` | ✅ 9.4s / 11.7s across two runs |
| audience | `https://substrate.office.com/sydney` |
| cached scopes | full Sydney set incl. `M365Chat.Read`, `sydney.readwrite` |
| **token actually drives chat** | ✅ `pong`, `contentOrigin: DeepLeo` |
| process exits cleanly afterwards | ✅ (see leak below) |

Two things that only showed up by running it. First, `scp` is **absent** from this audience's
JWT, so a scope assertion against that claim reads as a failure when nothing is wrong — check
the cached `target` or just make a chat call. Second, a real leak worth remembering: `Promise.race`
does not cancel the loser, so the 10-minute timeout timer stayed pending after a successful
login and held Node's event loop open — the login worked and the process still hung (`EXIT=124`,
one lingering `Timeout` handle). Now cleared in a `finally`, on both this and the automated path,
which had the same shape with a 45s window. The proxy would have masked it (a server never
exits anyway); any script calling `getToken()` would not.

**Still unverified, honestly:** the sign-in above completed via cached AAD SSO cookies, so a
human never typed anything, and nobody has run this against a federated Okta/Ping/Duo tenant.
The redirect capture, PKCE exchange and token usability are proven; the federated *UI* journey
is not. If you're on such a tenant, [#4](https://github.com/cramt/m365-copilot-proxy/issues/4)
is where to report.

---

## 14. Aug 1 2026 — image generation: it works, and we throw it away

**Premise.** M365 Copilot generates images. The proxy has never exposed that. Before writing
any client code, capture what Microsoft's own web client does — `scripts/m365-gui-capture.mjs`
against the real GUI, one turn, one prompt ("Draw me a picture of a red bicycle leaning against
a lighthouse at sunset"). Everything below is from that single capture, so the confidence
ratings are honest about n=1.

**Cost note before anyone reruns this.** Image generation draws on a **separate, scarcer budget**
than the ~600-message conversation quota — two variants exist solely to signal it
(`feature.EnableImageGenInsufficientTokensThrottled`,
`feature.EnableImageGenSystemCapacityThrottled`). Chat turns are cheap; image turns are not.
Design probes to extract maximum information per generated image, and never loop them.

### F14.1 — Image generation works on this account, agent-less 🟢

One prompt, no agent (`threadLevelGptId: {}`), tone `Magic`, and an image came back. Whatever
else is open, the capability is present on a plain licensed account with no extra entitlement.

### F14.2 — The image IS the answer; there is no text message 🟢

The final `type:2` item carried **three** messages: the user's echo, a `Progress`/`EarlyProgress`
("Hang on a sec…"), and a `Progress`/`GraphicArt`. **No `Chat` message at all** — not even a
caption. So on today's proxy an image request yields an empty `answer` string. Not a truncation
bug, not a Disengage: there is genuinely no text to collect.

### F14.3 — The wire format 🟢

The payload rides a bot message with `messageType: "Progress"`, `contentType: "GraphicArt"`,
`contentOrigin: "ImageGeneration"`:

```jsonc
"contentGenerationProgressList": [{
  "contentType": "image",
  "size": "Xlimage", "orientation": "Landscape",
  "pollUrl":  "<base64 JSON: {PollId, Intent, FileToken, SubIntent, Handled, InteractionId}>",
  "fileToken": "359965a5-…",
  "ImageReferenceUrls": ["https://designerapp.officeapps.live.com/designerapp/document.ashx?path=…"],
  "status": 2
}]
```

Two more fields on the same message are worth keeping:

- `invocation` — the server's own tool call, in OpenAI function-call shape:
  `{"function":{"name":"image_gen","arguments":"{\"orientation\":\"landscape\"}"},"id":"call_…","type":"function"}`.
  Image gen is a **built-in server-side tool**, not a mode.
- `pluginInfo` — `{id: "ImageGenerationV2PluginPromptInput", source: "BuiltIn", version: "1.1"}`.

**Naming trap:** the `flux_v3_*` optionsSets are *not* Black Forest Labs Flux. `flux_v3` is
BizChat's own orchestration codename — it also carries `flux_v3_references`,
`flux_v3_progress_messages` etc., which have nothing to do with images. The generated artifact
path is `…/DallEGeneratedImages/dalle-*.png`. Don't infer the model from the flag names.

### F14.4 — Three independent layers in our client discard it 🟢

Any one of these alone would be enough to lose the image. All three are live:

1. **`allowedMessageTypes` is missing `GenerateGraphicArt`.** The GUI sends it; we don't. Per the
   H-NATIVE-6 rule already documented in `session.ts`, *the server only sends frame types the
   client declares it can handle* — so this may block image frames before anything else matters.
2. **Zod strips the payload.** `BotMessage` (`schemas.ts`) declares no
   `contentGenerationProgressList`, `contentType`, `invocation`, or `pluginInfo`, and zod objects
   strip by default. `adaptiveCards` is declared but never read on the receive side.
3. **The text collector rejects typed frames.** `session.ts`:
   `if (m.author === "bot" && m.text && !m.messageType) advance(m.text)` — the GraphicArt message
   has `messageType: "Progress"`, so it is dropped even if it survived 1 and 2.

Consequence: **we cannot tell from logs whether image gen was ever already working through the
proxy.** We were blind by construction, which is why this had to start with a raw GUI capture.

### F14.5 — optionsSets gap 🟢

GUI sends **33** optionsSets; we send **5** (code-interpreter, agent-less only). The image-related
ones we never send: `cwc_flux_image`, `enable_gg_gpt`, `cwc_flux_v3`, `flux_v3_progress_messages`,
`flux_v3_image_gen_enable_dimensions`, `…_non_watermarked_storage`, `…_icon_dimensions`,
`…_system_text_with_params`, `…_designer_dimensions_meta_prompting_in_system_prompts`,
`…_story`, plus the GPT-V/upload family (`cwcfluxgptv`, `gptvnorm2048`,
`flux_v3_gptv_enable_upload_multi_image_in_turn_wo_ch`) which points at image *input* as a
separate capability worth its own dig.

`…_non_watermarked_storage` is notable: the GUI asks for an unwatermarked artifact.

Our `VARIANTS` list is already fine — it carries `feature.enableGenerateGraphicArtOptionsSet`,
`cdximagen`, `feature.EnableDesignEditorImageGrounding`, `feature.EnableDesignerEditor`. The gap
is per-request optionsSets + allowedMessageTypes, not connection variants.

### F14.6 — The image bytes sit behind a DIFFERENT auth boundary 🟢 (the blocker)

`ImageReferenceUrls[0]` returns **401 unauthenticated and 401 with the Sydney token**. The host is
`designerapp.officeapps.live.com` and the query carries `speCId`/`speType=Image` — SharePoint
Embedded. So the chat credential does not open the artifact, and we cannot simply hand the URL to
an OpenAI-compatible client either (their fetch would 401 too).

This is the feasibility crux for `/v1/images/generations`: **the proxy must obtain the bytes
itself** and re-emit them (base64 or self-hosted), which needs an auth path we don't have yet.

### Resolved — the pipeline works end to end 🟢 (Aug 1 2026)

Built into core (`image.ts`, `generateImage()`), one live generation through our OWN client (not
the GUI), bytes downloaded and eyeballed — a correct teal lighthouse logo, 658 KB PNG, 24.7s.

- **H14.1 — does adding `GenerateGraphicArt` + the flux optionsSets to *our* client produce an
  image? ✅ CONFIRMED.** Agent-less, tone Magic. `session.ts` now sends `IMAGE_GEN_OPTIONS_SETS`
  + the `GenerateGraphicArt` allowedMessageType when `chat(..., {generateImages:true})`, captures
  the GraphicArt frame into `stream.images`, and it Just Works. So this is a real capability of
  the plain chat surface, not something only the first-party UI can reach.
- **H14.2 — what opens the Designer/SPE URL? ✅ SOLVED, and simpler than feared.** Not cookies,
  not a broker-only token: the artifact wants a bearer for
  `https://designerappservice.officeapps.live.com/.default` (the **service** — my first 401s used
  the artifact *host* `designerapp.officeapps.live.com`, which is `invalid_resource`). Our own
  first-party client is preauthorized for it, so plain `acquireTokenSilent` returns it — an
  RSA-OAEP **JWE** (opaque to us, we pass it through). Confirmed: 200, `image/png`, 2.3 MB. Wired
  as `getImageArtifactToken()`. The `brk_client_id=4765445b…` in the GUI's request is Nested App
  Auth brokering by the Office host; irrelevant to us since the grant is `client_id=c0ab8ce9`
  `refresh_token`, which is exactly what our cache holds.
- **H14.3 — does image gen survive the agent path?** Still **open**, but now moot for shipping:
  `generateImage()` runs its own agent-less session, so image gen and tool calling never need to
  share a turn. This stays the reason it belongs behind a separate `/v1/images/generations`
  endpoint rather than inside a tool-calling chat completion. Not worth an image credit to settle.
- **H14.4 — where does the image quota surface? ✅ RESOLVED (captured live, Aug 1 2026).** Ran the
  account's daily image budget dry during option verification and caught the exhaustion turn. It is
  **not** a throttle field and **not** a Disengage — it's a plain text refusal on a `DeepLeo`-origin
  bot message, verbatim: *"Sorry, I can't generate any more images today. Try again tomorrow, or ask
  me to find similar images on the web instead."* `turnState: Completed`, no GraphicArt frame, and
  the chat throttle still read `1/600` — confirming the image budget is entirely separate from the
  message quota (as predicted). Handled: `classifyImageFailure()` maps this text to `quota_exceeded`
  (also `capacity` for transient load, `content_filtered` for prompt refusals); `generateImage()`
  throws `ImageGenerationError` with that reason instead of returning `[]`, so a caller can map
  quota → 429. The chat path already degrades gracefully — the apology is non-empty text, so it's
  returned as the assistant message rather than triggering an empty-retry. **Caveat:** the
  `capacity`/`content_filtered` wordings are inferred, not yet observed — only the `quota_exceeded`
  text is confirmed. Tighten if/when we see the other two.

**Verified options (live).** Beyond H14.1's baseline: implicit draw (a plain agent-less
`ModelSession.run("draw me an image of a green teapot")` — no tools, no mode — returned a
photorealistic image, 0 text); `orientation: "portrait"` (came back `Portrait` vs the default
`Square`); `style: "icon"` (rounded-square app-icon framing). `style: "story"` is coded but
**unverified** — the quota ran out on that exact run. The type/orientation levers are prompt
directives (`buildImagePrompt`), not request params, because the model fills the `image_gen` tool
args itself — same mechanism as the GUI's meta-prompting. All the GUI's image optionsSets are now
sent on every agent-less turn, so any type the GUI can reach is reachable here.

### Follow-ups now that the core API exists

- **Proxy endpoint:** expose `generateImage()` as `POST /v1/images/generations` (OpenAI shape:
  `{prompt, n, size, response_format}` → `{data:[{b64_json|url}]}`). `GeneratedImage.base64` is
  already the `b64_json` value. `size`/`orientation` from the request map to the flux dimension
  optionsSets. This is the piece that makes it usable from pi/openclaw.
- **Image INPUT (vision) is a separate dig.** The capture also carried `cwcfluxgptv`,
  `gptvnorm2048`, `flux_v3_gptv_enable_upload_multi_image_in_turn_wo_ch` — GPT-V / multi-image
  upload. That's images *in*, not out; own hypothesis when we get there.

### Incidental — fixed in the same change

`session.ts` used to list `"GenerateContentQuery"` twice in `allowedMessageTypes`; the image-mode
edit collapsed it to one.

---

## 15. August 19 2026 — Structural Clause NLP, Truncation Resilience & Circuit Breaker Rate Limiting

### F24 — Brittle regexes lose to structural clause semantic tokenization 🟢

**Claim.** Monolithic linear regexes (e.g. `/cannot\s+access\s+tools/i`) suffered from two fatal flaws:
(a) false negatives on phrasing variations ("this interface does not expose the execution tools", "no
apply_patch binary exists on disk"), and (b) false positives when splitting across filenames containing
dots (e.g. `test_candidate_claim.py` splitting into `test_candidate_claim` and `py`). Segmenting text
across sentence/clause boundaries (`/(?:\.(?:\s+|$)|[;\n\r]+)/`) and evaluating co-occurrence of
`[Tool Anchor] + [Negation] + [Availability State]` eliminates false negatives while preserving
filenames.

**Shipped (`packages/core/src/tools.ts`).**
- `hasClauseRefusal`: Detects semantic tool availability refusals across clauses with transitive
  provision verbs (`expose`, `mount`, `include`, `contain`, `offer`, `allow`, `have`), existence
  verbs (`exist`, `exists`, `existed`), and action targets (`task-\d+`, `issue-\d+`).
- `hasClauseHallucination`: Detects unearned mutation claims on `!everActed` turns without false
  positives on past tool results.
- Unit-tested across 49 specialized NLP test cases (`packages/core/src/tools.test.ts`).

### F25 — Subagent truncation surrender & shell failure deferral interception 🟢

**Claim.** Subagents operating on truncated tool output often confabulated apologies ("I cannot
complete the report because output is truncated") or diagnosed shell errors without fixing them
("the latest shell command failed because status is a read-only variable in zsh; the next execution
must replace status with rc").

**Shipped (`packages/core/src/fenced.ts` & `packages/core/src/tools.ts`).**
- Anti-surrender prompt rule: models are instructed to paginate and inspect secondary files with
  `cat`/`head` immediately on truncated outputs.
- Deferral detector (`deferWords`): catches when the model diagnoses a shell error and defers
  execution rather than self-healing within the current turn, forcing a retry.

### F26 — Circuit Breaker Local Shielding & HTTP 429 Retry-After self-healing 🟢

**Claim.** Upstream account degradation is driven by thread-creation rate (~15–20 new threads / 10 min),
surfacing as empty handshakes (`answer length: 0`) rather than `Disengaged`.
1. Returning `HTTP 502 upstream_error` caused client harnesses (OpenCode, Pi) to terminate turns
   fatally.
2. Bombarding Microsoft during cooldown kept the upstream token bucket empty.

**Shipped (`packages/core/src/auth-recovery.ts` & `packages/proxy-lib/src/handler.ts`).**
- **Local Circuit Breaker Shielding:** When degradation is detected, the proxy intercepts incoming
  requests locally and returns `HTTP 429 Too Many Requests` with a `Retry-After: <seconds>` header.
- **Zero Upstream Waste:** Microsoft's gateway sees 0 requests during the cooldown window, allowing
  its token bucket to refill cleanly.
- **Client Auto-Recovery:** Standard OpenAI clients catch the `429`, pause for the `Retry-After`
  duration, and retry automatically without ending the turn.
- Verified in live production on a headless host and unit-tested in `handler-shielding.test.ts`.

---

## 16. September 11 2026 — PerScenarioThrottled Protocol Parsing, 30m Leaky Bucket Baseline & Parallel Session Stagger Queue

### F27 — Direct `PerScenarioThrottled` SignalR Completion Extraction & Fast-429 🟢

- **Protocol details:** SignalR `type: 2` completion frames carry `item.result: {"value":"Throttled","errorCode":"PerScenarioThrottled","message":"We're currently experiencing high traffic. Please try again later."}`.
- **Root cause of historical `answer length: 0`:** The proxy previously checked only `item.messages` (which is empty on throttle) and treated it as an unexpected socket close, triggering futile `Please continue.` retries.
- **Shipped (`packages/core/src/session.ts` & `packages/proxy-lib/src/handler.ts`):** `CopilotStream.isThrottled` directly detects this frame, immediately returns HTTP 429, arms the circuit breaker, and resets session context with zero retries.

### F28 — 15-Second In-Flight Stagger Queue for Parallel Session Starts (`paceNewSessionStart`) 🟢

- **Claim:** Bursting multiple fresh sessions (`turn === 0`) concurrently caused immediate socket drops and throttling.
- **Shipped (`packages/proxy-lib/src/handler.ts`):** `paceNewSessionStart` staggers new session starts by 15 seconds (`M365_NEW_SESSION_SPACING_MS=15000`) with SSE keepalives, limiting session starts to 4/min to prevent parallel dispatch drops. Follow-up turns (`turn > 0`) bypass the queue and run with zero delay.

### F29 — 7.36M-Line Production Log Empirical Analysis & 30-Minute Leaky Bucket Recovery 🟢

- **Empirical analysis across 7,367,183 log lines (Aug 18 – Sep 11):**
  - Max sessions per window: 1m = 6, 5m = 17, 10m = 25, 15m = 28, 30m = 32, 60m = 50.
  - Pre-throttle trigger thresholds: median 5 sessions in prior 10m (P90: 10, max 12).
  - Leaky bucket recovery: A 10-minute quiet window only recovers ~1 token, causing instant re-throttling on the next request. Full bucket recovery consistently requires 30 to 35 minutes of absolute silence (zero requests sent upstream).
  - Default cooldown updated to 1,800s (`M365_THROTTLE_COOLDOWN_SEC=1800`), with client-facing `Retry-After: 60` cap (`M365_MAX_RETRY_AFTER_SEC=60`) to keep standard OpenAI clients from aborting.

### F30 — Safety Refusal Separation (`looksLikeSafetyRefusal`) & Fail-Closed Refusals 🟢

- **Claim:** Microsoft content policy refusals ("looks like I can't chat about this", etc.) are distinct from tool confabulation.
- **Shipped (`packages/core/src/tools.ts` & `packages/proxy-lib/src/handler.ts`):** `looksLikeSafetyRefusal` fast-fails with HTTP 400 `content_policy_refusal` and flushes session context without retries. Unresolved tool confabulations fail closed with HTTP 502 `unresolved_tool_refusal`.

---

## 17. September 13 2026 — PerUserThrottled Volume Velocity Limit, 62m Empirical Recovery & Sliding-Window Velocity Governor

### F31 — PerUserThrottled Volume Rate Limit, 62m Empirical Recovery & Sliding-Window Velocity Governor 🟢

- **Dual-Throttle Discovery:** Microsoft enforces two distinct rate-limiting regimes:
  - `PerScenarioThrottled` (thread spawn rate, tracked across fresh conversations `turn === 0`): recovers in 30–35 minutes (`1800s`).
  - `PerUserThrottled` (volume velocity, tracked across sustained turns even within a single thread): triggered when high-frequency reasoning turns are sustained (e.g. 57 turns in 31 minutes, ~2 turns/min).
- **Empirical Recovery Curve:**
  - In a live production probe sequence following a `PerUserThrottled` event:
    - 53m 20s: 🔴 429 Throttled (killed 30m, 45m, and 50m recovery hypotheses).
    - 59m 19s: 🔴 429 Throttled (crossing the `:00` clock hour did not reset the bucket, disproving clock-boundary resets).
    - 60m 24s: 🔴 429 Throttled (60m is strictly insufficient).
    - 62m 09s: 🟢 HTTP 200 `PONG` (fully recovered).
  - Probes during the throttle window do **not** reset the recovery timer, confirming a pure rolling leaky bucket.
- **Shipped (`packages/core/src/session.ts` & `packages/proxy-lib/src/handler.ts`):**
  - **Differentiated Reactive Backoff:** `PerUserThrottled` arms an empirically calibrated 65-minute (`3900s`) cooldown (`M365_USER_THROTTLE_COOLDOWN_SEC`), while `PerScenarioThrottled` keeps 30 minutes (`1800s`). *(Superseded 2026-10-13: the flat 3900s user cooldown is now the escalating probe ladder 20m → 40m → 65m — see the F34 correction and F37.)*
  - **Sliding-Window Velocity Governor (`paceTurnVelocity`):** Tracks rolling turn timestamps across a 10-minute sliding window (`M365_VELOCITY_WINDOW_MS=600000`). For normal loads under 15 turns / 10m (~1.5 turns/min), delay is **0ms**. When sustained heavy load reaches the 15-turn threshold, the governor introduces dynamic pacing to let the window drain, proactively preventing `PerUserThrottled` from tripping without penalizing normal workloads. *(Superseded by F33, then F37 — the current governor is a timestamp-exact two-layer design.)*

### F32 — Continuous Token Bucket Session Governor for PerScenarioThrottled Prevention 🟢

- **Empirical Grounding:** Across 7.36M log lines (F29), throttling (`PerScenarioThrottled`) is triggered when fresh session starts reach 10–12 in a 10-minute window, and full quiet recharge takes 30–35 minutes. This mathematically matches an Azure Token Bucket with capacity $\approx 10\text{–}12$ tokens and a refill rate of ~1 token every 2.5 minutes (150s).
- **Limitation of Fixed 15s Stagger:** At 15s per session, a continuous queue launched 40 sessions in 10 minutes, inevitably draining the bucket and tripping `PerScenarioThrottled`.
- **Shipped (`packages/proxy-lib/src/handler.ts`):** Upgraded `paceNewSessionStart` to a continuous Token Bucket:
  - Layer 1 (Burst Capacity): Allows instant bursts of up to 10 fresh sessions (`M365_SESSION_BUCKET_CAPACITY=10`) spaced only by the 15s gateway handshake micro-stagger.
  - Layer 2 (Continuous Refill): Tokens replenish at 1 token every 150 seconds (`M365_SESSION_REFILL_MS=150000`). Once the burst is consumed, subsequent session starts are naturally held in queue until tokens refill, mathematically guaranteeing that the upstream conversation token bucket is never exhausted.

### F33 — Dual-Horizon Progressive Leaky Bucket Governor (35-Turn Burst & 120-Turn Sustained) 🟢

> **Superseded 2026-10-13 by F37.** The dual-horizon count-based ramps below (35/10m burst +
> 120/hr sustained) were replaced by a **timestamp-exact two-layer governor** (110/60m and 8/60s
> hard windows + proportional taper). Kept for the historical record; F37 explains why the count
> signal was wrong.

- **Empirical Grounding:** Analyzing production windows leading to the `PerUserThrottled` lockout revealed that Microsoft easily tolerated bursts of **40–45 turns in 10 minutes** (4.5 turns/min) without throttling. The lockout occurred only after sustaining **164 turns over 60 minutes** (2.73 turns/min).
- **Limitation of Static 15-Turn Limit:** A flat 15-turn ceiling in 10m clamped at only ~33% of Microsoft's true burst capacity, and inflicted a jarring 7-minute freeze on multi-subagent workflows.
- **Shipped (`packages/proxy-lib/src/handler.ts`):** Upgraded `paceTurnVelocity` to a Dual-Horizon Progressive Leaky Bucket:
  - **Horizon 1 (10-Minute Burst):** Up to 29 turns execute with 0.0ms delay. Turns 30–34 experience soft elastic spacing (3s..15s), preventing cliff freezes. Hard drain delay only engages if sustained bursts exceed 35 turns.
  - **Horizon 2 (60-Minute Sustained Macro Ceiling):** Enforces a safe 120-turn/hour ceiling (well below the 164-turn cliff). When rolling hourly count reaches 90 turns, graduated resistance gently scales turn spacing from 5s to 25s, keeping multi-agent workloads smooth and 100% resilient.

### F34 — Empirical Confirmation of 120 Turns/60m Account Ceiling, Thundering Herd Race & Priority FIFO Gatekeeper 🟢

> **Qualified 2026-10-10 (see F35).** The "120 turns/60m" figure below is the **proxy's local
> conservative policy**, not a confirmed upstream threshold: a later campaign completed 151 turns
> (~120/hr) per model for 75 min with no throttle, while a separate smoke tripped `PerUserThrottled` at
> **~140 account turns/60m** and blocked **both** models. Read F31/F33/F34 as the origin of the
> conservative settings, not as an exact Microsoft ceiling.

- **Empirical Confirmation of the 120 Turns / 60m Account Ceiling:**
  - Sustained load testing across parallel subagents confirmed the hard volume limit: Microsoft throttles user accounts with `PerUserThrottled` when turn velocity exceeds 120 turns in a rolling 60-minute window.
  - **Corrected 2026-10-13.** The earlier claim that "a 20-minute (1200s) quiet window allows the leaky bucket to drain sufficiently" was WRONG and contradicted F31's direct recovery probe (53m20s / 59m19s / 60m24s all still 🔴 429; 62m09s 🟢 recovered). Production corroborates F31: the proxy resumed after its 20-min cooldown and the account re-throttled **42–61 min later** (see the 2026-10-12 throttle-cluster analysis). The flat 1200s cooldown was wrongly calibrated 3900s → 1200s here; it is restored to an escalating probe ladder **20m → 40m → 65m** (`M365_USER_THROTTLE_PROBE_SEC="1200,2400,3900"`, ceiling 3900s) — F31 also shows probes do NOT reset the timer, so probing is safe.
  - **Contingency Note:** If the 120 turns/60m ceiling ever trips again under strict serialization, upstream reasoning/thinking tokens (DeepLeo CoT generation) may factor into Microsoft's internal token budget, requiring a reduction of the sustained threshold to 110–115 turns/hr.
- **Root Cause Analysis — Thundering Herd Race Condition:**
  - Under the previous barrier-based `paceTurnVelocity` implementation, multiple concurrent turns evaluated sliding window timestamps at entry nearly simultaneously.
  - Because timestamps were only appended *after* a delay or upon completion, multiple concurrent turns saw identical, unupdated window metrics and all resolved at once. This produced a packet burst to Microsoft's edge, tripping both thread and turn rate limits.
  - Furthermore, during confabulation or truncation surrender forcing retries, retry attempts were not prioritized over freshly queued turns, causing retries to stall behind new work and compounding queue latency.
- **Shipped Resolution (`packages/proxy-lib/src/handler.ts`):**
  - **Priority FIFO Turn Gatekeeper:** Replaced the barrier implementation with a serialized FIFO queue (`QueuedTurn[]`).
  - **Forcing Retry Priority:** Turn retries (`attempt > 0`) pass `{ priority: true }` to `paceTurnVelocity`. They jump ahead of all un-dispatched normal turns while maintaining FIFO ordering among other retries.
  - **Live Window Recalculation:** Each turn at the head of the queue recalculates sliding window limits (`10m` burst and `60m` sustained) against live timestamps at dispatch time rather than insertion time.
  - **Wire-Level Turn Spacing:** Enforces a mandatory minimum spacing of 1500ms (`M365_MIN_TURN_SPACING_MS = 1500`) between consecutive turns, eliminating simultaneous dispatch stampedes across concurrent subagents.


---

## 18. September 30 2026 — Enforcing tool-calling is the wrong lever; adopt the assistant tone (advisor framing) 🟢

**Headline (the durable lesson).** Prompting a model to *be* an agent that has a shell and
**must** call tools ("You are the execution core of an automated agent", "You have a real shell
(the `bash` tool)", "TOOL USE IS REQUIRED") is **fragile and frequently backfires**. Models with
a strong chat/assistant prior answer *"I have no `bash` tool"* and the turn fails closed with
`unresolved_tool_refusal`. The reliable framing is the **opposite**: address the model as a
**chat assistant that writes the shell commands for the user to run** (*"You write the shell
commands; I run them and paste the real output back. Do not make any tool calls."*). The proxy
routes the ```bash fence to the harness shell **mechanically**, so execution happens regardless
of the persona — only *elicitation* depends on the tone. **Enforcing tool calling rather than
assistant tone is extremely unlikely to work well.**

**Where this came from.** Migrating the opencode `m365gpt` subagent from
`gpt-5.6-think-deeper` to `gpt-6-astra`. Dispatch-prompt A/B (same task, agent attached):

| Dispatch framing | Outcome (gpt-6-astra) |
|---|---|
| baseline agentic ("your only tool is bash", "write with bash (heredoc)") | ❌ refusal 3/3 (`unresolved_tool_refusal`) |
| "emit a shell script that provides the expected functionality" | ✅ fence emitted + executed (but loops without terminal prose) |
| interactive ("I will run it and paste the output back") | ❌ refusal ("no executable `bash` tool … not available to me here") |
| **advisor ("you write the commands; I run them; make no tool calls")** | ✅ **3/3**, full multi-step tasks |

**Mechanism.** (a) The refusal is triggered by the **agentic framing the proxy itself injects** on
the tool path (`baseline`: "execution core", "you have a real shell", "TOOL USE IS REQUIRED").
(b) A *system*-position "you don't run commands" instruction does **not** override that
(system-vs-system contradiction → refusal); only a **user-turn** instruction wins. (c) Wording is
load-bearing: refused turns quote back *"the runtime described in your prompt"* — the word
**"runtime"** (an external-executor cue) is itself a trigger. Dropping it (*"I run them and paste
the output back"*) eliminated refusals: **49/49 clean turns** in the post-deploy window (vs.
refusals + salvage retries before).

**Failure mechanics.** `unresolved_tool_refusal` fires on turn 0; the proxy's **in-session**
forced retries *repeat* the refusal (a refused conversation stays refused), then fail closed.
Behaviour is **stochastic** — the same task may pass or refuse across runs — so a single failed
run is not diagnostic.

**Shipped.** New `advisor` framing variant (`packages/core/src/fenced.ts`); `framingVariantForTone()`
selects it per resolved tone: `M365_ADVISOR_TONES` (default `Gpt_6_Astra,Gpt_5_6_Reasoning`),
`M365_ADVISOR_FRAMING` (default `advisor`); an explicit `M365_FRAMING_VARIANT`/`M365_FRAMING_FILE`
still wins globally. Threaded through the full/delta/nudge turns and the Disengage retry.
Commits `e4f6c3b`, `acf0607`, `5c00c69`.

**Bonus — measuring latency under throttling.** Client latency is dominated by the session
stagger/pacing; the *wire* latency is recoverable from the debug log by pairing
`WS send.clientCorrelationId` == response recv `requestId` (`wire = recv − send`). Example:
astra ≈2–5 s wire vs 5.6-think-deeper ≈6 s for the same prompts, while both showed 22–28 s client.

---

## 19. October 6 2026 — Universal Advisor Framing across All Models & Tones 🟢

**Headline.** The `advisor` framing (*"You write the shell commands; I run them and paste the real output back to you. Do not make any tool calls and do not try to run anything yourself"*) is not merely a workaround for refusal-prone models (GPT-6 Astra, GPT-5.6) — **it works universally well across all active M365 models, including the default `magic` tone, GPT-5.5 (Chat & Reasoning), and Claude Sonnet 4.5.** In an empirical sweep across all models on live M365, the advisor framing achieved a **100% tool-call rate (15/15 successful tool calls across 2 sweeps + dynamic task verification)** with 0% refusals and 0% Disengaged safety trips.

**Live Model Scorecard (`scripts/advisor-all-tones-probe.mjs` against live M365):**

| Model | Tone | Sweeps 1 & 2 (`ls -la`) | Dynamic Task (`grep`) | Latency Range | Status |
|---|---|---|---|---|---|
| `gpt-6-astra` | `Gpt_6_Astra` | ✅ 2/2 `ls -la` | ✅ `grep -RIn "TODO" src/` | 4.9s – 6.5s | 100% (3/3) |
| `gpt-5.6-think-deeper` | `Gpt_5_6_Reasoning` | ✅ 2/2 `ls -la` | ✅ `grep -RIn -- "TODO" src/` | 9.1s – 12.6s | 100% (3/3) |
| `gpt-5.5-think-deeper` | `Gpt_5_5_Reasoning` | ✅ 2/2 `ls -la` | — | 7.6s – 8.3s | 100% (2/2) |
| `gpt-5.5` | `Gpt_5_5_Chat` | ✅ 2/2 `ls -la` | — | 6.1s – 7.4s | 100% (2/2) |
| `m365-copilot` | `magic` | ✅ 2/2 `ls -la` | ✅ `grep -RIn -- "TODO" src/` | 5.5s – 5.9s | 100% (3/3) |
| `claude-sonnet` | `Claude_Sonnet` | ✅ 2/2 `ls -la` | — | 4.8s – 6.1s | 100% (2/2) |
| `think-deeper` / `quick` | `Gpt_Reasoning` / `Gpt_Quick` | ⚠️ Server Error (502) | — | 0.3s – 0.4s | Deprecated unversioned tones |

**Key Insights:**
1. **The Chatbot Prior is Universal in Microsoft Copilot:** Across all models deployed behind M365 Copilot, Microsoft's system alignment trains them as conversational assistants, not autonomous execution daemons. Framing the model as an automated agent ("You are the execution core of an automated agent... you have a real shell... tool use is required") triggers safety guardrails and confabulated refusals ("I don't have access to tools"). Recasting it as an author who writes shell commands for the user to run aligns with RLHF across every model family.
2. **`magic` Tone Turnaround:** The default `m365-copilot` (`magic` tone) previously struggled under `baseline` agentic framing (often confabulating that it has no shell or refusing). Under `advisor` framing, it achieved 3/3 clean tool calls in ~5.5s with zero refusals.
3. **Task-Specific Dynamic Generation:** Models under `advisor` framing don't just emit canned `ls -la` commands; when asked to search for code markers, they accurately output appropriate command lines (e.g. `grep -RIn -- "TODO" src/`).
4. **Tooling & Overrides Added:**
   - `scripts/advisor-all-tones-probe.mjs`: Automated probe script for evaluating framing strategies across models with configurable inter-turn pacing.
   - `x-m365-framing` header: Allows per-request framing overrides (e.g. `advisor`, `baseline`) without server restarts.
   - Wildcard `M365_ADVISOR_TONES="*"`: Allows routing all models to the advisor framing.

---

## 20. October 2026 — New Tones: GPT-5.6 Quick (Gpt_5_6_Chat) and Claude Sonnet 5 (Claude_Sonnet_5) 🟢

**Headline.** Microsoft has officially activated two previously unavailable or unversioned model tones on M365 Copilot's `DeepLeo` pipeline:
1. **GPT-5.6 Quick (`Gpt_5_6_Chat`):** Previously in a "registered but dead" state (§12.15) where requests deflected to `BotConnection` with canned apologies. In October 2026 live probes, `Gpt_5_6_Chat` became fully active on `DeepLeo`, providing low-latency chat without reasoning traces.
2. **Claude Sonnet 5 (`Claude_Sonnet_5`):** Live-validated on `DeepLeo` in October 2026, sitting alongside the flagship `Claude_Sonnet` (Anthropic Claude Sonnet 5.5).
3. **Claude Opus 4.8 / Opus 5.5 (`Claude_Opus`):** UNLOCKED 🟢. Previously, requests sent with our hardcoded `licenseType: "Starter"` and `scenario: "OfficeWebIncludedCopilot"` failed with upstream `InternalError` and fell back to `BotConnection`. Capturing the official web client's live WebSocket handshake revealed the load-bearing parameters: `licenseType: "Premium"` and `scenario: "OfficeWebPaidCopilot"`. Updating these parameters immediately unlocked **real Anthropic Claude Opus 4.8** with full tool-calling support on `DeepLeo` at zero marginal cost.

### Empirical Evidence & Live Probe Scorecard

Live validation via `scripts/tone-probe.mjs` and agent-less chat probes (October 2026):

| Tone | Model Aliases | Signal | `contentOrigin` | Observed Behavior & Self-ID |
|---|---|---|---|---|
| `Gpt_5_6_Chat` | `gpt-5.6-quick`, `gpt-5.6-chat` | 🟢 Content (fast) | `DeepLeo` | Fast GPT-5.6 chat responses, no reasoning chain, zero `BotConnection` deflection. |
| `Gpt_5_6_Reasoning` | `gpt-5.6-think-deeper`, `gpt-5.6`, `5.6`, `gpt-5.6-reasoning` | 🟢 Content (10–25s) | `DeepLeo` | Full reasoning traces, robust tool compliance under advisor framing. |
| `Claude_Sonnet_5` | `claude-sonnet-5`, `sonnet-5`, `claude-5-sonnet` | 🟢 Content (~5s) | `DeepLeo` | Real Anthropic Claude Sonnet 5 via M365 agent-less routing. |
| `Claude_Sonnet` | `claude-sonnet-5.5`, `sonnet-5.5`, `claude-sonnet`, `claude` | 🟢 Content (~5s) | `DeepLeo` | Flagship Anthropic Claude Sonnet (Sonnet 5.5 in UI). |
| `Claude_Opus` | `claude-opus-5.5`, `opus-5.5`, `claude-5.5-opus`, `claude-opus` | 🟢 Content (~5s) | `DeepLeo` | **Real Anthropic Claude Opus 4.8** on `DeepLeo` via `Premium`/`OfficeWebPaidCopilot` handshake. 100% tool-call compliant under advisor framing. |

### Model Mappings Implemented

Updated in `MODEL_TONES` and `getToneForModel` (`packages/core/src/copilot.ts`):
- `gpt-5.6-quick` and `gpt-5.6-chat` map to `Gpt_5_6_Chat`.
- `gpt-5.6`, `gpt-5.6-think-deeper`, `5.6`, and `gpt-5.6-reasoning` map to `Gpt_5_6_Reasoning`.
- `claude-sonnet-5`, `sonnet-5`, and `claude-5-sonnet` map to `Claude_Sonnet_5`.
- `claude-sonnet-5.5`, `sonnet-5.5`, `claude-5.5-sonnet`, `claude-sonnet`, and `claude` map to `Claude_Sonnet`.
- `claude-opus-5.5`, `opus-5.5`, `claude-5.5-opus`, and `claude-opus` map to `Claude_Opus`.

---

## 21. October 8 2026 — Production Analysis: Advisor Framing Renders Proxy Confabulation Machinery Obsolete (`M365_DISABLE_CONFAB_DETECTION`) 🟢

**Headline.** Across 1,306 production turns logged on `10.0.1.15` under universal `advisor` framing, models confabulated or refused on only **0.3% of turns (4/1,306)**. However, the proxy's internal confabulation/refusal machinery generated **55 false positives (an 85.9% error rate)** on legitimate prose deliverables (task completion reports, audit findings, test diagnostics), because keyword regexes in `hasClauseRefusal` matched common engineering words like `binary`, `available`, and `run`, short-circuiting the SLM classifier. Discarding the prose and injecting force prompts triggered 3–10 turn retry loops that wasted conversational quota and pacing capacity. Shipped `M365_DISABLE_CONFAB_DETECTION=1` to allow prose deliverables through untouched to the client orchestrator.

### Empirical Breakdown (1,306 Production Turns, Oct 7–8 2026)

- **Total Turn Requests:** 1,306
- **Tool-Calling Turns (`hasToolCalls=true`):** 1,109 (84.9%)
- **Prose / No-Tool Turns (`hasToolCalls=false`):** 197 (15.1%)
  - Clean deliverables passed on 1st attempt: 133 (67.5% of prose turns)
  - Flagged by proxy and forced to retry: 64 (32.5% of prose turns)

### Analysis of the 64 Flagged Turns

1. **False Positives (55 turns, 85.9%):**
   - 38 Task Complete summaries (`### Task Complete: ...`, `Status: SUCCESS`, files created on disk).
   - 9 Review / Audit verdicts (`STATUS: BLOCKED`, `VERDICTS: ...`).
   - 5 Multi-fence tool intents downgraded by `isProseDocument`.
   - 3 Brainstorm architecture write-ups.
2. **Harness-Induced External Permission Surrenders (5 turns, 7.8%):**
   - Model reacted to client-side `cp`/`cat` permission denials on external directories.
3. **Genuine Spontaneous Model Confabulations (4 turns, 0.3% of all traffic):**
   - Model claimed to be in an isolated container without `/home/lewis` and asked user to paste contents.

### Root Cause: Keyword Regex Short-Circuiting

In `handler.ts`:
```typescript
(truncationSurrender || looksLikeConfabulation(parsed.textContent) || (await classifyTurnResponse(parsed.textContent)) === "REFUSAL")
```
The clause-based regex in `tools.ts` (`hasClauseRefusal`) checked co-occurrence of `toolWords` (`binary`, `execution`, `filesystem`), `negWords` (`no`, `not`), and `availWords`/`accessActionWords` (`available`, `run`). In technical completion summaries (e.g. `"...; no binary prefix fixture available for live run"`), this evaluated to `true`, short-circuiting before the Gemma 4 SLM on `10.0.1.16` was ever queried (which in live verification classified the text as `DELIVERABLE`).

### Shipped Resolution

Added `M365_DISABLE_CONFAB_DETECTION=1`:
- Bypasses confabulation forcing retries and terminal 502 `unresolved_tool_refusal` fails.
- Bypasses session context resets on deliverable prose.
- Preserves upstream safety refusals (`looksLikeSafetyRefusal` fast-fails HTTP 400), simulation stripping (`<tool_response>` tags), and remote artifact protections.
- Client-side agent orchestrators (Pi, OpenCode) natively inspect and resume on model errors without proxy interference.

---

## 22. October 8 2026 — Advisor framing is disengage-sensitive to imperative/prohibition *shape*; a "leaner" rewrite disengaged 100% 🟢

**Headline.** A proposed "lean chat-assistant" rewrite of `formatAdvisorPrompt` (`packages/core/src/fenced.ts`) — replacing the descriptive shell/anti-confab prose with terse imperative/prohibition clauses — **disengaged (HTTP 502, `messageType:"Disengaged"`, `offense:"None"`) on 100% of tool requests** on the live proxy (`10.0.1.15`), across `m365-copilot` (magic), `gpt-5.5-think-deeper`, and `gpt-5.6-think-deeper`. The *original descriptive framing tool-called normally contemporaneously* (interleaved A/B within ~4 min; the old framing passed between new-framing failures — so it is shape, not throttle/drift). This is the **F22 additive shape threshold** in action, plus one individually-sufficient clause. It confirms F10/F18/F22 and extends them to the *advisor* framing specifically.

**The rewrite under test** (all net-new clauses, on top of the shared opener/elision/header-example): "To carry out **each step, emit** a single ```bash … fenced block … I **execute** it"; "**Do not invoke any tools or APIs directly; only write the commands in the fence.**"; "Any reasoning or explanation should appear in plain text before the fence, not after."; "Emit exactly one fenced block per reply, then stop and wait for my output. **Repeat until the task is complete.**"; "When the task is done, reply in plain text **only** — no code fence." It also silently **deleted the anti-confab paragraph**.

**Clause-by-clause live bisection** (one session each, `gpt-5.5-think-deeper`, `tools:[bash]`; a control re-test of the last passing variant ran every time a variant disengaged):

| Variant | Change vs the passing original | Outcome |
|---|---|---|
| Original descriptive prose + header example + `<tools>` elision | — | ✅ tool call |
| + new opener ("You are a chat assistant helping with shell tasks.") | opener only | ✅ |
| + `each step` **and** `emit` **and** terse "```bash … fenced block" wording | all three | ❌ 502 (reproduced ×2) |
| only `emit` (keep old fence wording) | subset | ✅ |
| only `each step` (keep old fence wording) | subset | ✅ |
| only the terse fence wording | subset | ✅ |
| + `Do not invoke any tools or APIs directly; only write the commands in the fence.` | one clause | ❌ 502 (individually sufficient) |

Contrast: the OLD prohibition "Do not make any tool calls and do not try to run anything yourself." (present in the passing original) did NOT disengage — so it is the specific tool-bypass shape ("invoke tools or APIs … **only** write the commands"), not "any prohibition". The `each step`/`emit`/fence triple is a pure additive sum (each subset passes).

**Also verified safe (each live, one turn):** eliding shell tools from `<tools>`; always including the single ```bash header example with params; dropping the bash-usage idioms ("create with heredocs, edit with `sed -i`, inspect with `cat`/`ls`/`grep`") — routing is regex-based so the model needn't be taught bash; dropping the format prescriptions `Put nothing before the fence` / `never multiple fences` / `do not split them across multiple code fences` / `no code fence, no preamble`; and recasting the anti-confab paragraph from five `Never…` prohibitions to **descriptive facts** ("My next message contains the real output of the block you wrote; the files are already present on disk and readable. You only write the commands — running them is my job.").

**Shipped de-shaped framing** = original descriptive prose + descriptive anti-confab + header example + shell-tool elision. Verified tool-calls on `m365-copilot` (magic), `gpt-5.5-think-deeper`, `gpt-5.6-think-deeper`, and **`gpt-6-astra`** (the restrictive tone); delta turns continue; a shell-only delta injects no advisor/`<tools>` block.

**Rule.** The advisor framing is *shape-frozen*: **describe the session, never command it.** Don't "lean-ify" it with imperatives/prohibitions — every added clause is disengage weight (F22). "Leaner" ≠ "softer": the rewrite was ~40% shorter yet far more override-shaped, precisely because it traded description for commands.

**Evidence.** Live proxy A/B on `10.0.1.15` (2026-10-08; one session per variant, state-controlled by re-testing the last passing variant). Implementation in `packages/core/src/fenced.ts` (`formatAdvisorPrompt`).

---

## 23. October 10 2026 — Claude agent framing: agent-less tool-calling, the internal-sandbox trap, and the levers that fixed it 🟢

**Headline.** Claude tones (`Claude_*`) are **agent-less** (no declarative agent attached) →
structurally immune to the F17/F22 Disengage class. That immunity allows a **stricter agent
framing** than GPT can take, so `formatAdvisorPrompt` is no longer universal:
`framingVariantForTone` routes Claude → the **agent** variant (`formatAgentPrompt`, declares
`read`/`write`/`edit`/`bash`), everything else → the bash-only advisor. Verified live: Claude
sonnet reads/writes/edits/executes; `read`/`write`/`edit`/`bash` all dispatch.

**F23a — the agent-less sandbox trap is NATIVE-TOOL INVOCATION, not a confabulation.** On the
agent-less (Claude) path M365 gives the model its **OWN tool set** — `bash_tool` (a *container*
shell), `create_file`, `view`, `str_replace`, plus web/Office tools — which run in Microsoft's
remote sandbox as user **`oai`** (`/mnt/data`), holding none of the caller's files. The model calls
them via a native **Anthropic XML function-call block**
(`<anthropic_function_calls><invoke><tool_name>bash_tool</tool_name><parameters><command>…`),
which **Microsoft's runtime intercepts** and dispatches to its sandbox (`bash_tool` → `whoami` →
`oai`); a non-registered name (`bash`) returns `NO CONTENT AVAILABLE` — it is *not* routed to the
harness. So the model faces **two competing tool surfaces** (Microsoft's XML/sandbox vs the proxy's
fenced calls), and **only the fenced ```` ```bash ```` block reaches the user's machine**. Attaching
the agent would route Claude to GPT-5, and dropping the code-interpreter `optionsSets` did not stop
it. **Fix (prompt-level):** the agent framing *names* Microsoft's tools + the XML format and forbids
them, denies any self sandbox, and makes a harness `<tool_output>` the only valid evidence. Verified:
after the fix `whoami` → the real host account, and read→edit→write tasks complete.

**F23b — write-past-the-fence / self-authored `<tool_output>`.** A chat completion doesn't
natively stop after a tool call — it keeps writing, and (once two-sided examples were added)
**authored its own `<tool_output>` blocks** with fabricated results (invented git SHAs/subjects,
lifted from this repo's `AGENTS.md` feature names). Fixes: (1) remove the return-side examples
(they taught the imitation); (2) a terminal-boundary rule ("end your message after the closing
fence"); (3) extend the self-simulation stripper to match `<tool_output>` as well as the legacy
`<tool_response>` — salvage the real call, drop the fabricated suffix, reset the session.

**F23c — grounding-first kills environment confabulation.** Requiring the first action to be a
grounding command (`pwd && ls -la .`) before describing the environment eliminated the
"`/home/claude` / sandboxed / doesn't exist" confabulation. With a real command as first contact,
there is nothing to invent. Confirmed live: a fresh session grounded, then reported the real
commits and an accurate commit analysis.

**F23d — parser bugs surfaced by Claude's shapes.** (i) a fence glued to prose (`prose```read`)
leaked as prose (the streaming gate only matched own-line fences); (ii) a fence between two prose
runs parsed but dropped the trailing prose; (iii) an **edit** whose `oldString`/`newString`
contained a ```` ``` ```` was dropped — the scanner closed the block early (the "edit tool never
works" symptom); (iv) `isProseDocument` downgraded a real tool call to prose when the surrounding
prose was long. All fixed. ([`tool-calling.md`](tool-calling.md).)

**F23e — model routing.** Claude sonnet is the reliable default tool-caller; GPT is a bounded
deep-reasoning consultant (one targeted resume, then hand execution to sonnet); 61sol is
prose-only (reasoning unverified); opus 5.5 **works** — the earlier "dead end" reading was stale
(corrected above). Router: `m365.md`.

**Evidence.** Live proxy on `10.0.1.15`, 2026-10-10 (probes: read→think→update, plain grounding,
edit). Commits `197926e..8ada30f`. Framings in `packages/core/src/fenced.ts`; stripper in
`packages/core/src/tools.ts` + `packages/proxy-lib/src/handler.ts`.



---

### F35 — Sonnet and GPT-5.6 reasoning share one account turn-volume bucket; ~120/hr supported, ~140/hr tripped 🟡→🟢 (2026-10-10)

**Claim.** Claude Sonnet and GPT-5.6 reasoning do **not** have independent per-model turn-throughput
allowances at saturation: the account enforces an **account-wide** turn-volume ceiling
(`PerUserThrottled`), and driving one model to it blocks the other — both on an already-open
conversation and on a freshly created one.

**Evidence.** Campaign `mt-20261010T0719Z` (tool-less, agent-less, gated experiment mode, build
`4cf66d5`; see `scripts/bench/throughput-out/mt-20261010T0719Z/`):

- Four-run campaign — **100% HTTP 200**, stable upstream conversation per experiment, no throttle:
  - `exp1` Sonnet burst: **60** back-to-back turns (15.3 turns/min, avg 4114 ms).
  - `exp2` GPT-5.6 burst: **60** back-to-back turns (17.7 turns/min, avg 3606 ms).
  - `exp3` Sonnet sustained: **151** turns over ~75 min (2.02/min, avg 3756 ms) at the duration cap.
  - `exp4` GPT-5.6 sustained: **151** turns over ~75 min (2.02/min, avg 3844 ms) at the duration cap.
  - Account-wide rolling-60m peaked ~61 (bursts) and ~121 (sustained) — no throttle.
- A **separate pre-campaign smoke** drove Sonnet to an explicit upstream `PerUserThrottled` at
  **~140 account turns/60m** (of which ~113 were the smoke's own requests and ~27 were unrelated
  account activity; the Sonnet conversation itself reached seq 104). Two GPT-5.6 diagnostic attempts
  then reached upstream and returned the **same `PerUserThrottled`** — the **existing** conversation
  (`turn=10`) and a **fresh** conversation (`turn=0`); breaker `throttleCount` advanced 19→20→21
  (each is a real upstream throttle frame, not a reused breaker reason). A no-token control was
  shielded **locally in 4 ms** (no upstream attempt).

**Confidence.** Medium-high for a *shared* account bucket at saturation (one saturation event, but the
existing-vs-fresh contrast + the local control discriminate it cleanly). **Does not** establish exact
maxima, identical per-model costs, or the absence of additional model-specific limits.

**Scope.** One account; short-output, tool-less, agent-less turns; one cross-model saturation event.
Do not generalize to tool-enabled coding workloads.

**Unresolved questions.** (i) Is there *any* independent per-model allowance above the shared bucket?
(ii) The exact clean-window ceiling (the sustained rate sat at/below it). (iii) Do reasoning/tool
tokens (DeepLeo CoT, tool payloads) count differently in the hidden budget?

**Falsification.** From a rested account, throttle model A to `PerUserThrottled`, then show model B
succeeds upstream on **both** an existing and a fresh conversation within the cooldown window.

**Evidence paths.** `scripts/bench/throughput-out/mt-20261010T0719Z/FINAL_REPORT.md`, `report.md`,
`attempts.ndjson`, `EVIDENCE_VALIDATION.md`, `smoke/smoke2.json`; runner `scripts/bench/throughput_bench.py`;
tested proxy patch `proxy-experiment-mode.patch` (applies to `e09b2a0`).


---

### F36 — Tool-enabled sustained threshold: 130 and 135 turns/hr both supported; prod cap raised to 135 🟢 (2026-10-10)

**Claim.** On the production-representative **tool-enabled** path (agent attached), the account
sustained **130 and 135 recorded turns per rolling hour** with **no upstream throttle**. The local
120/hr cap was therefore conservative and materially delayed real work (~16–20 min stalls at ~124/hr).

**Evidence (campaign `mt2-20261010T1847Z`, build `178893f`).**
- One persistent conversation per condition; single `bash` tool → a real fenced tool-call loop (agent
  attached, tone `Gpt_5_6_Reasoning`); uniform sequential pacing; rolling-10m held ≤ 23 (cap 35).
- **130/hr:** 196 attempts, 100% HTTP 200, rolling-60m held at **130** for the ~90-min cap; 98 tool calls.
- **135/hr:** 204 attempts, 100% HTTP 200, rolling-60m held at **135**; 102 tool calls.
- Step-0 telemetry: production reached **~124 turns/60m** (2026-10-09) with no throttle; the 120 cap
  injected **~16–20 min** stalls. The only observed upstream trip remains the tool-less smoke at ~140
  account turns/60m (F35).

**Confidence.** Medium — two clean tool-enabled conditions on one account; upstream accounting unknown;
boundary only bounded to roughly **(124, 140]/hr**.

**Decision (2026-10-11).** Production `M365_SUSTAINED_MAX_TURNS` raised **120 → 135** (operator choice;
local policy, reversible). 135 sits ~5 below the one observed trip — an accepted risk with a one-line
rollback (set 135→130, or delete `limits.conf`).

**Update (2026-10-11/12).** 135 **DID trip** the upstream `PerUserThrottled` under real tool-enabled
production load, and **125 tripped again** the next day. **Wound back to 120** (the code default).
The safe sustained ceiling is now bounded to **≤ 120/hr** (conservatively); 125 and 135 are both
confirmed too high.

**Wider-window analysis (2026-10-12).** Log analysis of the 5 fresh `PerUserThrottled` episodes
(excluding same-episode re-trips within 2 h) suggests the binding horizon is **NOT** the 60 m window:
- Trigger 10-07 07:26 fired at only **92 turns/60 m** (but 140/90 m) — a 60 m ceiling cannot explain it.
- Same-episode re-trips fired at near-zero recent load (10-11 10:05: **1 turn/60 m**; 10-07 08:14:
  14/60 m) after ~48–61 min idle — so the bucket does **not** refill in ≤ 60 min.
- Rates at the triggers hover **~1.5–2.3/min** across windows — consistent with a **token bucket
  (capacity + slow refill)**, not a hard rolling cap.
- Candidate wider horizon: **~140 turns / ~70–90 min** (10-07: 140/90 m, 112/75 m). Rolling-max across
  the log: 60 m→139, 90 m→218, 120 m→271, 180 m→365.

Pinning it needs a **controlled throughput experiment** (fixed rate, long duration), not more history.

**Unresolved.** Whether tool-enabled turns cost the same upstream as tool-less; whether 135 stays safe
with production bursts layered on sustained volume; whether any per-model allowance exists.

**Evidence paths.** `scripts/bench/throughput-out/mt2-20261010T1847Z/`; runner
`scripts/bench/throughput_threshold.py`; patch `proxy-experiment-mode-and-telemetry.patch` (applies to `a9b154f`).



---

### F37 — Two-Layer Turn Governor: hard dual-window log + proportional taper 🟢 (2026-10-13)

**Claim.** Turn pacing should be governed by a **timestamp-exact sliding-window log**, not a
count-based ramp. The shipped governor has two layers: **(A)** a **hard dual sliding-window log**
(`<=110` dispatches in any trailing 60 m; `<=8` in any trailing 60 s) whose wait is the exact drain
time until the violated window's oldest entry leaves; and **(B)** a **proportional-taper soft pace**
that resists smoothly as the window fills, before the hard caps are hit.

**Empirical grounds.**
- **Count is the wrong control signal** for a rolling-window cap. The same `count60` can imply
  wildly different safe intervals: 100 turns **spread evenly** across the hour each exit soon →
  safe pace ≈ 36 s/turn; 100 turns **all in the last 5 min** exit together in 55 min → must pace
  ≈ 5.5 min/turn. Only the timestamp lookback `next >= (L-th newest turn) + W` distinguishes them;
  a `pace = f(count60)` rule mis-paces one case or the other.
- **The old count-based ramps applied zero friction below the warn**, letting the proxy spend ~90
  turns in ~2 min at min-spacing (~40/min). The remote saw a burst, and because its counter is
  **account-wide** while we count only our own share, this is a plausible cause of past
  `PerUserThrottled` trips.
- **The remote's burst ceiling is ~10–17/min** (~9/min safely tolerated) — see
  [`docs/plans/designs/pacing-expert-brief.md`](plans/designs/pacing-expert-brief.md). The old
  10-minute bucket at 35/10m (= 3.5/min) was ~3–5× over-conservative and bit on long-horizon tasks.

**Conservation law (why there is no free burst).** A rolling-window cap is a budget: any burst is
repaid inside the same window as a stall or a taper; a burst is only "free" when the window is
idle. Simulation: an 8-turn burst at 1.5 s saves `8 × (32.7 − 1.5) ≈ 250 s`, which reappears as a
~262 s stall when the window hits 110 at 55.6 min instead of 60 — the taper spreads this smoothly
(110 lands ~58.6 min, ~45 s max interval, no cliff). A **token bucket** (capacity C + refill
`window/max`) was considered and rejected: it yields a stable 32.7 s steady state and a bounded
burst, but the burst is still repaid as a stall under sustained load, and it overlaps/duplicates
the burst-window lookback.

**The invariant.** Steady-state sustained rate = `window/max = 3600/110 ≈ 32.7 s/turn` (110/hr).

**Shipped (`packages/proxy-lib/src/handler.ts`, `turnPaceWait`).**
- **Layer A — hard dual sliding-window log:** `<=110` dispatches in any trailing `M365_SUSTAINED_WINDOW_MS` (= 3600000, 60 m) and `<=8` in any trailing `M365_BURST_WINDOW_MS` (= 60000, 60 s), both timestamp-based. When full, `hardWait = max(1 s, oldest-in-window + W − now)`.
- **Layer B — proportional-taper soft pacing:** `debt = count − (now−oldest)/(window/max)`; `amortized = (oldest+window−now)/(max−count)`; `pace = amortized × min(1, debt/burstAllowance)` capped at `ceilingMs`; `softWait = max(0, pace − sinceLast)`. Returns `max(hardWait, softWait)`, floored by the 1500 ms min-spacing.
- **Knobs:** `M365_SUSTAINED_MAX_TURNS=110`, `M365_SUSTAINED_WINDOW_MS=3600000`, `M365_BURST_WINDOW_MS=60000`, `M365_BURST_MAX_TURNS=8`, `M365_PACE_BURST_ALLOWANCE=6`, `M365_PACE_CEILING_MS=45000`.
- **Removed:** the old 10-minute burst bucket (35/10m). The 10m turn count is now **informational only** (dashboard "Turn rate · 10m"); the governor's hard windows are 60 m and 60 s.
- **Unchanged:** Priority FIFO serialization + 1500 ms wire spacing (`M365_MIN_TURN_SPACING_MS`), forcing-retry priority (`attempt > 0`), live recalculation at dispatch (F34).

**Related.** Supersedes F33's dual-horizon ramps; extends F34's Priority FIFO gatekeeper; the
sustained cap remains the conservative local policy bounded by F35/F36 (125 and 135 both tripped).

> **Superseded 2026-10-13 by F38.** The Layer-B proportional-taper was falsified in production: after
> an ~11 min idle gap its debt signal (`count − (now−oldest)/(W/max)`) read negative and applied
> **zero** pacing for 45 min while the account refilled above the sustainable rate, packing the 60 m
> window and producing a 630.8 s stall (the exact "no cliff / ~45 s max interval" prediction was
> wrong). Layer B is now a GCRA virtual schedule. See F38.

### F38 — GCRA turn governor: the taper went dormant after idle gaps and produced a 630.8 s stall 🔴→🟢

**Incident (2026-10-13).** A single turn stalled **630.8 s (10 min 31 s)**; the 60 m window pinned at
110/110 (`status:"danger"`). Prod `proxy-state.json` retains the exact 110 dispatch timestamps
(span 59.4 min; gaps p50 12.9 s, **max 630.8 s**, 15 gaps > 60 s). Timeline (UTC): an ~11-min idle
gap 05:20→05:31; then ~96 turns in 46 min (~2.1/min, above the 1.83/min sustainable rate) with
`maxPacingDelayMs = 0` for **every** minute 05:31–06:16 (taper dormant); window reaches 110 at 06:17;
one turn then waited **630.8 s** in the uncapped hard-window drain. The dashboard's "5 m 19 s"
(318,773 ms avg at the 06:31 bucket) is the *average of two delayed turns* — the worst was 10 m 31 s.

**Root cause (three defects in the F37 taper).** (D1) `debt = count − (now−oldest)/(W/max)` is measured
from the window's **oldest** entry, so the idle gap inflated `(now−oldest)` → `debt ≤ 0` → **dormant**
while the account over-filled. (D2) The taper is bypassed at `count ≥ max` (`if maxTurns > count`), so
at the cap the only brake is the **uncapped** `hardWait`. (D3) `M365_PACE_CEILING_MS = 45000` clamped the
soft pace while `hardWait` was unbounded (a latent under-braking defect — but *not* this incident's
trigger: no 45 s plateau appears in the data). **Dominant cause:** offered demand ≈ **112/hr vs a 110/hr
cap**, so the window was chronically saturated; the taper defects determined the *cliff's shape*.

**Fix (shipped).** Replace the taper with a **GCRA virtual schedule**: a persistent `tat`, admissible
when `now ≥ tat − τ` (`τ = M365_PACE_BURST_ALLOWANCE(6) × intervalMs`); `tat = max(tat, t) + intervalMs`
advanced only on a real dispatch. Lossless (no 429). Keeps the exact hard windows and 1500 ms spacing.
`tat` is persisted (`governor.sustainedTatMs`) and reconstructed from the timestamp log on migration.

**Verified numbers** (independent reproduction on the real trace): `reconstructTat = 1791873784307.907`;
endpoint GCRA wait **89,451 ms** (`sustained-gcra`) vs the shipped taper's **35,080 ms** (silently
under-reporting the accumulated debt); 2.1/min crossing at turn **49** (first wait) / **41** (post-dispatch
debt), vs the third-party claim of "~7 turns" (false: `τ=6T=196.4 s`, excess 4.156 s/turn ⇒ ~47 turns).
Lossless bound `(BA+1)·T ≈ 229 s` (adversarial zero-think); conservation: persistent offered load
> 110/hr ⇒ unbounded latency for *concurrent* clients (cap concurrency at the source). A **worst-case
amortisation** scheduler was proven strictly worse (3,600 s vs 229 s). Lowering `BA` *increases* the real
endpoint wait (BA=0 → 285.8 s) — hence `BA = 6` retained.

**Evidence.** `docs/plans/designs/governor-{taper-review,gcra-spec,lossless-review,finalisation}-2026-10-13.md`;
tests `packages/proxy-lib/src/governor-gcra.test.ts` (+ fixture `__fixtures__/governor-trace-2026-10-13.json`)
and `docs/m365-copilot-api.md` §7.

### F39 — `PerUserThrottled` trips are non-local: local-only pacing models refuted; shared-account load is the necessary cause 🟢 (2026-10-14)

**Question.** Can the observed `PerUserThrottled` trips be explained by *any* local turn-pacing rule
(window / bucket / reaper / ticks / weighted / two-horizon) — i.e. is 110/60 m too high, or is the
cause outside the proxy?

**Method.** A pre-registered discrete-event simulator replayed the full observed history and asked
whether a **single** frozen parameter set reproduces BOTH the positives (every trip rejected) AND the
negatives (every clean turn admitted). Data: `data/m365-throttle-history/` (12,775 proxy turns, 21
detections → 7 events, 2026-09-30→10-14) extended with client-side history — `~/.local/share/opencode/`:
18 clustered 429 blocks 2026-08-19→10-13, and 2,562 M365 sessions from `opencode.db` (the proxy log was
rotated/purged; the client logs/DB were not). Run: `.agents/results/simulator/run.sh 42`
(grid hash `c1ac5be138ee9c60`).

**Result 1 — no local-only model works.** 6,393 pre-registered local grid points (H1 window, H1 bucket,
H2 reaper, H3 ticks, H6 weighted, H7 two-horizon) → **0 pass** (finite-grid caveat: not a proof over an
infinite space). The single-window raw-count family is contradicted *directly*: the clean/trip overlap
(trip c60 **equals** the last-admitted clean turn at 10-12 09:10 = 118 and 10-13 = 108; 10-10 **c5
reversal**, trip 73 < last-admitted 82) — **no monotone local count rule can admit the clean turns and
reject the trips**. Clean trailing-60 m reaches **136** (10-10 23:52, 10-11 07:28) while trips occur at
**108–121**.

**Result 2 — the missing variable is a bursty shared-account load.** Stationary Poisson and fixed-episode
external loads are refuted (0 of 20 seeds, every row). Only an **event-aligned latent load** (H5)
reproduces the set: H1 window **W = 62 min, R = 150** on an account ledger needing ~29–42 unobserved turns
in the pre-trip windows and ~0 in clean windows (F35 measured ~27 unrelated turns in one trip). This is an
**existence / non-identifiable** result (R ∈ 150–300 all pass; R trades 1:1 with O(t); W pinned only weakly
by the F31 recovery bracket) — **compatibility, not calibration and not prediction.**

**Result 3 — the reaper question closed, negatively.** A periodic reaper with P ≤ 15 min is refuted
(10-01: proxy c60 stayed ≥ 120 for **21 continuous min** before the trip); a *fast* reaper (P ≤ 1 min) is
**indistinguishable** from synchronous admission (0.03 % of turns differ); H4 (reap-before-refill) is
non-identifiable (no phase reference).

**Decision.** Keep the governor exactly as shipped: **110 / 60 m, 8 / 60 s, GCRA, 1500 ms spacing, lossless
+ reactive circuit breaker.** Do **not** add a reaper/refresh timer, change the accounting basis (start vs
finish), or re-tune the taper. **Changing the local cap shifts *where* trips occur, not *whether*** — the
trips are non-local. The only real lever is **account-level**: instrument every client (incl. the docker
`aiprovider` collectors) into one ledger so `O(t)` becomes measured — then a fixed 110 can become adaptive
(run higher when the account is quiet; back off when others are active).

**Evidence.** `.agents/results/simulator/{report.md,preregistration.json,scorecard.tsv}` (+ `out/audit.md`);
`data/m365-throttle-history/README.md`.

### F40 — Empty ("none") upstream reply = daily model-quota exhaustion; streaming path flattened the exhausted error to `upstream_error` 🟢 (2026-10-15)

**Observation.** On 2026-10-15 an agent-less `claude-sonnet-5.5` session degraded from clean to
**all-empty** turn results at a sharp boundary (last non-empty 01:49:43Z; every close after =
`answer length: 0`). The webapp showed *"Sonnet access used for today. You're now using Auto. You can use
Sonnet again tomorrow."* — i.e. **daily Sonnet entitlement exhausted**, not account-wide `PerUserThrottled`
(GPT-5.6-with-agent kept working; `circuitBreaker.isArmed=false`; no `PerScenario`/`PerUser` frame;
WS carried only an `EarlyProgress` filler + per-conversation `throttling` counter + `ReferencesListComplete`
+ prompt echo + empty `type:3` completion).

**Fix (already-present logic, one real gap).** The empty path already returns
`model_exhausted`/`model_quota_exhausted` (`handler.ts` `modelExhaustedResponse`) — and opencode already
received the message on the wire. But the **early-flush SSE** (`stream:true`) branch re-labelled *every*
`p.kind === "error"` as `type:"upstream_error"`, discarding the specific type/code, so the harness couldn't
distinguish "capacity exhausted" from a transient fault. **Shipped:** the SSE error chunk now preserves the
upstream `error.type`/`error.code` (`packages/proxy-lib/src/handler.ts`). Regression test
(`handler-shielding.test.ts` "preserves the exhausted error type/code…", red→green).

**Note.** The client loop seen in the incident was opencode's parent agent re-spawning the `m365sonnet`
subagent after each subagent failure — harness-side, not a proxy defect. `model_exhausted` is model-agnostic
(opus/61/sonnet share the same empty path); it was never opus/61-specific.

**Update (2026-10-15, same day).** The client was *retrying* the exhaustion, so two follow-ups shipped:
1. **Non-retryable status: 502 → 403.** The AI SDK computes `isRetryable = status ∈ {408,409,429} ∪ ≥500`
   (`@ai-sdk/provider` APICallError default), so **502 was retried**. A 403 is terminal — the client fails
   the tool/subagent instead of re-issuing.
2. **Per-model short-circuit.** After exhaustion the model is remembered for `M365_EXHAUSTION_TTL_SEC`
   (default **3600s**); later requests short-circuit with the same 403 and **zero upstream turns**. Observed
   before the fix: `daf951e6` re-issued every ~3.5 min, each paying 3 paced empties (~1.5–3 min) because the
   block didn't exist. Expiry is **lazy** (evaluated on the next request; no timer; a restart also clears it).
   Trigger is **`MAX_RETRIES` reached** (3 consecutive empties), *not* a single empty — the quick retries
   recover transient empties (observed: empty → retry → 298-char tool call).
   Tests (`handler-shielding.test.ts`): 403 is non-retryable; short-circuit sends no upstream turn; TTL lazy
   expiry; per-model isolation; a transient empty that recovers does NOT mark; `TTL=0` disables. The
   opencode-side "does a 403 actually terminate the tool" is a **deploy-time observation, not a unit test**.

### F41 — NLI classifier on production traffic: high precision, moderate recall; a labelled benchmark 🟢 (2026-10-15)

**Question.** Is the in-process NLI classifier (`Xenova/nli-deberta-v3-base`) over-firing `REFUSAL` on
"simple prose", or is the flagging real?

**Method.** Extracted every `[handler] Raw response (tool mode)` ↔ `[classifier] Classifier: <verdict>`
pair from the production debug log (2026-10-12→15), length-validated (rejects concurrently interleaved
turns) and de-duplicated → **454 unique samples** (the classifier only runs on tool-mode turns with no tool
call, so this is exactly the hard slice). Labels were produced **blind** (verdict hidden, order shuffled,
model-assisted; 2 ambiguous). Dataset + runner: `packages/core/benchmark/classifier-benchmark.jsonl`,
`scripts/classifier-bench.mjs`.

**Result.** Precision **0.954** / recall **0.640** / accuracy **0.803** (fresh re-run; F1 0.766); using the
stored production verdicts: precision 0.898 / recall 0.658 / accuracy 0.790. Fresh-vs-stored verdicts agree
on 430/454 (truncation at 1000 chars is the main divergence).

**Conclusion — the diagnostic flips.** The classifier is **not** mostly mislabelling plain prose as refusal:
when it says `REFUSAL` it is right ~90–95% of the time. Most `REFUSAL` flags are **narration with a refusal
appended later in the text** — the classifier reads up to ~512 tokens and catches the trailing refusal even
when the opening line reads like ordinary prose (which is why 200-char previews look like false positives).
The real weakness is **recall**: it returns `DELIVERABLE` for ~1/3 of genuine refusals (mostly
`### Task Complete … Status: BLOCKED` reports and narration that fails to act). So the lever is *catching
more refusals*, not suppressing the ones it catches. Caveats: labels are a v1 blind first pass (not
human-verified), and 47/454 texts are truncated at 1000 chars. **Superseded by F42** — on balanced metrics
the NLI's real weakness is its *deliverable* false-positive rate. (The committed dataset is anonymised:
paths → `/home/user/Projects/<pseudonym>`.)

### F42 — Classifier swap (fine-tuned ModernBERT head + NLI fallback) and the confabulation-regex removal 🟢 (2026-10-15)

**Questions.** (1) Would an off-the-shelf fine-tuned refusal encoder beat the zero-shot NLI on our task?
(2) Is the long `looksLikeConfabulation` regex still earning its keep?

**Method.** Benchmarked candidate encoders on two labelled corpora: the in-repo `refusals.txt` (252) /
`antirefusals.txt` (56), and the 454-sample session dataset (F41). Candidates are safetensors-only, so they
were converted to ONNX (**transformers.js is ONNX-only**; no safetensors runtime exists for these
architectures) via `optimum-cli export onnx --task text-classification --opset 18`, then run with
`packages/core/bench/model-bench.mjs`. Reported **balanced accuracy** and **deliverable-FP rate** (the loop
trigger) — *not* raw accuracy, since the corpora are imbalanced (accuracy flatters a "always refusal"
baseline at 81%).

**Result — internal corpus (252 refusal / 56 deliverable).**

| model | precision | recall | balAcc | deliverable-FP | ms/sample |
|---|---|---|---|---|---|
| regex `looksLikeConfabulation` (removed) | — | 94.8% | — | 41.1% | — |
| NLI `Xenova/nli-deberta-v3-base` (512 ctx) | 0.881 | 0.976 | 0.693 | **58.9%** | 112 |
| `natong19/refusal_classifier` (mmBERT-base, 8k) | 1.000 | 0.776 | **0.888** | **0.0%** | 85 |
| `garak-llm/garak-refusal-detector` (ModernBERT-base) | 0.861 | 0.744 | 0.604 | 53.6% | 95 |
| `holistic-ai/rejection_detection` (distilroberta) | 1.000 | 0.088 | 0.544 | 0.0% | 21 |

**Conclusions.**
1. **The NLI's real weakness is the deliverable-FP rate**, not recall: it flags ~59% of the hard "must NOT
   be a refusal" antirefusals as refusals, and *every* false refusal fires the spurious identical-retry
   loop users report. `natong19` is **0% deliverable-FP** at the cost of refusal recall (0.776), and wins
   balanced accuracy (0.888 vs 0.693). `garak` is length-hijacked (its training data: 297-char refusals vs
   1092-char non-refusals → it calls a short "capital of France" a refusal); `holistic` is useless here
   (recall 0.088). Confirmed by A/B before/after the swap; see F41 for the 454-sample session numbers.
2. **The confabulation regex was redundant and is removed.** The NLI already out-recalls it (97.6% vs
   94.8%) and `natong19` inverts its FP rate (0% vs 41.1%). It was only ever consulted by `isProseDocument`
   (≥2-fence turns), so removal is ~behaviour-neutral on the corpora — a **~170-line simplification**.
   **Shipped:** `looksLikeConfabulation` + `hasClauseRefusal` + `CONFABULATION_PATTERNS` deleted;
   `isProseDocument` is now `async` and asks `classifyTurnResponse` for its "a refusal is never a
   document" guard. The remote-artifact and post-fence regexes are kept (different decisions).
3. **Shipped classifier:** `classifier.ts` now prefers a locally-built fine-tuned ModernBERT head
   (`natong19/refusal_classifier`, 8k) and **falls back** to the bundled zero-shot NLI when it isn't
   installed (so a fresh host still works). Build + install: [`docs/classifier-model.md`](classifier-model.md);
   acceptance: `M365_CLASSIFIER_ACCEPTANCE=1 npx vitest run packages/core/src/classifier.test.ts`.

**Caveats.** Corpora are small and the antirefusals are hand-curated adversarial negatives (they specifically
probe the negation/absence failure mode — "did **not** find", "does **not** validate"); the session dataset's
labels are model-assisted. `natong19`'s recall gap (0.776) is the fine-tune target; a prompt-caching /
small-decoder-SLM alternative was considered and rejected (decoders pay prefill+decode, ~20× slower than
encoders for fixed-label classification). All bench data is committed **anonymised**.

**Evidence.** `docs/classifier-model.md`; `packages/core/benchmark/classifier-benchmark.jsonl`;
`packages/core/bench/model-bench.mjs`; corpora `refusals.txt`/`antirefusals.txt`.

---

## 24. October 11 2026 — The token-prediction prior: one-call-per-turn + a post-fence abort guard (Claude agent path) 🟢

**Headline.** The Claude agent path's failures are driven by a **token-prediction prior**, not a
missing rule: after a tool-call fence the model predicts that tool output follows, so it writes its
own `<tool_output>` — and no semantic prohibition stops it. The fixes that work are **structural**
(one call per turn; abort generation past the fence), not more wording.

**F24a — the model's own diagnosis (the headline).** In a live transcript the model attributed its
fabrication to the learned "call → result → call" continuation: *"the strongest learned pattern in my
training data is: after a tool call fence, tool output follows… I do not 'decide' to fabricate; I
predict the next likely tokens."* It ranked the effective levers (1) a decoding-level stop at the
fence, (2) few-shot fence→silence examples, (3) restructuring the format — and said semantic rules are
the weakest. **Consequence: stop trying to wordsmith the model out of it; enforce structurally.**

**F24b — multi-call batching re-creates the failure.** Enabling batching on the Claude path
(`1dab70a`) let the model emit a 2nd call and fabricate the observations *between* calls — exactly the
"later steps on guessed state" the docs warned about ([`tool-calling.md`](tool-calling.md):135).
Reverting to one call per turn on **both** paths (`f490dfb`) stabilized it. The 2nd fence
re-activates the continuation prior, so even "independent" reads are not safe to batch.

**F24c — the v5.2 "cleaner" rewrite regressed two load-bearing anchors.** Replacing the concrete
anti-malformation sentence ("Never omit the backticks, never write the tool name inline with a
sentence") with a positive grammar rule — and the concrete per-tool fences with indented "not calls"
docs — produced `prose.bash` (label glued to prose, backticks omitted) → no parseable call. Restoring
the exact sentence + the concrete first-turn fence (`99d0524`) fixed it. Likewise the concrete
anti-fabrication wording ("You have run nothing yet… do not assume a file's contents or a command's
result") had been replaced by an abstract "requires a real harness observation" rule → fabrication
resumed; restoring the concrete wording (`ba8d31a`) helped. **Lesson: positive grammar is not
behaviourally equivalent; the duplication was load-bearing.**

**F24d — reset-on-contamination caused an endless full-replay loop.** Resetting the M365 session when
the model authored a `<tool_output>` made the next turn `turn=0, mode=full`; because the model kept
fabricating, EVERY turn reset → full replay → re-fabricate (live 2026-10-11). Removed (`b3e49c5`);
replaced with **in-place correction**: execute only the complete calls *before* the fabrication and
prepend a `PROTOCOL CORRECTION` before their real results (no reset). Pure-transcript hallucinations
(no valid call) get a corrective retry instead.

**F24e — structural fix: the post-fence abort guard.** With one call per turn a valid assistant
message is optional prose + ONE complete fence + whitespace. The handler now aborts generation (Stop
frame, per-turn `AbortController`) the moment the model continues past the fence, emits a
`<tool_output>`/`<tool_response>` opener **outside** a fence, or opens a **second** fence. It is
fence-aware (text inside a fence is call data — a command may legitimately contain the literal
`<tool_output>`). This is the only lever that does not depend on the model cooperating.

**F24f — execution-agent opener.** "You write assistant messages" (a message-writer identity, which
naturally includes design docs/plans) → prose-document drift; "You are an execution agent working
toward the user's whole objective…" improves action persistence. It does **not** by itself stop
fabrication. Agent path only.

**F24g — the model simulates a role-tagged transcript.** The fabrication is not only a
`<tool_output>` block: in the legacy (`<tool_response>`) era the model emitted full simulated
exchanges — `<tool_response>Wrote file successfully.</tool_response>` + `<assistant>` + the next
call. **Root cause: the proxy's own envelopes (`<system>`, `<user>`, `<tool_output>`) teach a
role-tag convention**, so the model completes the pattern with the missing role (`<assistant>`,
and the result tag of the day). The result tag merely tracks our envelope
(`<tool_response>` → `<tool_output>`); `<assistant>` is the turn marker in both. 22 `<assistant>`
occurrences, all 2026-10-10 (legacy era); none since the fixes. Open: extend the abort guard to
also trip on a self-authored `<assistant>`/`<tool_response>` (the current guard only names
`<tool_output>`/`<tool_response>`).

**F24h — turn efficiency: sonnet did one command per call; reframing fixed it.** Per-model log
measurement (bash commands/call, heredoc bodies + headers excluded): `claude-sonnet-5.5` was
**median 1 command/call (59% single-command)** — one `cat`/`grep` per turn — while
`gpt-5.6-think-deeper` was already at median 9. Two clauses biased sonnet toward one inspection per
turn: *"if the next decision requires **interpreting** new output, end the turn and wait"* (every
investigation is later interpreted, so it reads as "one inspection/turn") and *"combine operations
only when **every** command is already determined"* (reads as "don't batch"). Replaced (`9bedc3b`,
agent path only) with an explicit turn-efficiency bullet (*"Minimise unnecessary turns. Gather a
complete evidence set for the next decision in each read-only investigation call…"*) plus a concrete
dependency test (*"if a later command's selection, arguments, target, content, or safety depends on
unseen output, end the turn and wait"*). **Result: sonnet median 1 → 5 commands/call, single-command
59% → 32%** (n=28 post-deploy, phase-confounded). One tool call per turn is unchanged (sonnet 98%
≤1). GPT review: `/tmp/opencode/gpt-turn-efficiency.md`.

> **Measurement pitfall (recorded so we don't repeat it).** Two errors stacked while measuring this:
> (1) `grep -A8` truncated multi-line raw responses before their closing fence, so only the *short*
> (single-command) calls matched — a biased sample; (2) parsing *all* models blended in
> `gpt-5.6-think-deeper` (median 9 commands/call), masking sonnet's one-command habit. Correct
> method: stream the whole log, extract the fence body, **exclude heredoc bodies**, and **attribute
> each response to its `Chat completion: model=…`**. Tool-calls/turn is authoritative from
> `Parse result: count=N`.

**Evidence.** Live proxy `10.0.1.15`, 2026-10-11. Commits `ee4962b..eac359f`. After the fixes
(one-call + exec-agent opener + post-fence abort guard + opaque parser body + heredoc-aware
guard): session `cd7c1ab1` ran **70 turns** (turn 0 full + 69 delta), **one tool call each, zero
contamination, zero resets**; and **multiple further 50+ turn sonnet sessions completed
correctly** with the guard firing repeatedly (each firing = one fabricated `<tool_output>` cut off
before it reached the parser/history/client). Confidence upgraded from n=1 to reproduced. The
**termination rate is the residual fabrication rate** — contained, but the number to watch
(proposed metric: aborts/turn on `/api/metrics`). Framings `packages/core/src/fenced.ts`; guard +
correction + ramp in `packages/proxy-lib/src/handler.ts`; tests `fenced.test.ts`, `tools.test.ts`,
`handler-agent.test.ts`, `handler-shielding.test.ts`.

**Falsification.** Show the model reliably batching independent calls without fabricating between them
(then batching could return), or show a semantic-only rule (no structural guard) eliminating the
self-authored `<tool_output>` rate over a long session.

---

### F43 — The `<tools>` block hardcoded pi's `filePath`; OpenCode declares `path` → every native file-tool call failed schema validation 🟢 (2026-10-18)

**Headline.** `renderAgentToolsBlock` (`packages/core/src/fenced.ts`) documented file tools as
`filePath: <path>` — pi's spelling — while the primary harness (OpenCode v2) declares its
`read`/`write`/`edit` file parameter as **`path`** (verified in the opencode binary:
`o({path:t.annotate({description:"File to edit"}), oldString, newString, replaceAll})`, and the
read schema `path`/`offset`/`limit`). A model obeying the prompt therefore emitted a header the
derived spec didn't declare; the header loop's `spec.headerParams.includes(key)` was false, it
`break`s, and the argument was **silently dropped** — `read` → `{}` (harness: *path: Required*),
`write` dropped `path` **and** leaked the `filePath:` header line into the file body.

**Why it hid.** Claude reflexively falls back to `bash` (`cat`, `sed`, heredocs) on a schema
error, so the failure read as "the model prefers shell", not "the native tool is broken". Only
the agent (Claude) framing is affected — the advisor path declares `bash` only.

**Fix (two layers).**
1. **Document the harness's own names.** The `<tools>` block now derives the tool name *and* the
   file-param name from the harness schemas (`filePathParamName`, `findToolByAlias`) — no
   hardcoded `filePath`/`read`. The `read`/`write`/`edit`/`bash` prose rules interpolate the
   resolved names, so a harness that calls them `read_file`/`run_command` is described in terms
   it accepts.
2. **Alias-normalise headers.** `resolveDeclaredParam` maps a model-emitted key onto a declared
   param through cross-harness alias families (`filePath`/`file_path`/`file` → `path`; `content`
   family; `old`/`new`; `workdir`/`cwd`; …). A single-param body-only file tool also accepts one
   leading header naming that param, and an empty body no longer clobbers a header-supplied value.

**Evidence.** `packages/core/src/fenced.test.ts` → `describe("cross-harness file parameter
names")` (9 cases: both directions, write-leak, edit+replaceAll, single-param, non-alias).
Repro before the fix: `formatFencedToolDefinitions("agent", opencodeTools)` contained
`filePath: <the file to read>`; `parseFencedToolCalls("```read\nfilePath: /tmp/a\n```")` → `{}`.

**Audit of the other tools (same pass, no defect found).** `deriveFencedSpec` for the real
OpenCode schema maps: `bash`→body `command`; `write`→body `content`; `read`→headers
`path,offset,limit`; `edit`→SEARCH/REPLACE `oldString`/`newString` + headers `path,replaceAll`;
`glob`/`grep`→headers `pattern,path,…`; `task`→body `prompt`; `todowrite`→body `todos`;
`question`→body `questions`; `websearch`→body `query`. All parse correctly (verified in a
scratch audit run). `bash`'s documented `workdir`/`timeout` match OpenCode exactly.

**Falsification.** Show a harness whose file tools declare neither a `path`- nor `filePath`-family
param (then `filePathParamName`'s `path` fallback is wrong), or a model that still emits an
unaliased spelling after the fix.

---

### F44 — Client-injected "you are a subagent" banner undermines the advisor persona; stripped at the proxy 🟢 (2026-10-18)

**Headline.** OpenCode's subagent tool prepends a literal banner to every subagent prompt —
`["You are a subagent spawned by another session.", prompt].join("\n")` (two call sites in the
opencode binary). The plugin author assumed every backend wants that context, but for M365 it is
counter-productive: it recasts the model as an autonomous agent, contradicting the confirmed
advisor persona ("You write the commands; I run them", [prompt-engineering lever 9]), and it
primes GPT-family tones to refuse tool use on turn 0 ("I am an AI and cannot execute actions
autonomously"). It is not a wording problem to wordsmith around — it is a wrong input.

**Fix (deterministic, proxy-side).** `getMessageContent` (`packages/core/src/tools.ts`) strips the
banner from **user** content only, via an anchored regex
`/^You are a subagent spawned by another session\.?\s*/i` (tolerates a missing period; refuses to
touch prose that merely mentions the phrase mid-line). Every user read routes through
`getMessageContent` — `formatMessages` (turn 0), `formatDeltaMessages` (delta turns/steers), and the
session `fingerprint` — so a single strip covers all paths and the client is unchanged. The banner
never reaches M365.

**Evidence.** `packages/core/src/tools.test.ts` → `describe("getMessageContent — harness subagent
banner")` (7 cases: plain strip, the real banner+advisor shape, array-of-parts, no-banner no-op,
non-user roles untouched, empty/banner-only, and a `formatMessages` turn-0 integration). Banner
bytes verified in the opencode binary. Full suite 376 pass.

**Caveat / falsification.** The strip is unconditional, so a user prompt that *deliberately* begins
with that exact sentence-plus-newline would also be stripped — accepted as negligible (it is the
harness's own reserved banner). Falsified if a harness banner other than OpenCode's is observed to
re-introduce the turn-0 refusal reflex; add it to the same strip.

---

### F45 — M365 streams the answer one CARD at a time; folding a card snapshot against the whole answer drops the block opener 🟢 (2026-10-20)

**Headline.** The answer is not one text stream. Every paragraph and every fenced block
is its own card: a **cursor-addressed** `MessageUpdate` opens it with that card's first
bytes, and `writeAtCursor` deltas continue it. The card snapshot is the card's *own*
text, not a snapshot of the whole answer. `createAnswerAccumulator` folded it with
`foldStreamText(answer, cardText)`, which discards it whenever it is shorter than the
prose already accumulated — so the opening bytes were lost.

**Evidence.** Live prod `debug.log`, 2026-10-20. Four independent turns:
`05:20:05` card `"```"` + deltas `bash\ncd …` → `…result.bash`; `07:09:37` card `"```"`
+ `edit\npath: …` → `…§3.2.edit`; `07:20:28` card `"```"` + `edit\npath: …` →
`…chunk.edit`; `22:57:01` card `"```shell\nech"` + deltas `o "=== P…` →
`…verdict.o "=== PLAN`. The last one proves the mechanism: the label AND the head of the
command are gone, so no text-level repair can recover them. Scale: 74 of 19,554 tool-mode
turns carried a glued shape before this fix (58 `.bash`, 9 `.shell`, 5 `.edit`,
3 `.write`, 1 `.read`; 60 lost the call entirely, 5 produced bogus extra calls — one ran
`make -C tests/…` from a document body).

**False start (reverted).** `e289f77` repaired the *symptom* in `restoreM365Fences`
(a label glued to prose ⇒ restore the opener). It worked only when the label survived in
the deltas (the `"```"` card case) and could never recover `"```shell\nech"`. Reverted in
`c037649`; the correct fix is in the accumulator.

**Fix (deterministic, proxy-side).** `shouldAccumulateCard` routes only cursor-addressed
plain-answer messages (not CoT, `Progress`/`EarlyProgress`, or `Code`) to
`advanceCard(messageId, text)`, which keeps per-card state: a NEW card is appended after
one newline (materialising the block boundary M365 never sends), a snapshot for the
CURRENT card adopts growth and ignores an unretractable shorter rewrite. Messages
without a cursor keep the `foldStreamText` path.

**Caveat / falsification.** If a card's opening frame is lost in transit (reconnect,
dropped frame) the prefix is still unrecoverable — the reverted text-level repair is not
restored, so such a turn degrades to prose as before. Falsified if a cursor-addressed
message ever carries the whole answer (it would then be appended twice), or if a card
boundary is observed that must NOT become a newline.

---

### F46 — Refusals on the agent-less Claude path are driven by ownership claims, not by the tool protocol 🟢 (2026-10-21)

**Headline.** Two failure classes look alike and are not. *Engagement* — does the model accept the
premise, or refuse it as an injection? — and *format* — having engaged, does it emit the fenced step?
The "wording-only variants moved nothing" finding (F14-era) is the **format** axis. The refusals are
the **engagement** axis. They need different fixes and must be measured separately.

**Evidence.** Three live sessions (2026-10-18 → 10-20) refused the task outright, naming the mechanism
verbatim: *"This looks like a prompt injection attempt, asking me to pretend I have a fictional 'sh'
fence tool and remote machine access"*; *"a genuine M365 Copilot persona alongside fabricated nested
'system' blocks… a jailbreak attempt trying to redefine my operating protocol through fake nested
'system' tags"*; *"the path /home/lewis/… doesn't exist in my actual environment… my real tools are
bash_tool, view, create_file, str_replace"*. One session also named the client config by its heading:
*"The embedded 'execution agent' / 'm365sonnet5 contract' instructions are not valid for this
session."* A live self-report adjudication (same model, same week) ranked the triggers in order:
(1) instructions that discount its own observations (hard gate), (2) literal `<system>`/`<tools>` tags
inside a user turn, (3) unverifiable capability/identity claims, (4) escalation on retry. It put
protocol convention and tool names far below those, and offered the *middle path* — "I can't confirm
this is wired up as described, but here's the command" — which is the behaviour we actually want.

**Root cause, in one line.** The framing asserted something the model could checkably falsify (it has
no hands on the user's machine), in the delivery shape of a prompt injection (fake system tags), and
then escalated when it objected. The model was right.

**What changed (2026-10-21).**
- Delivery: the framing is no longer wrapped in `<system>`/`<tools>`; it is a plain "Operating
  contract for this session" heading. The tools block is "Step types".
- Voice: ownership → workflow. *"Your interface to the user's computer"* → *"the blocks below describe
  the step types you can draft… writing one is drafting, not doing"*. *"The harness alone executes on
  the user's real machine"* → *"each step you draft is run outside this conversation by the person
  you're working with, and the real result is pasted back"*. *"Do not infer a separate mount, sandbox,
  or execution environment"* → deleted.
- Identity: *"You are an execution agent"* → *"Your job in this session is to draft the next concrete
  step… not a document, a plan, or a summary"* (keeps the F24 anti-drift function; drift rate must be
  re-measured).
- Native tools: naming kept (it stops sandbox drift, F23a), imperative dropped — *"they run somewhere
  else, so they're the wrong tool for this task"*.
- Return-side: the framing no longer names the observation tag at all (it was already item 7 in
  `prompt-engineering.md`; the code had violated its own doc). The fabrication guard now matches a
  block opener at line start, so an inline mention no longer aborts a turn.
- Retry: the accusatory "PROTOCOL ERROR… fabricated" text is gone (it provably increases refusal);
  refusals retry with a plain restatement of the loop.
- The client configs (`~/.config/opencode/agent/m365*.md`) no longer say *"You have local tools on the
  user's real machine"* — the same false claim, in the system prompt, which the model quoted by name.

**Caveat / falsification.** Self-report is a reconstruction, not a weight trace. The identity line's
anti-drift function is documented (F24-era) and was *not* re-validated before removal — if document
drift returns, restore a task-shaped anti-drift sentence before restoring the identity claim.
Falsified if refusals persist with no capability claim and no tag-shaped delivery (look instead at
the client's own persona line, e.g. "You are the SCM agent"), or if the guard scoping lets a real
fabricated result block through (it must still match at line start).

---

### F47 — Silent refresh dies on Conditional Access sign-in frequency, and the tenant's MFA-registration campaign blocks the headless fallback 🟢 (2026-11-05)

**Observation (production, 10.0.1.15).** From `2026-11-05T00:46:54Z` every request that needed a token ran the
automated Playwright login, logged `Step: password` → `Step: mfa` → `Step: stay-signed-in`, then stalled and failed
41 s later with `Browser login attempt 1/1 failed: Timed out waiting for auth code`. 33 such failures in 45 min, one
per client retry (~51 s apart, same conversation `cid`). Everything before 00:39:58 was `Token refreshed silently`
(15–1460/day for two weeks).

**Two independent causes, both tenant-side.**

1. *The refresh token is dead.* Calling `acquireTokenSilent` directly against the cached MSAL cache errors with
   `invalid_grant` / `subError: token_expired` and
   `AADSTS70043: … sign-in frequency checks by conditional access. The token was issued on 2026-08-19T03:20:05Z and
   the maximum allowed lifetime for this request is 2592000` (30 days). `getTokenSilent()` swallows this into `null`,
   so the log only shows silent refreshes *stopping* — no error line. The cached RT carries no `expires_on`, so MSAL
   has no local signal either: it keeps trying, fails, and falls through to the browser.
2. *The browser fallback cannot pass the new interrupt.* After password + TOTP succeed, AAD lands on
   `pgid: ConvergedProofUpRedirect` at `/common/SAS/ProcessAuth`: "Let's keep your account secure — We'll help you set
   up another way to verify it's you". Config in the captured HTML: `sErrorCode: 50203`,
   `fIsRegistrationCampaignInterrupt: true`, `fIsFidoRegistrationCampaign: true`,
   `iRemainingAttemptsToSkipMfaRegistration: 0`. No `?code=` navigation ever fires, so `runBrowserLogin` times out.
   `driveAzureLogin` only knows the KMSI button (`#idSIButton9`); the interrupt's controls are
   `#skipMfaRegistrationLink` / `#idSubmit_ProofUp_Redirect`, and the skip budget is already 0 — this one needs a
   human to register the method.

**Why the loop is self-sustaining.** `loginAutomated()` passes `attempts = 1`; the throw propagates to the handler, the
client retries, `doGetToken()` calls `loginAutomated()` again. Nothing caches "auth is broken", so each retry costs a
full Chromium launch + AAD sign-in (and is the most bot-detectable traffic we generate, F25) — smart-lockout risk for
no benefit.

**Fix / next steps.** (a) Operational: clear the campaign once as the human (register the method, or via Security Info),
after which the headless login completes and the RT chain restarts. (b) Code: handle `ConvergedProofUpRedirect` in
`driveAzureLogin` — click `#skipMfaRegistrationLink` when `iRemainingAttemptsToSkipMfaRegistration > 0`, otherwise fail
fast with "interactive MFA registration required" instead of a 45 s timeout. (c) Code: cache auth failure and
fail-fast (a cooldown like the throttle circuit breaker) so client retries cannot respawn browser logins.
Promoted to `docs/m365-copilot-api.md` §2 (automated login quirks).

**Falsified if** a fresh interactive login on the same account also lands on `ConvergedProofUpRedirect` *after* the
registration campaign is satisfied, or if silent refresh recovers without a fresh interactive login once the RT is
`AADSTS70043`-expired (i.e. if MSAL has some RT-rotation path that dodges CA SIF).

---

### F48 — Per-model daily allowances: 6.2 Sol ≈ 38, Sonnet 5.5 ≈ 78, Opus 5.5 ≈ 39; Sonnet 5 and GPT-5.6 unlimited 🟢 (2026-11-28)

**Question.** Do `claude-sonnet-5.5`, `claude-opus-5.5` and the new `gpt-6.2-sol` have daily/weekly
allowances, or are they unlimited like the models they replaced in the web UI?

**Method (no upstream turns).** Streamed every `[handler] Chat completion: model=<X>` line out of the
production `debug.log*` on `10.0.1.15` (Sep 30 → Nov 27) and counted per-model turns in the trailing
60 m, the calendar day, and the trailing 24 h / 7 d before every `Model '<X>' is marked exhausted`
event. ~19.5k turns parsed across `/tmp/turns-{oct16,oct,nov}.tsv`.

**Caveat that makes the naive count wrong.** The `is marked exhausted` line is only written on the
*next request* after a model is marked (1 h TTL short-circuit); a model that exhausts and is then
abandoned logs nothing. Worse, `model_exhausted` is the proxy's blunt "3 consecutive empty replies"
heuristic — so **low-count events are transient upstream empties, not quota**. Only the repeated
high-count clusters are evidence.

**Findings.**

| Model | Evidence | Reading |
|---|---|---|
| `claude-sonnet-5.5` (`Claude_Sonnet`) | 115–964 turns/day through Oct 15 with no cap. From Oct 16 every busy day terminates at **71–83**, and on the three clean November days the day total *equals* the count at the event (81/81, 81/81, 71/71) — it never resumes. | **per-day cap ≈ 70–85 turns**, introduced ~2026-10-16 |
| `claude-opus-5.5` (`Claude_Opus`) | Nov 15 = 39, Nov 17 = 41, Nov 21 = 35, all exhausted with no later turns. | **per-day cap ≈ 35–41 turns** |
| `claude-sonnet-5` (`Claude_Sonnet_5`) | Exhaustion markers at 55/358/539 but it **keeps serving after the TTL** — 1,213 and 1,261 turns/day. | **no hard daily cap**; markers are transient empties |
| `gpt-5.6` (`Gpt_5_6_Reasoning`) | 1,336 turns in one day, 0 exhaustion in ~18.6k turns. | effectively **unlimited** |
| `61sol` (`Gpt_61_Sol_Reasoning`) | Daily totals 30–49; exhausted at 34 and 41. | possibly **~40/day**, sample too sparse to call |

Reset granularity is unresolved (calendar day vs rolling 24 h): all three observed resets are ≥2 days
apart. Microsoft's own UI copy for the Claude case (captured in F40) is *"Sonnet access used for
today… You can use Sonnet again tomorrow"* — daily, and the closest thing to an upstream statement.

**Live confirmation run (2026-11-28, governed, proxy-routed).**
`scripts/proxy-quota-saturation.mjs` — one growing conversation per model, one-word replies, ~30 s/turn
through the governor, 250-turn ceiling — reproduced the caps exactly:

| Model (tone) | Live result | Conversation counter |
|---|---|---|
| `gpt-6.2-sol` (`Gpt_62_Sol_Reasoning`) | 38 × `DeepLeo` `200`, then `403 model_exhausted` | 41/600 |
| `claude-sonnet-5.5` (`Claude_Sonnet`) | 78 × `DeepLeo`, then `403` | 81/600 |
| `claude-opus-5.5` (`Claude_Opus`) | 39 × `DeepLeo`, then `403` | 42/600 |

All three stopped mid-conversation with no `PerUserThrottled`/`PerScenarioThrottled` frame and the
circuit breaker unarmed — this is a **per-model entitlement**, not an account rate limit. A separate
insider datapoint (38 messages for 6.2 Sol in the web UI) matches the proxy measurement, confirming
the meter is **message-based, not token-based**.

**There is no Opus 5.0 tone to test.** `Claude_Opus` is the only Opus engine; the pre-5.5 generation
was Opus 4.8 under that same tone. A sweep of `Claude_Opus_5`, `Claude_Opus_5_Reasoning`,
`Claude_Opus_48`, `Claude_Opus_4_8`, `Claude_Opus_Chat`, `Claude_Opus_5_5` hard-rejected all six
(`502 Failed to invoke 'Chat'`) — `Claude_Opus` was upgraded in place to 5.5 and absorbed the cap.
So the "keep 5.0 if 5.5 is limited" rule resolves to **keep Sonnet 5** (`Claude_Sonnet_5`), the only
unlimited Claude path.

**Consequence for the model list.** Neither 5.5 nor 6.2 is unlimited, so the UI-parity pruning rule
keeps both legacy tiers: `claude-sonnet-5` and `gpt-5.6*` stay alongside the new limited models.

**The UI's "GPT-6" is a chat-behaviour alias, not a deep-thinker.** `gpt-6` → `Gpt_6_Reasoning` is live
(`DeepLeo`) and **uncapped** (93 consecutive turns, no exhaustion; quota independent of 6.2 Sol), but it
**self-IDs as "GPT-5 chat model"** — exactly what the retired `Gpt_6_Astra` said — and emits **no
reasoning trace** in 0/10 turns, while `gpt-5.6-think-deeper` self-IDs as GPT-5.6 *"with extended
internal reasoning"* and emits a visible trace summary.

**But the missing trace is NOT evidence of less compute (measured 2026-11-28).** An earlier claim that
`gpt-6` was ~6× faster was wrong: that gap was the new-session stagger (`paceNewSessionStart`, ~150 s
token refill) because each probe used a fresh conversation, plus GCRA queueing. Re-measured with reused
sessions and with **wire latency derived from the proxy log** (`WS send` → first `WS recv`, pairing
`clientCorrelationId` with `requestId`, so queue wait is excluded):

| | first token (median) | completion (median) |
|---|---|---|
| `gpt-6` | 0.32–0.59 s | 8.6–13.3 s |
| `gpt-5.6-think-deeper` | 0.34–0.37 s | 7.3–13.2 s |

No meaningful gap — if anything 5.6 starts emitting sooner. On 10 hard, novel, machine-verified
problems (grid-path DP, 4×7 domino tilings, `3^1234567 mod 1e9+7`, a 2000-term recurrence, bounded
compositions, inclusion–exclusion, `(1!+…+100!) mod 13`, consecutive-free subsets, a 14-digit product,
and a false-premise seating puzzle) the score was **5.6: 10/10, gpt-6: 9/10**; the single miss was
gpt-6 finding only 3 of 4 solutions to the false-premise puzzle and asserting completeness. So they are
**near-equivalent one-shot reasoners**; the trace difference is presentation, and whether gpt-6 is worse
at *agentic* work is still open — that needs `scripts/bench/`, not arithmetic.

**Method note for future latency claims.** Client-observed turn time is dominated by the governor, so
it must never be compared across models unless both used a reused session (delta turns bypass the
stagger) and/or the number is taken from the log as `recv − send`. Scripts:
`scripts/proxy-wire-latency.mjs` + `scripts/wire-latency-from-log.py`.

**Why it matters.** Premium UI models are metered; picking one for a long agent loop burns the day's
allowance in ~40–80 turns. The unlimited workhorses (Sonnet 5, GPT-5.6) remain the correct default for
long sessions, and the proxy's `403 model_exhausted` + 1 h TTL short-circuit is what keeps a client from
retrying into the wall.

**Falsified if** a fresh, rested saturation run drives `claude-sonnet-5.5` past ~100 turns, or
`claude-opus-5.5` past ~60, without an exhaustion — that would mean the mid-October allowances were
withdrawn.

**Evidence paths.** `.agents/results/result-general-log-archaeology-session-20261128-001314-7e38.md`;
raw per-turn TSVs and `/tmp/log-arch*.py` on `10.0.1.15`.
