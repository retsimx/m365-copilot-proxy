import { describe, it, expect } from "vitest";
import {
  nextPostAuthAction,
  MFA_REGISTRATION_REQUIRED,
  type PostAuthPageState,
} from "./auth.js";

/** A "quiet" page — nothing recognised (mid-load, or a form step still in flight). */
function page(overrides: Partial<PostAuthPageState> = {}): PostAuthPageState {
  return {
    url: "https://login.microsoftonline.com/common/login",
    skipLinkVisible: false,
    kmsiVisible: false,
    proofUpPrimaryVisible: false,
    proofUpPrimaryLabel: null,
    continueControlVisible: false,
    ...overrides,
  };
}

describe("nextPostAuthAction — post-credential AAD interrupts", () => {
  it("stops as soon as the auth code has fired", () => {
    expect(
      nextPostAuthAction(
        page({ url: "https://login.microsoftonline.com/common/oauth2/nativeclient?code=abc" }),
      ),
    ).toBe("done");
  });

  it("waits on an unrecognised page instead of clicking blind", () => {
    expect(nextPostAuthAction(page())).toBe("wait");
  });

  it("clicks KMSI 'Yes' on the stay-signed-in page", () => {
    expect(nextPostAuthAction(page({ kmsiVisible: true }))).toBe("kmsi");
  });

  // The 2026-11-05 outage: the MFA-registration campaign page carries BOTH the skip
  // link and the primary button. Skip must win, or we either stall (old behaviour) or
  // start a registration wizard we cannot finish.
  it("skips the MFA-registration campaign before touching its primary button", () => {
    expect(
      nextPostAuthAction(
        page({
          url: "https://login.microsoftonline.com/common/SAS/ProcessAuth",
          skipLinkVisible: true,
          proofUpPrimaryVisible: true,
          proofUpPrimaryLabel: "Next",
        }),
      ),
    ).toBe("skip-mfa");
  });

  it("clicking the skip link lands on a plain 'Continue' page", () => {
    expect(
      nextPostAuthAction(
        page({
          url: "https://login.microsoftonline.com/common/resume?skipmfaregistration=1",
          continueControlVisible: true,
        }),
      ),
    ).toBe("continue");
  });

  it("treats a proof-up primary labelled 'Continue' as an acknowledgement, not registration", () => {
    expect(
      nextPostAuthAction(
        page({ proofUpPrimaryVisible: true, proofUpPrimaryLabel: "Continue" }),
      ),
    ).toBe("continue");
  });

  it("surfaces the KMSI page that follows 'Continue' (the loop re-reads state)", () => {
    expect(nextPostAuthAction(page({ kmsiVisible: true }))).toBe("kmsi");
  });

  it("fails loudly when the primary button is 'Next' (registration is human-only)", () => {
    expect(
      nextPostAuthAction(
        page({
          url: "https://login.microsoftonline.com/common/SAS/ProcessAuth",
          proofUpPrimaryVisible: true,
          proofUpPrimaryLabel: "Next",
        }),
      ),
    ).toBe("register-required");
  });

  it("fails loudly when the label is unknown but the page is the campaign interrupt", () => {
    expect(
      nextPostAuthAction(page({ proofUpPrimaryVisible: true, proofUpPrimaryLabel: null })),
    ).toBe("register-required");
  });

  it("ships an actionable error message", () => {
    expect(MFA_REGISTRATION_REQUIRED).toMatch(/register/i);
    expect(MFA_REGISTRATION_REQUIRED).toMatch(/50203|ConvergedProofUpRedirect/);
  });
});
