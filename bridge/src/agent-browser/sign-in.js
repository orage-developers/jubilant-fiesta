"use strict";

// browser_sign_in: the bridge types a saved login into the page the agent
// has open. The agent never sees the user name or the password: it gets a
// status and the page after the sign-in (password fields always masked).
//
// 1. The page's origin decides which logins fit (HQ checks it again on take,
//    so a look-alike site gets nothing).
// 2. No saved login: Scout shows a Connect card under the agent's message;
//    once the person saves one, the app answers CONNECTED (never shown) and
//    the sign-in continues by itself. Meanwhile the tool answers
//    `waiting_for_user`; calling browser_sign_in again keeps waiting.
// 3. The login is taken from HQ for this one fill, typed, and dropped.
//    Two-step forms (user name first, then password) are handled.
// 4. Verification step (2FA): with an authenticator key saved with the login
//    (Google Authenticator and the like), the bridge types the current code.
//    Without one (a code sent by email or SMS), Scout shows the person a card
//    to type the code; HQ seals it and the bridge takes it once and types it.

const { randomId, sleep } = require("../util");
const { totpCode } = require("./totp");

const PASSWORD = "input[type=password]:visible";
const USERNAME = [
  "input[autocomplete~=username]:visible",
  "input[type=email]:visible",
  "input[name*=user i]:visible",
  "input[name*=login i]:visible",
  "input[name*=email i]:visible",
  "input[id*=user i]:visible",
  "input[id*=login i]:visible",
  "input[id*=email i]:visible",
  "form:has(input[type=password]) input[type=text]:visible",
  "form:has(input[type=password]) input:not([type]):visible",
].join(", ");
const OTP = [
  "input[autocomplete=one-time-code]:visible",
  "input[name*=otp i]:visible",
  "input[id*=otp i]:visible",
  "input[name*=two_factor i]:visible",
  "input[name*=twofactor i]:visible",
  "input[name*='2fa' i]:visible",
  "input[id*='2fa' i]:visible",
  "input[name*=mfa i]:visible",
  "input[id*=mfa i]:visible",
  "input[name*=verification i]:visible",
  "input[id*=verification i]:visible",
  "input[name*=code i][inputmode=numeric]:visible",
  "input[inputmode=numeric][maxlength='6']:visible",
  "input[inputmode=numeric][maxlength='8']:visible",
].join(", ");
const SUBMIT = "button[type=submit]:visible, input[type=submit]:visible, form button:not([type]):visible";

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

async function settle(page) {
  await page.waitForLoadState("domcontentloaded", { timeout: 15000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
}

async function firstVisible(page, selector) {
  const loc = page.locator(selector).first();
  return (await loc.count()) > 0 ? loc : null;
}

/** Fills the login on the current page. Throws `origin_changed` if the page
 * moved to another site before a value was typed. */
async function fillLogin(page, origin, secret) {
  const guard = () => {
    if (originOf(page.url()) !== origin) throw Object.assign(new Error("origin_changed"), { code: "origin_changed" });
  };
  let password = await firstVisible(page, PASSWORD);
  const username = await firstVisible(page, USERNAME);
  if (username && secret.username) {
    guard();
    await username.fill(secret.username);
  }
  if (!password) {
    // Two-step form: send the user name, wait for the password field.
    if (!username) throw Object.assign(new Error("no_login_form"), { code: "no_login_form" });
    const submit = await firstVisible(page, SUBMIT);
    if (submit) await submit.click();
    else await username.press("Enter");
    await settle(page);
    await page.locator(PASSWORD).first().waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
    password = await firstVisible(page, PASSWORD);
    if (!password) throw Object.assign(new Error("no_password_field"), { code: "no_password_field" });
  }
  guard();
  await password.fill(secret.password);
  await password.press("Enter");
  await settle(page);
  // Some forms ignore Enter (a script on the button): click it instead.
  if ((await page.locator(PASSWORD).count()) > 0) {
    const submit = await firstVisible(page, `${SUBMIT}, button:has-text("Log in"):visible, button:has-text("Sign in"):visible, button:has-text("Submit"):visible`);
    if (submit) {
      guard();
      await submit.click().catch(() => {});
      await settle(page);
    }
  }
}

/** Types a verification code into the page's code field and sends it. */
async function fillCode(page, origin, code) {
  if (originOf(page.url()) !== origin) throw Object.assign(new Error("origin_changed"), { code: "origin_changed" });
  const otp = await firstVisible(page, OTP);
  if (!otp) return false;
  await otp.fill(code);
  await otp.press("Enter");
  await settle(page);
  if (await firstVisible(page, OTP)) {
    const submit = await firstVisible(page, SUBMIT);
    if (submit) {
      await submit.click().catch(() => {});
      await settle(page);
    }
  }
  return true;
}

class SignIn {
  constructor({ cfg, vault }) {
    this.cfg = cfg;
    this.vault = vault;
  }

  /**
   * Signs in on the session's current page. Resolves to
   * {status: signed_in|failed|needs_credential|choose_credential, reason?,
   *  credentials?, connected?}. `onWaiting` is called when the person has
   * been asked (the tool then answers waiting_for_user).
   */
  async run(session, { credential }, onWaiting) {
    const page = session.page;
    const origin = originOf(page.url());
    if (!origin || origin === "null") return { status: "failed", reason: "open_the_sign_in_page_first" };
    if (!this.cfg.security.allowInsecureUrls && !origin.startsWith("https://")) return { status: "failed", reason: "https_required" };
    const who = { taskId: session.taskId, agentId: session.agentId };
    const scope = session.scope === "none" ? "person" : session.scope;

    let resolved = await this.vault.resolve({ ...who, origin, scope });
    if (!resolved.ok) return { status: "failed", reason: resolved.reason || "vault_unavailable" };
    let usable = (resolved.credentials || []).filter((row) => row.type === "password");
    let connected = false;

    if (usable.length === 0) {
      if (typeof this.vault.requestCredential !== "function") return { status: "needs_credential" };
      const host = new URL(origin).hostname;
      const asked = await this.vault.requestCredential({ ...who, origin, url: page.url(), site: host });
      if (!asked.ok) return { status: "needs_credential" };
      onWaiting();
      const answer = await this.vault.waitCredential({ ...who, questionId: asked.questionId, isCanceled: () => session.closed });
      if (answer !== "connected") {
        return { status: "needs_credential", reason: answer === "declined" ? "person_declined" : "no_answer" };
      }
      connected = true;
      resolved = await this.vault.resolve({ ...who, origin, scope });
      if (!resolved.ok) return { status: "failed", reason: resolved.reason || "vault_unavailable", connected };
      usable = (resolved.credentials || []).filter((row) => row.type === "password");
      if (usable.length === 0) return { status: "needs_credential", connected };
    }

    let chosen = null;
    if (credential) {
      const wanted = String(credential).toLowerCase();
      chosen = usable.find((row) => row.id === credential || row.label.toLowerCase() === wanted) || null;
    }
    if (!chosen && usable.length === 1) chosen = usable[0];
    if (!chosen) {
      return {
        status: "choose_credential",
        credentials: usable.map((row) => ({ label: row.label, username_hint: row.usernameHint })),
        connected,
      };
    }

    // The page may have moved while the person was connecting.
    if (originOf(page.url()) !== origin) return { status: "failed", reason: "origin_changed", connected };
    let secret = await this.vault.take({ credentialId: chosen.id, ...who, grantId: randomId("sg", 12), origin });
    let status = "failed";
    let reason = null;
    let codeAsked = false;
    try {
      await fillLogin(page, origin, secret);
      if (secret.totp && (await firstVisible(page, OTP))) await fillCode(page, origin, totpCode(secret.totp));
      secret = null;
      // Verification step with no key (or a code the key did not cover): ask the person.
      if (!(await firstVisible(page, PASSWORD)) && (await firstVisible(page, OTP)) && typeof this.vault.requestCode === "function") {
        codeAsked = true;
        const asked = await this.vault.requestCode({ ...who, origin, site: new URL(origin).hostname, hint: null });
        if (asked.ok) {
          onWaiting("code");
          const answer = await this.vault.waitCredential({ ...who, questionId: asked.questionId, isCanceled: () => session.closed });
          if (answer === "connected") {
            let code = await this.vault.takeCode({ ...who, questionId: asked.questionId });
            if (code) await fillCode(page, origin, code);
            code = null;
          } else {
            reason = answer === "declined" ? "person_declined_code" : "no_code";
          }
        }
      }
      if (await firstVisible(page, PASSWORD)) {
        reason = "still_on_sign_in_page"; // the site refused the login
      } else if (await firstVisible(page, OTP)) {
        reason = reason || (codeAsked ? "verification_code_refused" : "verification_code_needed");
      } else {
        status = "signed_in";
        reason = null;
      }
    } catch (e) {
      reason = e.code || "fill_failed";
    } finally {
      secret = null;
    }
    await this.vault.outcome({
      credentialId: chosen.id,
      ...who,
      status: status === "signed_in" ? "logged_in" : "failed",
      reason,
    });
    await sleep(0);
    return { status, reason, connected };
  }
}

module.exports = { SignIn, fillLogin, fillCode, PASSWORD, OTP };
