/**
 * Hearth's server.
 *
 * The browser never calls Ollama itself.
 *
 *   Browser  ->  this file (port 3000)  ->  Ollama (port 11434)  ->  Llama 3.2
 *
 * This file has two jobs:
 *   1. Send the files in /public (the chat page).
 *   2. Accept a conversation, attach the system prompt, and stream the
 *      model's reply back one piece at a time.
 *
 * It uses only Node's built-in modules. There is no framework and no npm
 * install. Everything the server does is in this file.
 *
 * Routes:
 *   GET  /api/health   Is Ollama running, and is the model installed?
 *   POST /api/chat     Stream a reply.
 *                      Body: { messages, temperature, system }
 *   GET  everything else   A file from /public
 */

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT) || 3000;
const OLLAMA_URL = (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/$/, "");
const DEFAULT_MODEL = process.env.OLLAMA_MODEL || "llama3.2";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");

// Keep these in sync with public/app.js (MAX_MESSAGES and the textarea limits).
const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 8000;
const MAX_HISTORY_CHARS = 80000;
const MAX_SYSTEM_CHARS = 2000;
const MAX_BODY_BYTES = 1_000_000;

const DEFAULT_SYSTEM_PROMPT = [
  "You are Hearth, a helpful assistant running locally on the user's computer through Ollama.",
  "Answer in clear, direct language. Prefer short paragraphs, and use markdown (headings, lists, and code blocks) when it makes the answer easier to read.",
  "If you are unsure, say so. Do not invent sources, numbers, or personal details about the user.",
  "The user may ask how this chatbot works. You can explain conversations, system prompts, and streaming in plain language.",
].join("\n");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    // Expected mistakes (empty message, bad JSON) have a status code.
    // Log those as one line. Anything else is a real bug, so keep the stack.
    if (error.status) log(`${error.status}  ${error.message}`);
    else console.error("[hearth]", error);
    if (res.headersSent || res.writableEnded) return;
    const status = error.status || 500;
    const message = error.status ? error.message : "Something went wrong on the server.";
    sendJson(res, status, { error: message });
  });
});

// 127.0.0.1 means "this computer only". Other machines on the network cannot open the page.
server.listen(PORT, "127.0.0.1", async () => {
  log(`Open http://127.0.0.1:${PORT}`);
  log(`Model ${DEFAULT_MODEL} via ${OLLAMA_URL}`);
  const health = await ollamaHealth();
  if (!health.ok) {
    log("Ollama is not running. Start the Ollama app, then refresh the page.");
  } else if (!health.modelReady) {
    log(`The model is missing. In a terminal run: ollama pull ${DEFAULT_MODEL}`);
  } else {
    log("Ollama is running and the model is ready.");
  }
  log("Leave this window open. Ctrl+C stops the chatbot.");
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`[hearth] Port ${PORT} is already in use. Close the other window, or run: $env:PORT=3001; npm start`);
  } else {
    console.error("[hearth]", error);
  }
  process.exit(1);
});

async function handleRequest(req, res) {
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  const { pathname } = url;

  if (pathname === "/api/health") {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "Use GET for /api/health." });
      return;
    }
    sendJson(res, 200, await ollamaHealth());
    return;
  }

  if (pathname === "/api/chat") {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Use POST for /api/chat." });
      return;
    }
    await handleChat(req, res);
    return;
  }

  if (pathname.startsWith("/api/")) {
    sendJson(res, 404, { error: "No such API route." });
    return;
  }

  if (req.method !== "GET") {
    sendJson(res, 405, { error: "That method is not supported." });
    return;
  }

  await serveStatic(res, pathname);
}

async function ollamaHealth() {
  const base = {
    model: DEFAULT_MODEL,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    models: [],
    modelReady: false,
  };

  try {
    const response = await fetch(`${OLLAMA_URL}/api/tags`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return { ok: false, ...base };
    const data = await response.json();
    const models = Array.isArray(data.models)
      ? data.models.map((model) => model.name).filter(Boolean)
      : [];
    const modelReady = models.some(
      (name) => name === DEFAULT_MODEL || name.startsWith(`${DEFAULT_MODEL}:`),
    );
    return { ok: true, ...base, models, modelReady };
  } catch {
    return { ok: false, ...base };
  }
}

async function handleChat(req, res) {
  const body = await readJson(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "Send a JSON object.");
  }

  const { history, omitted } = sanitizeHistory(body.messages);
  const system = sanitizeSystem(body.system);
  const temperature = clampNumber(body.temperature, 0, 1.2, 0.7);

  log(`chat  messages=${history.length}  omitted=${omitted}  temperature=${temperature}`);

  // If the visitor closes the page mid-reply, abort the call to Ollama too.
  const controller = new AbortController();
  let finished = false;
  res.on("close", () => {
    if (!finished) controller.abort();
  });

  let started = false;
  try {
    const ollamaResponse = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: DEFAULT_MODEL,
        stream: true,
        messages: [{ role: "system", content: system }, ...history],
        options: { temperature },
      }),
    });

    if (!ollamaResponse.ok || !ollamaResponse.body) {
      const detail = await ollamaResponse.text();
      console.error(`[hearth] Ollama ${ollamaResponse.status}: ${detail.slice(0, 500)}`);
      finished = true;
      const message = ollamaResponse.status === 404
        ? `The model "${DEFAULT_MODEL}" is not installed. In a terminal, run: ollama pull ${DEFAULT_MODEL}`
        : "Ollama returned an error. The terminal running Hearth has the details.";
      sendJson(res, 502, { error: message });
      return;
    }

    // Chunked transfer: we do not set Content-Length, because we do not know
    // the full answer yet. Each write below is one JSON line (NDJSON).
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Content-Type-Options": "nosniff",
    });
    res.socket?.setNoDelay(true);
    started = true;

    writeEvent(res, { type: "meta", omitted });
    await pumpOllamaStream(ollamaResponse.body, res);
    if (!res.destroyed) log("chat done");
  } catch (error) {
    if (error.name === "AbortError") {
      log("chat stopped");
      return;
    }
    if (!res.headersSent) {
      finished = true;
      sendJson(res, 502, { error: explainOllamaFailure(error) });
      return;
    }
    writeEvent(res, { type: "error", message: "The reply stopped early." });
  } finally {
    finished = true;
    if (started && !res.writableEnded && !res.destroyed) res.end();
  }
}

/**
 * Ollama's stream is newline-delimited JSON. Each line looks like:
 *   {"message":{"role":"assistant","content":"Hi"},"done":false}
 * The "content" field is the next piece of the answer, not the full answer.
 * The last line has "done": true plus timing numbers.
 *
 * We translate that into a smaller set of events for the browser:
 *   {"type":"token","content":"Hi"}
 *   {"type":"done","evalCount":12,"evalDuration":800000000}
 */
async function pumpOllamaStream(stream, res) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      // The last item may be an unfinished line. Keep it until the next chunk.
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (!forwardLine(res, trimmed)) {
          await reader.cancel();
          return;
        }
      }
    }

    const tail = buffer.trim();
    if (tail) forwardLine(res, tail);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released if the stream was cancelled.
    }
  }
}

function forwardLine(res, line) {
  let chunk;
  try {
    chunk = JSON.parse(line);
  } catch {
    return true;
  }

  if (chunk.error) {
    return writeEvent(res, { type: "error", message: String(chunk.error) });
  }

  const content = chunk.message?.content || "";
  if (content && !writeEvent(res, { type: "token", content })) return false;

  if (chunk.done) {
    return writeEvent(res, {
      type: "done",
      model: chunk.model || DEFAULT_MODEL,
      evalCount: chunk.eval_count || 0,
      evalDuration: chunk.eval_duration || 0,
    });
  }

  return true;
}

// JSON.stringify escapes newlines inside strings, so each event stays on one line.
function writeEvent(res, payload) {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}

function sanitizeHistory(input) {
  if (!Array.isArray(input)) throw httpError(400, "Send a list of messages.");

  const clean = [];
  for (const message of input) {
    if (!message || (message.role !== "user" && message.role !== "assistant")) continue;
    if (typeof message.content !== "string") continue;
    const content = message.content.slice(0, MAX_MESSAGE_CHARS);
    if (!content.trim()) continue;
    clean.push({ role: message.role, content });
  }

  // Walk from the newest message backward so we keep the part of the
  // conversation the user just wrote, and drop the oldest part first.
  const kept = [];
  let used = 0;
  for (let index = clean.length - 1; index >= 0 && kept.length < MAX_MESSAGES; index -= 1) {
    const message = clean[index];
    if (kept.length > 0 && used + message.content.length > MAX_HISTORY_CHARS) break;
    used += message.content.length;
    kept.push(message);
  }
  kept.reverse();

  if (kept[0]?.role === "assistant") kept.shift();
  if (!kept.length || kept[kept.length - 1].role !== "user") {
    throw httpError(400, "The conversation needs to end with your message.");
  }

  return { history: kept, omitted: Math.max(0, clean.length - kept.length) };
}

function sanitizeSystem(input) {
  if (typeof input !== "string" || !input.trim()) return DEFAULT_SYSTEM_PROMPT;
  return input.trim().slice(0, MAX_SYSTEM_CHARS);
}

function readJson(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    function fail(error) {
      if (settled) return;
      settled = true;
      reject(error);
    }

    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(httpError(413, "That conversation is too large to send."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(httpError(400, "The request body must be JSON."));
      }
    });

    req.on("error", fail);
  });
}

async function serveStatic(res, pathname) {
  const full = resolvePublic(pathname);
  if (!full) {
    sendText(res, 404, "Not found");
    return;
  }

  try {
    const data = await fs.readFile(full);
    const type = MIME[path.extname(full).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(data);
  } catch {
    sendText(res, 404, "Not found");
  }
}

// Block paths like /../server.js from escaping the public folder.
function resolvePublic(pathname) {
  let requested = pathname;
  try {
    requested = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (requested === "/") requested = "/index.html";

  const root = path.resolve(PUBLIC_DIR);
  const full = path.resolve(root, requested.replace(/^\/+/, ""));
  const relative = path.relative(root, full);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return full;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendText(res, status, message) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(message);
}

function explainOllamaFailure(error) {
  const code = error?.cause?.code || error?.code;
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || error?.name === "TimeoutError") {
    return "Ollama is not running. Start the Ollama app, or run `ollama serve` in a terminal, then try again.";
  }
  return "Could not reach Ollama.";
}

function clampNumber(value, min, max, fallback) {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function log(message) {
  const time = new Date().toLocaleTimeString("en-GB", { hour12: false });
  console.log(`${time}  ${message}`);
}
