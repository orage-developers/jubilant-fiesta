"use strict";

// Attempts: one sign-in or one browser task asked by an agent. An attempt
// runs in the background; the agent's tool call waits for it at most one
// chunk (RUN_CHUNK_S) and otherwise gets `running` with the attempt id, so
// no tool call outlives the runtime's own tool timeout.
//
// What an agent can read back: the status, a short reason, the task output
// and, to choose a login, the labels of the matching saved logins. Never a
// password, a code or a Skyvern credential id.

const { GrantStore } = require("./grants");
const { profileName, SCOPES } = require("./profiles");
const { TERMINAL } = require("./skyvern-client");
const { checkUrl } = require("./urls");
const { cleanReason, log, randomId, sleep, truncate } = require("./util");

const DONE = new Set(["logged_in", "completed", "failed", "needs_credential", "choose_credential", "canceled"]);

const MESSAGES = {
  logged_in: "Signed in. The browser profile keeps the session for the next browser_task.",
  completed: "The browser task finished.",
  running: "Still working. Call browser_status with this attempt_id to wait again.",
  waiting_for_user: "The person was asked in Scout to connect their login for this site. Wait: call browser_status with this attempt_id. The sign-in continues by itself once they connect.",
  queued: "Waiting for the browser (another run uses this profile).",
  needs_credential: "No saved login for this site, and the person did not connect one. Tell them they can add it in Scout (Apps > Saved logins), then call again.",
  choose_credential: "Several saved logins match this site. Call again with `credential` set to one of the labels.",
  canceled: "Canceled.",
  failed: "The browser run failed.",
};

class Semaphore {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.waiting = [];
  }

  async acquire() {
    if (this.active < this.max) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.waiting.push(resolve));
    this.active += 1;
  }

  release() {
    this.active -= 1;
    const next = this.waiting.shift();
    if (next) next();
  }
}

class Attempts {
  constructor({ cfg, skyvern, vault, grants, profiles }) {
    this.cfg = cfg;
    this.skyvern = skyvern;
    this.vault = vault;
    this.grants = grants;
    this.profiles = profiles;
    this.items = new Map();
    this.slots = new Semaphore(cfg.runs.maxConcurrent);
  }

  // ---- public API (used by the MCP tools) --------------------------------

  start(kind, args) {
    const scope = args.scope || "person";
    if (!SCOPES.has(scope)) return this.rejected(kind, "invalid_scope");
    const checked = checkUrl(args.url, { allowInsecure: this.cfg.security.allowInsecureUrls });
    if (!checked.ok) return this.rejected(kind, checked.reason);
    if (kind === "login" && scope === "none") return this.rejected(kind, "login_needs_profile");
    if (kind === "task" && !String(args.goal || "").trim()) return this.rejected(kind, "goal_required");

    const attempt = {
      id: randomId("ba", 12),
      kind,
      status: "queued",
      reason: null,
      output: null,
      choices: null,
      taskId: String(args.taskId),
      agentId: String(args.agentId),
      url: checked.url,
      origin: checked.origin,
      site: String(args.site || "").slice(0, 120),
      credential: args.credential ? String(args.credential).slice(0, 200) : null,
      goal: kind === "task" ? String(args.goal).slice(0, 4000) : null,
      schema: args.extractSchema || null,
      maxSteps: args.maxSteps || null,
      scope,
      sessionId: null,
      runId: null,
      canceled: false,
      createdAt: Date.now(),
      finishedAt: null,
      done: null,
    };
    attempt.done = this.run(attempt).catch((e) => {
      this.finish(attempt, "failed", cleanReason(e.message) || "internal_error");
    });
    this.items.set(attempt.id, attempt);
    return attempt;
  }

  /** The attempt, only for the agent and task that started it. */
  get(id, { taskId, agentId }) {
    const attempt = this.items.get(String(id || ""));
    if (!attempt) return null;
    if (attempt.taskId !== String(taskId) || attempt.agentId !== String(agentId)) return null;
    return attempt;
  }

  /** Waits until the attempt ends or `ms` passes. */
  async wait(attempt, ms) {
    if (DONE.has(attempt.status)) return attempt;
    await Promise.race([attempt.done, sleep(ms)]);
    return attempt;
  }

  async cancel(attempt) {
    if (DONE.has(attempt.status)) return attempt;
    attempt.canceled = true;
    if (attempt.runId) {
      try {
        await this.skyvern.cancelRun(attempt.runId);
      } catch (e) {
        log("warn", "could not cancel the Skyvern run", { attempt: attempt.id, error: e.message });
      }
    }
    return attempt;
  }

  view(attempt) {
    const out = {
      attempt_id: attempt.id,
      kind: attempt.kind,
      status: attempt.status,
      message: MESSAGES[attempt.status] || "",
    };
    if (attempt.reason) out.reason = attempt.reason;
    // The person connected a login from the chat card: a signal for the
    // agent only, never shown in the chat.
    if (attempt.connected) out.credential_event = "CONNECTED";
    if (attempt.choices) out.credentials = attempt.choices;
    if (attempt.output !== null) out.output = attempt.output;
    if (attempt.outputTruncated) out.output_truncated = true;
    return out;
  }

  sweep() {
    const limit = Date.now() - this.cfg.runs.keepS * 1000;
    for (const attempt of this.items.values()) {
      if (attempt.finishedAt && attempt.finishedAt < limit) this.items.delete(attempt.id);
    }
  }

  counts() {
    let running = 0;
    for (const attempt of this.items.values()) if (!DONE.has(attempt.status)) running += 1;
    return { running, kept: this.items.size };
  }

  // ---- internals ---------------------------------------------------------

  rejected(kind, reason) {
    const attempt = {
      id: randomId("ba", 12),
      kind,
      status: "failed",
      reason,
      output: null,
      choices: null,
      finishedAt: Date.now(),
      done: Promise.resolve(),
    };
    return attempt;
  }

  finish(attempt, status, reason = null) {
    if (DONE.has(attempt.status)) return;
    attempt.status = attempt.canceled && status === "failed" ? "canceled" : status;
    attempt.reason = reason;
    attempt.finishedAt = Date.now();
    log("info", "attempt finished", { attempt: attempt.id, kind: attempt.kind, status: attempt.status, reason });
  }

  async run(attempt) {
    // Who is this for, and (for a sign-in) which login.
    const resolved = await this.vault.resolve({
      taskId: attempt.taskId,
      agentId: attempt.agentId,
      origin: attempt.kind === "login" ? attempt.origin : null,
      scope: attempt.scope,
    });
    let owner = null;
    if (resolved.ok) owner = resolved.owner;
    else if (attempt.kind === "login" || attempt.scope !== "none") {
      return this.finish(attempt, "failed", resolved.reason || "vault_unavailable");
    }

    let credential = null;
    if (attempt.kind === "login") {
      let credentials = resolved.credentials || [];
      if (!credentials.some((row) => row.type === "password") && typeof this.vault.requestCredential === "function") {
        credentials = await this.askPerson(attempt, credentials);
        if (DONE.has(attempt.status)) return undefined;
      }
      credential = this.pickCredential(attempt, credentials);
      if (!credential) return undefined;
    }

    let name;
    try {
      name = profileName(this.cfg.profiles.prefix, attempt.scope, owner);
    } catch (e) {
      return this.finish(attempt, "failed", e.message);
    }

    await this.slots.acquire();
    try {
      await this.profiles.withProfile(name, async () => {
        if (attempt.canceled) return this.finish(attempt, "canceled");
        attempt.status = "running";
        const profileId = name
          ? await this.profiles.ensure(name, `Scout ${attempt.scope} profile`)
          : null;
        if (attempt.kind === "login") await this.runLogin(attempt, credential, profileId, owner);
        else await this.runTask(attempt, profileId);
        return undefined;
      });
    } finally {
      this.slots.release();
    }
    return undefined;
  }

  /**
   * No saved login: asks the person in Scout (a card with a Connect button
   * under the agent's message), waits for the answer and resolves again. The
   * card answers CONNECTED once the login is saved; "Not now", a timeout or a
   * missing HQ route end with needs_credential.
   */
  async askPerson(attempt, credentials) {
    const asked = await this.vault.requestCredential({
      taskId: attempt.taskId,
      agentId: attempt.agentId,
      origin: attempt.origin,
      url: attempt.url,
      site: attempt.site || new URL(attempt.origin).hostname,
    });
    if (!asked.ok) return credentials;
    attempt.status = "waiting_for_user";
    attempt.questionId = asked.questionId;
    const answer = await this.vault.waitCredential({
      taskId: attempt.taskId,
      agentId: attempt.agentId,
      questionId: asked.questionId,
      isCanceled: () => attempt.canceled,
    });
    if (attempt.canceled) {
      this.finish(attempt, "canceled");
      return [];
    }
    attempt.status = "queued";
    if (answer !== "connected") {
      this.finish(attempt, "needs_credential", answer === "declined" ? "person_declined" : "no_answer");
      return [];
    }
    attempt.connected = true;
    const again = await this.vault.resolve({
      taskId: attempt.taskId,
      agentId: attempt.agentId,
      origin: attempt.origin,
      scope: attempt.scope,
    });
    if (!again.ok) {
      this.finish(attempt, "failed", again.reason || "vault_unavailable");
      return [];
    }
    return again.credentials || [];
  }

  pickCredential(attempt, credentials) {
    const usable = credentials.filter((row) => row.type === "password");
    if (usable.length === 0) {
      this.finish(attempt, "needs_credential");
      return null;
    }
    if (attempt.credential) {
      const wanted = attempt.credential.toLowerCase();
      const match = usable.find((row) => row.id === attempt.credential || row.label.toLowerCase() === wanted);
      if (match) return match;
    }
    if (usable.length === 1) return usable[0];
    attempt.choices = usable.map((row) => ({ label: row.label, username_hint: row.usernameHint }));
    this.finish(attempt, "choose_credential");
    return null;
  }

  async openSession(attempt, profileId) {
    const session = await this.skyvern.createSession({
      browserProfileId: profileId,
      timeoutMin: this.cfg.skyvern.sessionTimeoutMin,
      liveView: this.cfg.streaming.enabled,
    });
    attempt.sessionId = session.browser_session_id;
    await this.waitSessionReady(session.browser_session_id);
    return session.browser_session_id;
  }

  /** A run that starts before the session's browser is up launches a second
   * Chromium on the same profile, and Skyvern fails it with "profile is
   * already in use" (seen on a real Skyvern). Wait for status "running". */
  async waitSessionReady(sessionId) {
    const deadline = Date.now() + this.cfg.runs.sessionStartS * 1000;
    for (;;) {
      const row = await this.skyvern.getSession(sessionId);
      if (row && row.status === "running" && row.browser_address) return;
      if (row && ["completed", "failed", "timed_out", "closed"].includes(row.status)) {
        throw new Error(`browser session ended before it started (${row.status})`);
      }
      if (Date.now() > deadline) throw new Error("browser session did not start in time");
      await sleep(Math.min(1000, this.cfg.runs.pollMs));
    }
  }

  async closeSession(attempt) {
    if (!attempt.sessionId) return;
    try {
      // Closing writes the session's cookies back into the profile.
      await this.skyvern.closeSession(attempt.sessionId);
    } catch (e) {
      log("warn", "could not close the Skyvern browser session", { attempt: attempt.id, error: e.message });
    }
  }

  async runLogin(attempt, credential, profileId, owner) {
    const grant = this.grants.create({
      credentialId: credential.id,
      taskId: attempt.taskId,
      agentId: attempt.agentId,
      origin: attempt.origin,
      owner,
    });
    let outcome = { status: "failed", reason: "internal_error" };
    try {
      const created = await this.skyvern.createCustomCredential({
        name: GrantStore.credentialName(grant.id),
        username: credential.usernameHint || credential.label || "scout",
      });
      grant.skyvernCredentialId = created.credential_id;
      const sessionId = await this.openSession(attempt, profileId);
      const prompt = attempt.site
        ? `Sign in to ${attempt.site}. Only type the credential on ${attempt.origin}.`
        : `Sign in. Only type the credential on ${attempt.origin}.`;
      const run = await this.skyvern.runLogin({
        url: attempt.url,
        credentialId: created.credential_id,
        browserSessionId: sessionId,
        prompt,
      });
      attempt.runId = run.run_id;
      const final = await this.poll(attempt);
      if (final.status === "completed") outcome = { status: "logged_in", reason: null };
      else outcome = { status: "failed", reason: this.failureReason(final) };
    } catch (e) {
      outcome = { status: "failed", reason: cleanReason(e.message) };
    } finally {
      if (grant.skyvernCredentialId) {
        try {
          await this.skyvern.deleteCredential(grant.skyvernCredentialId);
        } catch (e) {
          log("warn", "could not delete the Skyvern credential reference", { attempt: attempt.id, error: e.message });
        }
      }
      this.grants.revoke(grant.id);
      await this.closeSession(attempt);
      await this.vault.outcome({
        credentialId: credential.id,
        taskId: attempt.taskId,
        agentId: attempt.agentId,
        status: outcome.status,
        reason: outcome.reason,
      });
    }
    this.finish(attempt, outcome.status, outcome.reason);
  }

  async runTask(attempt, profileId) {
    let status = "failed";
    let reason = null;
    try {
      const sessionId = await this.openSession(attempt, profileId);
      const run = await this.skyvern.runTask({
        url: attempt.url,
        prompt: attempt.goal,
        browserSessionId: sessionId,
        dataExtractionSchema: attempt.schema,
        maxSteps: attempt.maxSteps,
      });
      attempt.runId = run.run_id;
      const final = await this.poll(attempt);
      if (final.status === "completed") {
        status = "completed";
        const text = typeof final.output === "string" ? final.output : JSON.stringify(final.output ?? null);
        const cut = truncate(text, this.cfg.runs.maxOutputBytes);
        attempt.output = cut.text;
        attempt.outputTruncated = cut.truncated;
      } else {
        reason = this.failureReason(final);
      }
    } catch (e) {
      reason = cleanReason(e.message);
    } finally {
      await this.closeSession(attempt);
    }
    this.finish(attempt, status, reason);
  }

  async poll(attempt) {
    const deadline = Date.now() + this.cfg.runs.maxS * 1000;
    for (;;) {
      const run = await this.skyvern.getRun(attempt.runId);
      if (TERMINAL.has(run.status)) return run;
      if (Date.now() > deadline) {
        await this.cancel(attempt);
        return { status: "timed_out", failure_reason: "run_timeout" };
      }
      await sleep(this.cfg.runs.pollMs);
    }
  }

  failureReason(run) {
    if (run.status === "canceled") return "canceled";
    if (run.status === "timed_out") return run.failure_reason === "run_timeout" ? "run_timeout" : "timed_out";
    return cleanReason(run.failure_reason) || run.status || "failed";
  }
}

module.exports = { Attempts, DONE, MESSAGES };
