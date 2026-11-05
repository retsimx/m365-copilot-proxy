import * as msal from "@azure/msal-node";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { execSync } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";

const CLIENT_ID = "c0ab8ce9-e9a0-42e7-b064-33d422df41f1";
const AUTHORITY = "https://login.microsoftonline.com/common";
const REDIRECT_URI =
  "https://login.microsoftonline.com/common/oauth2/nativeclient";
const SCOPES = [
  "https://substrate.office.com/sydney/M365Chat.Read",
  "https://substrate.office.com/sydney/sydney.readwrite",
];

// Generated-image bytes live on designerapp.officeapps.live.com behind SharePoint
// Embedded (§14). The Sydney token 401s there; the artifact wants a token for the
// designerapp *service*. Our own first-party client IS preauthorized for it (the
// web client mints it via refresh_token), so acquireTokenSilent works — confirmed
// fetching a 2.3 MB PNG. Note it's an RSA-OAEP JWE, opaque to us; we pass it through.
const IMAGE_ARTIFACT_SCOPES = [
  "https://designerappservice.officeapps.live.com/.default",
];

/** Token that authorizes fetching a generated-image artifact URL (§14). Silent
 *  from the cached refresh token; falls back to the same automated login as chat. */
export function getImageArtifactToken(): Promise<string | null> {
  return getTokenForScope(IMAGE_ARTIFACT_SCOPES);
}

import { createLogger } from "./log.js";
const log = createLogger("auth");

const CONFIG_DIR = join(homedir(), ".config", "opencode-m365");

function resolveFile(envVar: string, defaultName: string): string {
  if (process.env[envVar]) return process.env[envVar]!;
  mkdirSync(CONFIG_DIR, { recursive: true });
  return join(CONFIG_DIR, defaultName);
}

const CACHE_FILE = resolveFile("M365_CACHE_FILE", "msal-cache.json");
const SECRETS_FILE = resolveFile("M365_SECRETS_FILE", "secrets.json");

// Browser identity for both login paths. These defaults are the §11 F25
// anti-fingerprint config — empirically tuned against AAD's bot scoring for the
// account this was built on, hence overridable rather than derived: a wrong
// locale is cosmetic, but silently changing a fingerprint that currently passes
// is not worth the risk. Set these if AAD treats your automated login as a bot.
const LOGIN_LOCALE = process.env.M365_LOGIN_LOCALE ?? "en-GB";
const LOGIN_TIMEZONE = process.env.M365_LOGIN_TIMEZONE ?? "Europe/Copenhagen";

/** Human completes SSO/MFA by hand (§13). Off by default: it opens a real window. */
function interactiveApprovalEnabled(): boolean {
  return process.env.M365_ENABLE_INTERACTIVE_APPROVAL === "1";
}

function interactiveAllowed(): boolean {
  return process.env.M365_NO_INTERACTIVE !== "1";
}

function interactiveTimeoutMs(): number {
  const raw = Number(process.env.M365_INTERACTIVE_TIMEOUT_MS ?? 600_000);
  return Number.isFinite(raw) && raw > 0 ? raw : 600_000;
}

// --- MSAL cache persistence ---

function loadCache(app: msal.PublicClientApplication) {
  if (existsSync(CACHE_FILE)) {
    try {
      app.getTokenCache().deserialize(readFileSync(CACHE_FILE, "utf-8"));
    } catch {}
  }
}

function saveCache(app: msal.PublicClientApplication) {
  try {
    writeFileSync(CACHE_FILE, app.getTokenCache().serialize());
  } catch {}
}

let _app: msal.PublicClientApplication | null = null;

function getApp(): msal.PublicClientApplication {
  if (!_app) {
    _app = new msal.PublicClientApplication({
      auth: { clientId: CLIENT_ID, authority: AUTHORITY },
    });
    loadCache(_app);
  }
  return _app;
}

// --- PKCE helpers ---

async function buildAuthUrlForScopes(app: msal.PublicClientApplication, scopes: string[]) {
  const cryptoProvider = new msal.CryptoProvider();
  const { verifier, challenge } = await cryptoProvider.generatePkceCodes();

  const authUrl = await app.getAuthCodeUrl({
    scopes,
    redirectUri: REDIRECT_URI,
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
  });

  return { authUrl, verifier };
}

// --- Shared automated browser login ---

const LOGIN_DEBUG_DIR = join(CONFIG_DIR, "login-debug");

// A PERSISTENT browser profile is the biggest anti-detection lever (docs/hypotheses.md
// §11, H-R3). It keeps the AAD session cookies (`ESTSAUTH*`) and device cookie across
// runs, so after the first login subsequent ones are SSO-silent (no password/TOTP page)
// AND present as a *returning familiar device* — which is exactly what Entra ID's risk
// engine scores as low-risk. A fresh ephemeral context (the old behaviour) looked like a
// brand-new unfamiliar device on every single login. Override with M365_BROWSER_PROFILE.
const BROWSER_PROFILE_DIR = resolveFile("M365_BROWSER_PROFILE", "browser-profile");

// A coherent, non-headless-looking UA that MATCHES the platform we actually run on
// (Linux). The default headless Chromium advertises `HeadlessChrome/<v>` in both
// navigator.userAgent AND the HTTP User-Agent header — a direct "I'm a bot" tell that
// login.microsoftonline.com's device-fingerprinting reads. We override it at the context
// level (fixes both layers). Deliberately NOT spoofing a different OS: a Windows UA on a
// Linux navigator.platform is itself an incoherent, flaggable fingerprint (F25 Config-B).
const LOGIN_USER_AGENT =
  process.env.M365_LOGIN_UA ??
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";

interface Credentials {
  email: string;
  password: string;
  mfaSecret: string;
}

/**
 * Resolve a usable Chromium executable. Playwright's bundled chrome-headless-shell
 * is not patched for NixOS (fails on libglib-2.0.so.0), so prefer an explicit
 * CHROMIUM_PATH, then a system chromium on PATH. Returns undefined to let
 * Playwright use its bundled browser (works on patched/standard distros).
 */
function resolveChromiumPath(): string | undefined {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  for (const bin of ["chromium", "chromium-browser", "google-chrome", "chrome"]) {
    try {
      const found = execSync(`command -v ${bin}`, { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim();
      if (found) {
        log.info(`Resolved system browser: ${found}`);
        return found;
      }
    } catch {
      // not on PATH, try next
    }
  }
  return undefined;
}

async function capture(page: any, label: string): Promise<void> {
  try {
    mkdirSync(LOGIN_DEBUG_DIR, { recursive: true });
    await page.screenshot({
      path: join(LOGIN_DEBUG_DIR, `${label}.png`),
      fullPage: true,
    });
    writeFileSync(join(LOGIN_DEBUG_DIR, `${label}.html`), await page.content());
    // Write the URL unconditionally (independent of the debug-log flag).
    writeFileSync(join(LOGIN_DEBUG_DIR, `${label}.url.txt`), page.url());
    log.info(`Captured ${label} — url: ${page.url()}`);
  } catch (e: any) {
    log.error(`Failed to capture ${label}: ${e?.message}`);
  }
}

/**
 * Fill a visible input and verify the value actually landed. The converged AAD
 * login page keeps hidden duplicate inputs around, so a naive fill can target a
 * stale hidden node and leave the visible field empty. Refill via typing if so.
 */
async function fillVerified(
  page: any,
  selector: string,
  value: string,
  label: string,
): Promise<void> {
  const loc = page.locator(`${selector}:visible`).first();
  await loc.waitFor({ state: "visible", timeout: 20000 });
  await loc.click();
  await loc.fill(value);
  let got = await loc.inputValue();
  if (got !== value) {
    log.info(`${label}: fill mismatch (${got.length} chars), retyping`);
    await loc.fill("");
    await loc.pressSequentially(value, { delay: 20 });
    got = await loc.inputValue();
  }
  if (got !== value) {
    throw new Error(`${label}: field still empty after refill`);
  }
}

/** Click the visible primary submit button (Next / Sign in / Verify / Yes). */
async function clickSubmit(page: any): Promise<void> {
  await page
    .locator('input[type="submit"]:visible, button[type="submit"]:visible')
    .first()
    .click();
}

/** Whether a field becomes visible within `timeout` ms — lets us skip steps that a
 *  persistent-profile SSO login has already satisfied (no email/password/TOTP prompt). */
async function isVisibleSoon(page: any, selector: string, timeout: number): Promise<boolean> {
  try {
    await page.locator(`${selector}:visible`).first().waitFor({ state: "visible", timeout });
    return true;
  } catch {
    return false;
  }
}

/**
 * Handle the "Pick an account" picker. A persistent-profile SSO login (H-R3) lands on
 * an account-tile list instead of the email form; we must CLICK our account's tile to
 * proceed, or the page just sits at /authorize and the code never redirects. On the cold
 * path no picker appears, so this is a quick no-op. Returns true if a tile was clicked.
 */
async function clickAccountTileIfPresent(page: any, email: string): Promise<boolean> {
  // No picker on the cold path — bail quickly so we fall through to the email form.
  try {
    await page.locator("#tilesHolder:visible").first().waitFor({ state: "visible", timeout: 5000 });
  } catch {
    return false;
  }
  // The tile's data-test-id is the account address LOWERCASED (the aria-label instead
  // capitalises the local part, and CSS substring matching is case-sensitive — matching
  // aria-label was the bug). Fall back to the first non-menu account tile if the exact
  // id doesn't match (e.g. a differently-cased stored email).
  const tile = page
    .locator(
      `[data-test-id="${email.toLowerCase()}"]:visible, ` +
      `#tilesHolder .tile [role="button"][data-test-id]:not([data-test-id$="-menu-dots"]):visible`,
    )
    .first();
  try {
    await tile.waitFor({ state: "visible", timeout: 5000 });
    await tile.click();
    log.info("Account picker — clicked remembered account tile (SSO)");
    return true;
  } catch {
    return false;
  }
}

// --- Post-credential AAD interrupts -----------------------------------------
//
// Between a SUCCESSFUL password/TOTP submit and the `…/oauth2/nativeclient?code=…`
// redirect, AAD can insert extra pages. Unhandled, none of them ever produce a code,
// so the login dies as "Timed out waiting for auth code" and every caller fails.
//
// Two are known live (§13/F47):
//  1. "Stay signed in?" (KMSI)            → click `#idSIButton9` (Yes).
//  2. MFA-registration campaign interrupt → `pgid: ConvergedProofUpRedirect` at
//     `/common/SAS/ProcessAuth`, "Let's keep your account secure — We'll help you set
//     up another way to verify it's you" (`sErrorCode: 50203`). Its skip link
//     `#skipMfaRegistrationLink` ("Not now") lands on `/common/resume?skipmfaregistration=1`,
//     which then shows a bare **"Continue"** page — both must be clicked through.
//     The page's primary button is `#idSubmit_ProofUp_Redirect`: when it reads "Next"
//     it opens the registration wizard, which only a human can finish, so we must NOT
//     click it — we fail loudly instead of stalling out.

export interface PostAuthPageState {
  url: string;
  /** "Not now" on the MFA-registration campaign interrupt. */
  skipLinkVisible: boolean;
  /** "Stay signed in?" → Yes (`#idSIButton9`). */
  kmsiVisible: boolean;
  /** The campaign interrupt's primary button (`#idSubmit_ProofUp_Redirect`). */
  proofUpPrimaryVisible: boolean;
  /** Its label — "Continue" is a harmless acknowledgement, "Next" starts registration. */
  proofUpPrimaryLabel: string | null;
  /** A bare "Continue" control (the page the skip link lands on). */
  continueControlVisible: boolean;
}

export type PostAuthAction =
  | "done"
  | "skip-mfa"
  | "continue"
  | "kmsi"
  | "register-required"
  | "wait";

/**
 * Decision table for the interrupt loop. Exported and pure because the ORDERING is the
 * load-bearing part: `#idSubmit_ProofUp_Redirect` shares the page with the skip link, so
 * testing it first (or clicking it when it reads "Next") starts MFA registration and
 * strands the login. Skip → Continue → KMSI → (Next = give up) → wait.
 */
export function nextPostAuthAction(state: PostAuthPageState): PostAuthAction {
  if (state.url.includes("/oauth2/nativeclient")) return "done";
  if (state.skipLinkVisible) return "skip-mfa";
  if (state.continueControlVisible) return "continue";
  if (state.kmsiVisible) return "kmsi";
  if (state.proofUpPrimaryVisible) {
    const label = (state.proofUpPrimaryLabel ?? "").trim().toLowerCase();
    return label === "continue" ? "continue" : "register-required";
  }
  return "wait";
}

/** Raised when the tenant demands a NEW MFA method — nothing automated can finish it. */
export const MFA_REGISTRATION_REQUIRED =
  'Tenant requires MFA method registration ("Let\'s keep your account secure", AAD 50203 / ConvergedProofUpRedirect) ' +
  'and "Not now" was not offered. A human must register an authentication method once for this account; ' +
  "then the automated login works again. See login-debug/ for the captured page.";

const POST_AUTH_DEADLINE_MS = 25_000;
const MAX_INTERRUPT_ACTIONS = 8;

const CONTINUE_SELECTORS = [
  'input[type="submit"][value="Continue" i]',
  'input[type="button"][value="Continue" i]',
  'button:has-text("Continue")',
];

/** First visibly-rendered locator among `selectors`, or null. Never throws: a probe is
 *  allowed to land mid-navigation (execution context destroyed) and that just means
 *  "not visible yet". */
async function firstVisible(page: any, selectors: string[]): Promise<any | null> {
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector).first();
      if (await locator.isVisible()) return locator;
    } catch {
      // mid-navigation / detached node
    }
  }
  return null;
}

async function readPostAuthState(page: any): Promise<PostAuthPageState> {
  const skip = await firstVisible(page, ["#skipMfaRegistrationLink"]);
  const kmsi = await firstVisible(page, ["#idSIButton9"]);
  const proofUp = await firstVisible(page, ["#idSubmit_ProofUp_Redirect"]);
  const cont = await firstVisible(page, CONTINUE_SELECTORS);

  let proofUpPrimaryLabel: string | null = null;
  if (proofUp) {
    proofUpPrimaryLabel =
      (await proofUp.getAttribute("value").catch(() => null)) ??
      (await proofUp.innerText().catch(() => null));
  }

  return {
    url: page.url(),
    skipLinkVisible: !!skip,
    kmsiVisible: !!kmsi,
    proofUpPrimaryVisible: !!proofUp,
    proofUpPrimaryLabel,
    continueControlVisible: !!cont,
  };
}

/**
 * Click through the post-credential interrupt pages until the nativeclient redirect
 * fires (or we run out of budget). The state is re-read after EVERY click, because the
 * pages chain: "Not now" → `/resume?skipmfaregistration=1` → **"Continue"** → **"Stay
 * signed in?"** → nativeclient. A single-shot handler gets stranded at the second hop,
 * which is exactly how the 2026-11-05 outage looked.
 *
 * Throws `MFA_REGISTRATION_REQUIRED` when the only remaining path is a human
 * registering a method — failing fast beats a 45 s stall.
 */
async function clearPostAuthInterrupts(page: any): Promise<void> {
  const deadline = Date.now() + POST_AUTH_DEADLINE_MS;
  let actions = 0;
  let skips = 0;

  while (Date.now() < deadline) {
    const state = await readPostAuthState(page);
    const action = nextPostAuthAction(state);
    if (action === "done") return;
    if (action === "wait") {
      await page.waitForTimeout(250).catch(() => {});
      continue;
    }
    if (++actions > MAX_INTERRUPT_ACTIONS) break;

    if (action === "skip-mfa") {
      skips++;
      log.info(`MFA registration campaign — clicking "Not now" (${skips}/${MAX_INTERRUPT_ACTIONS})`);
      const link = await firstVisible(page, ["#skipMfaRegistrationLink"]);
      await link?.click({ timeout: 8000 }).catch(() => {});
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      continue;
    }

    if (action === "continue") {
      log.info('Post-auth interrupt — clicking "Continue"');
      const button = await firstVisible(page, [...CONTINUE_SELECTORS, "#idSubmit_ProofUp_Redirect"]);
      await button?.click({ timeout: 8000 }).catch(() => {});
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      continue;
    }

    if (action === "kmsi") {
      log.info("Step: stay-signed-in");
      const yes = await firstVisible(page, ["#idSIButton9"]);
      await yes?.click({ timeout: 8000 }).catch(() => {});
      continue;
    }

    log.error(
      "MFA registration interrupt — the tenant wants a new method registered and is not offering \"Not now\"",
    );
    throw new Error(MFA_REGISTRATION_REQUIRED);
  }

  log.info("Post-auth interrupts settled without a nativeclient redirect");
}

/**
 * Drive the Azure AD interactive login form using stored credentials + TOTP.
 * Each step is OPTIONAL: with a persistent profile (H-R3) a returning session is
 * SSO-silent, so the email/password/TOTP prompts may not appear at all and AAD
 * redirects straight through with the auth code. We only fill a step when its field
 * actually shows, so both the cold (fresh-profile) and warm (SSO) paths work.
 */
async function driveAzureLogin(page: any, creds: Credentials): Promise<void> {
  const { TOTP } = await import("otpauth");

  await capture(page, "step0-landing");

  // SSO returning session shows the account picker first — click our tile to proceed.
  // Picking a tile IS the account selection, so skip the email step afterward: the page
  // goes straight to "Enter password", and re-entering the email there matches a stale
  // hidden loginfmt and derails the flow (the password step then never runs).
  const picked = await clickAccountTileIfPresent(page, creds.email);

  if (!picked && (await isVisibleSoon(page, 'input[name="loginfmt"]', 8000))) {
    log.info("Step: email");
    await fillVerified(page, 'input[name="loginfmt"]', creds.email, "email");
    await clickSubmit(page);
    await capture(page, "step1-after-email");
  } else {
    log.info(`Step: email skipped (${picked ? "picked account tile" : "SSO — no email prompt"})`);
  }

  if (await isVisibleSoon(page, 'input[name="passwd"]', 8000)) {
    log.info("Step: password");
    await fillVerified(page, 'input[name="passwd"]', creds.password, "password");
    await clickSubmit(page);
    await capture(page, "step2-after-password");
  } else {
    log.info("Step: password skipped (SSO — no password prompt)");
  }

  if (await isVisibleSoon(page, 'input[name="otc"]', 8000)) {
    log.info("Step: mfa");
    const otpCode = new TOTP({ secret: creds.mfaSecret }).generate();
    await fillVerified(page, 'input[name="otc"]', otpCode, "otc");
    await clickSubmit(page);
    await capture(page, "step3-after-mfa");
  } else {
    log.info("Step: mfa skipped (SSO — no TOTP prompt)");
  }

  // Post-credential interrupts: "Stay signed in?" (accepting it persists
  // ESTSAUTHPERSISTENT into our profile, which is what makes the NEXT login SSO-silent +
  // device-familiar) and the tenant's MFA-registration campaign ("Not now" + "Continue").
  // Best-effort for KMSI, fatal-by-design when only registration is left.
  await clearPostAuthInterrupts(page);
}

/** Last per-attempt browser-login error — surfaced in the thrown message + cooldown. */
let lastLoginFailure: string | null = null;

/**
 * Acquire a token for the given scopes via a headless browser login.
 * Retries up to `attempts` times, capturing screenshots/HTML on each failure.
 * TOTP codes are single-use per 30s window, so retries wait for a fresh window.
 * Returns null if all attempts fail.
 */
async function runBrowserLogin(
  app: msal.PublicClientApplication,
  scopes: string[],
  creds: Credentials,
  attempts = 3,
): Promise<string | null> {
  const { chromium } = await import("playwright");

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { authUrl, verifier } = await buildAuthUrlForScopes(app, scopes);
    // Persistent context (H-R3): reuse one on-disk profile so AAD session/device
    // cookies survive → later logins are SSO-silent + look like a familiar device.
    // Hardening: kill the automation tells the AAD fingerprinter reads — the
    // AutomationControlled blink feature and navigator.webdriver — and present a
    // coherent Linux Chrome UA instead of the default `HeadlessChrome` string.
    const context = await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, {
      headless: true,
      executablePath: resolveChromiumPath(),
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
      ],
      userAgent: LOGIN_USER_AGENT,
      locale: LOGIN_LOCALE,
      timezoneId: LOGIN_TIMEZONE,
      viewport: { width: 1280, height: 800 },
    });
    await context.addInitScript(() => {
      // navigator.webdriver === true is the single loudest automation signal.
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });
    const page = context.pages()[0] ?? (await context.newPage());

    // The nativeclient redirect URI is meant for embedded native hosts to
    // intercept; a real browser follows it one hop further to /common/wrongplace,
    // so the ?code= only exists transiently. Capture it from the navigation
    // request itself rather than waiting for the URL to settle.
    let resolveCode: (code: string) => void;
    const codePromise = new Promise<string>((res) => {
      resolveCode = res;
    });
    page.on("request", (req: any) => {
      const u = req.url();
      if (u.includes("/oauth2/nativeclient") && u.includes("code=")) {
        const c = new URL(u).searchParams.get("code");
        if (c) {
          log.info("Captured auth code from nativeclient redirect");
          resolveCode(c);
        }
      }
    });

    try {
      log.info(`Browser login attempt ${attempt}/${attempts} for [${scopes.join(", ")}]`);
      await page.goto(authUrl, { waitUntil: "domcontentloaded" });
      // Drive the form CONCURRENTLY with the code race: on the SSO-silent path AAD
      // redirects through with the code before (or without) any form step, so we must
      // not block on driveAzureLogin finishing. On the cold path its form-filling is
      // what produces the redirect. Either way the code arrives via `codePromise`.
      // A HARD driver failure (tenant demanding MFA registration) aborts the wait
      // immediately instead of burning the full 45 s timeout.
      const driveFailure = new Promise<never>((_, reject) => {
        driveAzureLogin(page, creds).catch((e: any) => {
          log.info(`driveAzureLogin ended early: ${e?.message}`);
          reject(e);
        });
      });

      // Same uncancelled-loser caveat as the interactive path: clear the timer so a
      // fast login doesn't hold the event loop open for the rest of the window.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const authCode = await Promise.race([
        codePromise,
        driveFailure,
        new Promise<string>((_, rej) => {
          timer = setTimeout(() => rej(new Error("Timed out waiting for auth code")), 45000);
        }),
      ]).finally(() => clearTimeout(timer));

      const result = await app.acquireTokenByCode({
        code: authCode,
        scopes,
        redirectUri: REDIRECT_URI,
        codeVerifier: verifier,
      });
      saveCache(app);
      log.info(`Browser login succeeded as ${result.account?.username}`);
      lastLoginFailure = null;
      return result.accessToken;
    } catch (err: any) {
      lastLoginFailure = err?.message ?? String(err);
      await capture(page, `attempt-${attempt}-fail`);
      log.error(`Browser login attempt ${attempt}/${attempts} failed: ${err.message}`);
      // Retrying a registration demand is pointless and burns AAD sign-in attempts.
      const fatal = err?.message === MFA_REGISTRATION_REQUIRED;
      if (!fatal && attempt < attempts) {
        // Wait for a fresh TOTP window so the next code isn't a reused one.
        await new Promise((r) => setTimeout(r, 31_000));
      }
      if (fatal) break;
    } finally {
      await context.close();
    }
  }
  return null;
}

// --- Token acquisition methods ---

export async function getTokenSilent(): Promise<string | null> {
  const app = getApp();
  const accounts = await app.getTokenCache().getAllAccounts();
  if (accounts.length === 0) return null;

  try {
    const result = await app.acquireTokenSilent({
      scopes: SCOPES,
      account: accounts[0],
    });
    saveCache(app);
    return result.accessToken;
  } catch {
    return null;
  }
}

/**
 * Browser logins are expensive, maximally bot-detectable (F25), and — when the tenant
 * has moved the goalposts (CA expiry + an MFA-registration campaign) — guaranteed to
 * fail until a human intervenes. Without this, every client retry spawns another
 * Chromium + AAD sign-in, which is how you earn a smart-lockout. One failure parks the
 * automated path for `M365_AUTH_FAILURE_COOLDOWN_SEC` (default 60s, 0 disables).
 */
let authFailure: { message: string; retryAt: number } | null = null;

function authFailureCooldownMs(): number {
  const raw = Number(process.env.M365_AUTH_FAILURE_COOLDOWN_SEC ?? 60);
  return Number.isFinite(raw) && raw >= 0 ? Math.round(raw * 1000) : 60_000;
}

export async function loginAutomated(
  email: string,
  password: string,
  mfaSecret: string,
): Promise<string> {
  const now = Date.now();
  if (authFailure && now < authFailure.retryAt) {
    const waitSec = Math.ceil((authFailure.retryAt - now) / 1000);
    log.error(`Automated login suppressed for ${waitSec}s — last failure: ${authFailure.message}`);
    throw new Error(authFailure.message);
  }

  const app = getApp();
  log.info("Starting automated login...");
  const token = await runBrowserLogin(
    app,
    SCOPES,
    { email, password, mfaSecret },
    1,
  );
  if (!token) {
    const message = `Automated login failed — ${lastLoginFailure ?? "no usable token"}; see artifacts in ${LOGIN_DEBUG_DIR}`;
    authFailure = { message, retryAt: Date.now() + authFailureCooldownMs() };
    throw new Error(message);
  }
  authFailure = null;
  return token;
}

/**
 * User-driven sign-in for tenants the stored-credentials path cannot serve (§13):
 * software-OATH disabled by policy, push/number-matching-only MFA, FIDO2, Windows
 * Hello, or federation to Okta/Ping/Duo. There is no base32 seed to extract in any
 * of those, so `loginAutomated` has no code to type.
 *
 * Opens a VISIBLE browser, lets a human complete SSO/MFA once, then captures the
 * code and exchanges it with PKCE. Afterwards the persistent profile plus the MSAL
 * refresh token make subsequent starts silent — the window is a one-time cost.
 *
 * Adapted from @EatonWu's fork (github.com/EatonWu/m365-copilot-proxy).
 *
 * Why this redirect and not a loopback port: the client is Microsoft's own app, so
 * nobody in the loop — not us, not your tenant admin — can register a new redirect
 * URI. A generated `http://localhost:<port>` callback is rejected with AADSTS50011
 * (H13.1, live). `nativeclient` is already registered, so it is the only door.
 *
 * Device code is NOT an alternative: initiation succeeds but redemption demands a
 * `client_secret` we can never hold (H13.2, AADSTS7000218, live). Don't re-add it.
 */
async function loginInteractiveForScopes(scopes: string[]): Promise<string> {
  if (!interactiveAllowed()) {
    throw new Error("Interactive login is disabled (M365_NO_INTERACTIVE=1)");
  }
  const { chromium } = await import("playwright");
  const app = getApp();
  const timeoutMs = interactiveTimeoutMs();
  const { authUrl, verifier } = await buildAuthUrlForScopes(app, scopes);

  const context = await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, {
    headless: false, // the entire point: a human has to see and drive this
    executablePath: resolveChromiumPath(),
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
    ],
    userAgent: LOGIN_USER_AGENT,
    locale: LOGIN_LOCALE,
    timezoneId: LOGIN_TIMEZONE,
    viewport: { width: 1280, height: 800 },
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  const page = context.pages()[0] ?? (await context.newPage());

  // Same transient-code capture as the automated path: a real browser follows
  // nativeclient one hop further, so the ?code= only exists on the navigation.
  let resolveCode: (code: string) => void;
  const codePromise = new Promise<string>((res) => {
    resolveCode = res;
  });
  page.on("request", (req: any) => {
    const u = req.url();
    if (u.includes("/oauth2/nativeclient") && u.includes("code=")) {
      const c = new URL(u).searchParams.get("code");
      if (c) {
        log.info("Captured auth code from nativeclient redirect (interactive)");
        resolveCode(c);
      }
    }
  });

  try {
    // console.error, not log: this is a blocking instruction to a human and must
    // appear even with debug logging off, or the proxy looks hung.
    console.error("[m365 auth] Interactive approval required.");
    console.error("[m365 auth] A browser window has opened — complete sign-in there.");
    console.error(`[m365 auth] Waiting up to ${Math.round(timeoutMs / 1000)}s.`);
    await page.goto(authUrl, { waitUntil: "domcontentloaded" });
    // Promise.race doesn't cancel the loser, so the timer must be cleared by hand:
    // a 10-minute pending setTimeout keeps Node's event loop alive long after a
    // successful login, and any script calling getToken() would hang instead of
    // exiting (observed: EXIT=124, one lingering "Timeout" handle).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const authCode = await Promise.race([
      codePromise,
      new Promise<string>((_, rej) => {
        timer = setTimeout(
          () => rej(new Error(`Timed out waiting for interactive auth code after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(timer));

    const result = await app.acquireTokenByCode({
      code: authCode,
      scopes,
      redirectUri: REDIRECT_URI,
      codeVerifier: verifier,
    });
    saveCache(app);
    log.info(`Interactive login succeeded as ${result.account?.username}`);
    return result.accessToken;
  } catch (err: any) {
    await capture(page, "interactive-fail");
    throw err;
  } finally {
    await context.close();
  }
}

// Ensure we hold a usable token. Retained as a MANUAL lever only — nothing auto-invokes
// it anymore (see auth-recovery.ts: degradation is handled by backoff, not re-login).
//
// It used to force a fresh interactive login on the F13 belief that new tokens clear
// throttle. They don't (H-R1 / API doc §2/§7: throttle is `oid`-keyed, and a regenerated
// token carries the same `oid`), and the old code ALSO removed the cached account first —
// discarding the refresh token and guaranteeing a full, fingerprint-heavy login every
// time. We no longer do that: prefer a silent refresh (invisible, no login page), and
// fall back to an automated login ONLY if silent genuinely can't produce a token.
// Single-flight so concurrent callers share one refresh.
let inflightReauth: Promise<boolean> | null = null;

export function forceReauth(): Promise<boolean> {
  return (inflightReauth ??= doForceReauth().finally(() => {
    inflightReauth = null;
  }));
}

async function doForceReauth(): Promise<boolean> {
  try {
    const silent = await getTokenSilent();
    if (silent) {
      log.info("forceReauth: refreshed silently — no interactive login needed");
      return true;
    }
    const secrets = loadSecrets();
    const canPromptHuman = interactiveApprovalEnabled() && interactiveAllowed();
    if (!secrets) {
      if (canPromptHuman) {
        log.info("forceReauth: no secrets file, asking for interactive approval");
        await loginInteractiveForScopes(SCOPES);
        return true;
      }
      log.error("forceReauth: silent refresh failed and no secrets file — cannot re-login");
      return false;
    }
    log.info("forceReauth: silent unavailable, doing automated login");
    try {
      await loginAutomated(secrets.email, secrets.password, secrets.mfaSecret);
      log.info("forceReauth: automated login succeeded");
      return true;
    } catch (err: any) {
      if (!canPromptHuman) throw err;
      // Stored creds exist but didn't get through — a policy change, an MFA method
      // swap, or a Conditional Access prompt. A human can still finish it.
      log.info(`forceReauth: automated login failed (${err.message}), asking for interactive approval`);
      await loginInteractiveForScopes(SCOPES);
      return true;
    }
  } catch (err: any) {
    log.error(`forceReauth failed: ${err.message}`);
    return false;
  }
}

export function loadSecrets(): {
  email: string;
  password: string;
  mfaSecret: string;
} | null {
  if (!existsSync(SECRETS_FILE)) return null;
  try {
    const data = JSON.parse(readFileSync(SECRETS_FILE, "utf-8"));
    if (data.email && data.password && data.mfaSecret) return data;
  } catch {}
  return null;
}

export async function getTokenForScope(scopes: string[]): Promise<string | null> {
  const app = getApp();
  const accounts = await app.getTokenCache().getAllAccounts();
  log.info(`getTokenForScope: ${scopes.join(",")} — ${accounts.length} accounts in cache`);

  if (accounts.length > 0) {
    try {
      const result = await app.acquireTokenSilent({
        scopes,
        account: accounts[0],
      });
      saveCache(app);
      return result.accessToken;
    } catch (err: any) {
      log.info(`getTokenForScope: silent failed (${err.message}), trying browser login`);
    }
  }

  // Silent unavailable — fall back to automated browser login with stored creds,
  // then to a human if that's enabled (§13).
  const secrets = loadSecrets();
  const canPromptHuman = interactiveApprovalEnabled() && interactiveAllowed();
  if (!secrets) return canPromptHuman ? loginInteractiveForScopes(scopes) : null;
  try {
    return await runBrowserLogin(app, scopes, secrets);
  } catch (err: any) {
    if (!canPromptHuman) throw err;
    log.info(`getTokenForScope: browser login failed (${err.message}), asking for interactive approval`);
    return loginInteractiveForScopes(scopes);
  }
}

// Serialize token acquisition: concurrent callers share one in-flight login
// instead of racing several browser logins against the same account.
let inflightToken: Promise<string> | null = null;

export function getToken(): Promise<string> {
  return (inflightToken ??= doGetToken().finally(() => {
    inflightToken = null;
  }));
}

async function doGetToken(): Promise<string> {
  const silent = await getTokenSilent();
  if (silent) {
    log.info("Token refreshed silently");
    return silent;
  }

  const secrets = loadSecrets();
  // Automated (headless) login by default. A headless host (systemd, CI, second
  // PC) must fail LOUDLY rather than hang on an invisible prompt or pop a browser
  // tab — so the human-in-the-loop path stays strictly opt-in via
  // M365_ENABLE_INTERACTIVE_APPROVAL=1, which is the caller asserting a display
  // exists. M365_NO_INTERACTIVE=1 vetoes it regardless (§13).
  const canPromptHuman = interactiveApprovalEnabled() && interactiveAllowed();
  if (!secrets) {
    if (canPromptHuman) return loginInteractiveForScopes(SCOPES);
    throw new Error(
      "No cached token and no secrets.json — cannot authenticate. Provide email/password/mfaSecret for automated login, or set M365_ENABLE_INTERACTIVE_APPROVAL=1 to sign in by hand in a visible browser (needed for tenants without TOTP: push-only MFA, FIDO2, Okta/Ping/Duo).",
    );
  }
  if (!canPromptHuman) {
    return loginAutomated(secrets.email, secrets.password, secrets.mfaSecret);
  }
  try {
    return await loginAutomated(secrets.email, secrets.password, secrets.mfaSecret);
  } catch (err: any) {
    log.info(`Automated login failed (${err.message}), asking for interactive approval`);
    return loginInteractiveForScopes(SCOPES);
  }
}
