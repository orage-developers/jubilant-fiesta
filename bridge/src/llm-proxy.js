"use strict";

// LLM for Skyvern through Scout: the Scout API relay of Scout HQ
// (POST <HQ>/llm/anthropic/v1/messages, relay token sdt_ar_...).
//
//   Skyvern ──(Anthropic Messages, not streamed)──▶ bridge /llm/anthropic/v1/messages
//   bridge  ──(same body, stream: true, relay token)──▶ Scout HQ relay ──▶ Claude 5.5
//   bridge  ◀──(server-sent events)── HQ;  Skyvern ◀──(one JSON message)── bridge
//
// Why a hop: the HQ relay accepts only streamed requests and Skyvern (litellm)
// sends plain ones. And the relay token stays in the bridge: Skyvern only
// knows SKYVERN_VAULT_TOKEN, which opens nothing outside this machine.
//
// Off unless SCOUT_LLM_RELAY_URL and SCOUT_LLM_RELAY_TOKEN are set. Skyvern
// then uses ANTHROPIC_BASE_URL=http://bridge:8790/llm/anthropic.

const { bearerMatches, log, readJson, safeEqual, sendJson } = require("./util");

const PATH = "/llm/anthropic/v1/messages";

/** Folds an Anthropic Messages event stream into the message a non-streamed
 * call returns. Unknown events are ignored. */
class MessageAssembler {
  constructor() {
    this.message = null;
    this.blocks = [];
    this.partialJson = new Map();
    this.error = null;
  }

  push(event) {
    switch (event.type) {
      case "message_start":
        this.message = { ...event.message, content: [] };
        break;
      case "content_block_start":
        this.blocks[event.index] = { ...event.content_block };
        if (event.content_block.type === "tool_use") this.partialJson.set(event.index, "");
        break;
      case "content_block_delta": {
        const block = this.blocks[event.index];
        const delta = event.delta || {};
        if (!block) break;
        if (delta.type === "text_delta") block.text = (block.text || "") + delta.text;
        else if (delta.type === "thinking_delta") block.thinking = (block.thinking || "") + delta.thinking;
        else if (delta.type === "signature_delta") block.signature = (block.signature || "") + delta.signature;
        else if (delta.type === "input_json_delta") this.partialJson.set(event.index, (this.partialJson.get(event.index) || "") + delta.partial_json);
        else if (delta.type === "citations_delta") block.citations = [...(block.citations || []), delta.citation];
        break;
      }
      case "content_block_stop": {
        const block = this.blocks[event.index];
        if (block && block.type === "tool_use" && this.partialJson.has(event.index)) {
          const raw = this.partialJson.get(event.index);
          try {
            block.input = raw ? JSON.parse(raw) : {};
          } catch {
            block.input = {};
          }
        }
        break;
      }
      case "message_delta":
        if (this.message) {
          Object.assign(this.message, event.delta || {});
          if (event.usage) this.message.usage = { ...(this.message.usage || {}), ...event.usage };
        }
        break;
      case "error":
        this.error = event.error || { type: "api_error", message: "upstream error" };
        break;
      default:
        break;
    }
  }

  result() {
    if (this.error) return { error: this.error };
    if (!this.message) return { error: { type: "api_error", message: "The relay sent no message" } };
    return { message: { ...this.message, content: this.blocks.filter(Boolean) } };
  }
}

/** Reads a server-sent events body and calls `onEvent` with each JSON event. */
async function readEvents(body, onEvent) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let cut;
    while ((cut = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const data = frame
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data || data === "[DONE]") continue;
      try {
        onEvent(JSON.parse(data));
      } catch {
        // A frame that is not JSON (comment, ping) is skipped.
      }
    }
  }
}

function anthropicError(res, status, type, message) {
  sendJson(res, status, { type: "error", error: { type, message } });
}

function createLlmProxy({ cfg, fetchImpl = globalThis.fetch }) {
  const relay = cfg.llmRelay;

  return async function handle(req, res, pathname) {
    if (pathname !== PATH) return false;
    if (!relay.url || !relay.token) return false;
    // litellm sends the key as x-api-key; accept Bearer too.
    const key = String(req.headers["x-api-key"] || "");
    if (!(key && safeEqual(key, cfg.vaultToken)) && !bearerMatches(req, cfg.vaultToken)) {
      anthropicError(res, 401, "authentication_error", "invalid x-api-key");
      return true;
    }
    if (req.method !== "POST") {
      anthropicError(res, 405, "invalid_request_error", "method not allowed");
      return true;
    }
    const body = await readJson(req, 32 * 1024 * 1024);
    const wantsStream = body.stream === true;
    let upstream;
    try {
      upstream = await fetchImpl(`${relay.url}/llm/anthropic/v1/messages`, {
        method: "POST",
        headers: {
          "x-api-key": relay.token,
          "anthropic-version": String(req.headers["anthropic-version"] || "2023-06-01"),
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify({ ...body, stream: true }),
        signal: AbortSignal.timeout(relay.timeoutMs),
      });
    } catch (e) {
      log("warn", "Scout API relay unreachable", { error: e.message });
      anthropicError(res, 502, "api_error", "Scout API relay unreachable");
      return true;
    }
    if (!upstream.ok) {
      // HQ's error body is already in Anthropic's shape; pass it on.
      const text = await upstream.text();
      res.writeHead(upstream.status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(text || JSON.stringify({ type: "error", error: { type: "api_error", message: `relay HTTP ${upstream.status}` } }));
      return true;
    }
    if (wantsStream) {
      // The caller asked for a stream: pass it through untouched.
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      for await (const chunk of upstream.body) res.write(chunk);
      res.end();
      return true;
    }
    const assembler = new MessageAssembler();
    try {
      await readEvents(upstream.body, (event) => assembler.push(event));
    } catch (e) {
      anthropicError(res, 502, "api_error", `relay stream broke: ${e.message}`);
      return true;
    }
    const { message, error } = assembler.result();
    if (error) {
      const status = error.type === "overloaded_error" ? 529 : error.type === "rate_limit_error" ? 429 : 502;
      anthropicError(res, status, error.type || "api_error", error.message || "upstream error");
      return true;
    }
    sendJson(res, 200, message);
    return true;
  };
}

module.exports = { createLlmProxy, MessageAssembler, readEvents, PATH };
