import { JwtClaims } from "./schemas.js";

// Model name → tone mapping.
// The server VALIDATES tones (an unknown tone errors with "Failed to invoke
// 'Chat'"), so every entry here has been confirmed accepted against the live
// API. Claude tones self-identify as "Claude Sonnet 4.5, by Anthropic"
// (docs/hypotheses.md H8.6) — a genuine non-Microsoft model at zero marginal cost.
const MODEL_TONES: Record<string, string> = {
  // Default
  "m365-copilot": "magic",
  "auto": "magic",

  // Generic modes
  "quick": "Gpt_Quick",
  "think-deeper": "Gpt_Reasoning",

  // Claude (real Anthropic models, confirmed via self-id) — chat + reasoning.
  "claude": "Claude_Sonnet",
  "claude-sonnet": "Claude_Sonnet",
  "claude-sonnet-4.5": "Claude_Sonnet",
  "claude-sonnet-5": "Claude_Sonnet_5",
  "claude-5-sonnet": "Claude_Sonnet_5",
  "sonnet-5": "Claude_Sonnet_5",
  "claude-sonnet-5.5": "Claude_Sonnet",
  "claude-5.5-sonnet": "Claude_Sonnet",
  "sonnet-5.5": "Claude_Sonnet",
  "claude-sonnet-think-deeper": "Claude_Sonnet_Reasoning",
  "claude-opus": "Claude_Opus", // accepted tone; identity deflected, likely Opus
  "claude-opus-5.5": "Claude_Opus",
  "claude-5.5-opus": "Claude_Opus",
  "opus-5.5": "Claude_Opus",

  // GPT-5.5 (current generation)
  "gpt-5.5": "Gpt_5_5_Chat",
  "gpt-5.5-quick": "Gpt_5_5_Chat",
  "gpt-5.5-think-deeper": "Gpt_5_5_Reasoning",

  // GPT-5.6 (live-validated 2026-10; M365 exposes both quick chat and reasoning)
  "gpt-5.6": "Gpt_5_6_Reasoning",
  "gpt-5.6-think-deeper": "Gpt_5_6_Reasoning",
  "gpt-5.6-reasoning": "Gpt_5_6_Reasoning",
  "gpt-5.6-quick": "Gpt_5_6_Chat",
  "gpt-5.6-chat": "Gpt_5_6_Chat",
  "5.6": "Gpt_5_6_Reasoning",

  // GPT-6 (the web UI's "GPT-6" entry). The tone under this name rotated:
  // `Gpt_6_Astra` served it from 2026-09 → but is now hard-rejected
  // (`502 Failed to invoke 'Chat'`, 2026-11-28), while `Gpt_6_Reasoning` — long
  // recorded as BotConnection-dead — is live and holds thread context.
  "gpt-6": "Gpt_6_Reasoning",
  // Historical alias for the old Astra tone. Kept because the tone string is
  // still meaningful for probing, but it is DEAD upstream as of 2026-11-28.
  "gpt-6-astra": "Gpt_6_Astra",
  "astra": "Gpt_6_Astra",

  // GPT-6.2 Sol reasoning — the web UI's "GPT-6.2 Sol". Live 2026-11-28 (DeepLeo).
  // Exact spelling only: digits run together and `_Reasoning` is mandatory
  // (`Gpt_6_2_Sol_Reasoning` / `Gpt_62_Sol` / `Gpt_62_Sol_Chat` are all rejected).
  "gpt-6.2-sol": "Gpt_62_Sol_Reasoning",
  "gpt-6.2-sol-reasoning": "Gpt_62_Sol_Reasoning",
  "gpt-62-sol": "Gpt_62_Sol_Reasoning",
  "sol-6.2": "Gpt_62_Sol_Reasoning",

  // GPT-6.1 Sol reasoning — limited/premium tone, same handshake-gated class as
  // Claude_Opus: needs the Premium/OfficeWebPaidCopilot connection (now the default).
  "gpt-6.1-sol": "Gpt_61_Sol_Reasoning",
  "gpt-6.1-sol-reasoning": "Gpt_61_Sol_Reasoning",
  "gpt-61-sol": "Gpt_61_Sol_Reasoning",
  "sol": "Gpt_61_Sol_Reasoning",

  // GPT-5.4
  "gpt-5.4": "Gpt_5_4_Reasoning",
  "gpt-5.4-think-deeper": "Gpt_5_4_Reasoning",
  "gpt-5.4-quick": "Gpt_5_4_Quick",

  // GPT-5.3
  "gpt-5.3": "Gpt_5_3_Quick",
  "gpt-5.3-quick": "Gpt_5_3_Quick",
  "gpt-5.3-think-deeper": "Gpt_5_3_Reasoning",

  // GPT-5.2
  "gpt-5.2": "Gpt_5_2_Quick",
  "gpt-5.2-quick": "Gpt_5_2_Quick",
  "gpt-5.2-think-deeper": "Gpt_5_2_Reasoning",
};

export function getToneForModel(model: string): string {
  // RE/probe escape hatch: `tone:<raw>` routes an arbitrary tone string straight
  // through the proxy (so governance, pacing and accounting still apply) instead
  // of widening MODEL_TONES for every experimental tone. NOT a user-facing model:
  // getAvailableModels() stays keyed off MODEL_TONES, so nothing is advertised.
  // An empty `tone:` falls through to normal model resolution (never an empty tone).
  if (model.startsWith("tone:")) {
    const raw = model.slice("tone:".length);
    if (raw.length > 0) return raw;
  }
  const exact = MODEL_TONES[model];
  if (exact) return exact;
  if (/(^|[_-])5\.6([_-]|$)/i.test(model) || /^gpt-?5\.6/i.test(model)) {
    if (/quick|chat/i.test(model)) return "Gpt_5_6_Chat";
    return "Gpt_5_6_Reasoning";
  }
  // Version-aware Sol routing: 6.2 Sol and 6.1 Sol are different tones, and the
  // old bare `/sol/i` catch-all silently sent 6.2 requests to the 6.1 tone.
  if (/sol/i.test(model)) {
    if (/(^|[^0-9])6[._-]?2([^0-9]|$)/.test(model) || /^gpt-?62/i.test(model)) return "Gpt_62_Sol_Reasoning";
    return "Gpt_61_Sol_Reasoning";
  }
  if (/astra/i.test(model)) return "Gpt_6_Astra";
  if (/^gpt-?6(\.\d)?($|[^0-9])/i.test(model)) return "Gpt_6_Reasoning";
  if (/opus/i.test(model)) return "Claude_Opus";
  if (/(^|[_-])5([_-]|$)/i.test(model) && /sonnet/i.test(model)) return "Claude_Sonnet_5";
  if (/^claude/i.test(model) || /sonnet/i.test(model)) return "Claude_Sonnet";
  return MODEL_TONES["m365-copilot"];
}

export function getAvailableModels(): string[] {
  return Object.keys(MODEL_TONES);
}

export function decodeJwt(token: string) {
  const payload = token.split(".")[1];
  const padded = payload + "=".repeat((4 - (payload.length % 4)) % 4);
  const raw = JSON.parse(Buffer.from(padded, "base64").toString());
  return JwtClaims.parse(raw);
}

/**
 * The streaming result of one M365 Copilot turn. Implemented by
 * `CopilotSession.chat` (session.ts); async-iterate it for delta text and read
 * the getters for the turn's diagnostic metadata after it completes.
 */
/** One generated image, as carried on a GraphicArt frame (§14). URLs point at
 *  designerapp.officeapps.live.com and need the designerappservice token to
 *  fetch — see `fetchImageBytes` / `generateImage`. */
export interface CapturedImage {
  referenceUrls: string[];
  fileToken?: string;
  pollUrl?: string;
  size?: string;
  orientation?: string;
  /** Server status; 2 = ready (observed). */
  status?: number;
}

export interface CopilotStream {
  [Symbol.asyncIterator](): AsyncIterator<string>;
  fullText: string;
  /** Generated images captured this turn (empty unless image gen was requested
   *  and the server returned a GraphicArt frame). */
  images: CapturedImage[];
  /** True if the server returned content (deltas or full text) */
  hasContent: boolean;
  /** Throttle info if provided by M365 */
  throttle: { current: number; max: number } | null;
  /** `DeepLeo` (reasoning) / `3PDeclarativeAgent` (agent) / etc.  */
  contentOrigin?: string | null;
  /** Last seen messageType (e.g. `Disengaged`, `EndOfRequest`). Null when M365 sends an unmistakably content message. */
  messageType?: string | null;
  /** Server-assigned bot message id, useful for telemetry correlation. */
  messageId?: string | null;
  /** Per-message classifier scores from M365 (BotOffense / dea_violation).
   *  Highest values across the response. Drives the "how close to Disengaged are we" metric. */
  scores?: Record<string, number> | null;
  /** Authoritative server-side turn count for this conversation. */
  turnCount?: number | null;
  /** `Completed` etc. */
  turnState?: string | null;
  /** True if the model triggered a native custom action this turn (H-NATIVE-6). */
  sawAction?: boolean;
  readonly result: { value?: string; message?: string; errorCode?: string; serviceVersion?: string } | null;
  readonly isThrottled: boolean;
}
