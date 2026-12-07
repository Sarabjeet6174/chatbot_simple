/**
 * Hearth's browser app.
 *
 * State lives in memory and is copied to localStorage after each change.
 * The model does not store the chat. We resend recent messages on every reply.
 *
 * state = {
 *   activeId: string,
 *   temperature: number,
 *   systemPrompt: string,
 *   chats: [{
 *     id, title, createdAt, updatedAt,
 *     messages: [{ id, role: "user" | "assistant", content, stats, error }]
 *   }]
 * }
 *
 * askModel() posts that conversation to /api/chat and reads a stream of
 * JSON lines. Each "token" line is the next piece of the answer.
 */

import { escapeHtml, renderMarkdown } from "./markdown.js";

// Keep this equal to MAX_MESSAGES in server.js.
const MAX_MESSAGES = 20;
const KEEP_ON_SCREEN = 60;
const MAX_INPUT = 8000;
const STORAGE_KEY = "hearth.v1";

const STARTERS = [
  "Explain what a system prompt is, with a small example.",
  "In plain language, what is a streaming response?",
  "Quiz me with one question about how a chatbot remembers a conversation. Wait for my answer.",
];

const messagesEl = document.querySelector("#messages");
const chatListEl = document.querySelector("#chat-list");
const titleEl = document.querySelector("#chat-title");
const metaEl = document.querySelector("#chat-meta");
const formEl = document.querySelector("#composer");
const inputEl = document.querySelector("#input");
const sendButton = document.querySelector("#send");
const stopButton = document.querySelector("#stop");
const newChatButton = document.querySelector("#new-chat");
const temperatureInput = document.querySelector("#temperature");
const temperatureValue = document.querySelector("#temperature-value");
const systemPromptInput = document.querySelector("#system-prompt");
const builtinPromptEl = document.querySelector("#builtin-prompt");
const statusDot = document.querySelector("#status-dot");
const statusText = document.querySelector("#status-text");
const recheckButton = document.querySelector("#recheck");
const taglineEl = document.querySelector("#tagline");
const hintEl = document.querySelector("#hint");
const counterEl = document.querySelector("#counter");
const liveStatus = document.querySelector("#live-status");

let state = loadState();
let busy = false;
let currentAbort = null;
let liveMessage = null;
let paintQueued = false;
let stickToBottom = true;
let rendering = false;

applyControls();
renderAll();
checkHealth();
inputEl.focus();

formEl.addEventListener("submit", (event) => {
  event.preventDefault();
  submitText(inputEl.value);
});

inputEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    submitText(inputEl.value);
  }
});

inputEl.addEventListener("input", () => {
  growInput();
  syncSendButton();
  const remaining = MAX_INPUT - inputEl.value.length;
  counterEl.hidden = remaining >= 400;
  counterEl.textContent = remaining < 400 ? `${remaining} characters left` : "";
});

newChatButton.addEventListener("click", createChat);
stopButton.addEventListener("click", () => currentAbort?.abort());
recheckButton.addEventListener("click", checkHealth);

temperatureInput.addEventListener("input", () => {
  state.temperature = clampNumber(temperatureInput.value, 0, 1.2, 0.7);
  temperatureValue.textContent = state.temperature.toFixed(1);
  saveState();
});

systemPromptInput.addEventListener("input", () => {
  state.systemPrompt = systemPromptInput.value.slice(0, 2000);
  saveState();
});

messagesEl.addEventListener("scroll", () => {
  // Ignore the scroll events we cause ourselves while replacing the thread.
  if (rendering) return;
  stickToBottom = isNearBottom();
});

document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const action = button.dataset.action;
  if (busy && action !== "copy" && action !== "copy-code") return;

  if (action === "starter") submitText(button.dataset.prompt || "");
  else if (action === "select") selectChat(button.dataset.id);
  else if (action === "delete") deleteChat(button.dataset.id);
  else if (action === "copy") copyMessage(button);
  else if (action === "retry") retryLast();
  else if (action === "copy-code") copyCode(button);
});

function submitText(text) {
  const content = text.trim();
  if (!content || busy) return;

  const chat = activeChat();
  chat.messages.push({
    id: crypto.randomUUID(),
    role: "user",
    content,
  });
  if (chat.title === "New chat") chat.title = makeTitle(content);
  chat.updatedAt = Date.now();

  inputEl.value = "";
  counterEl.textContent = "";
  growInput();
  syncSendButton();
  stickToBottom = true;
  saveState();
  renderAll();
  askModel();
}

/**
 * Add a blank assistant message, then fill it from the stream.
 * The message object is updated in place. The page paints that same object.
 */
async function askModel() {
  const chat = activeChat();
  const last = chat.messages[chat.messages.length - 1];
  if (!last || last.role !== "user" || busy) return;

  const assistant = {
    id: crypto.randomUUID(),
    role: "assistant",
    content: "",
    stats: "",
    error: false,
    streaming: true,
    omitted: 0,
    stopped: false,
  };

  setBusy(true);
  currentAbort = new AbortController();

  try {
    chat.messages.push(assistant);
    chat.updatedAt = Date.now();
    liveMessage = assistant;
    stickToBottom = true;
    announce("Hearth is writing a reply.");
    saveState();
    renderAll();

    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: currentAbort.signal,
      body: JSON.stringify({
        temperature: state.temperature,
        system: state.systemPrompt,
        messages: chat.messages
          .filter((message) => !message.error && !message.streaming && message.content)
          .map((message) => ({ role: message.role, content: message.content })),
      }),
    });

    const type = response.headers.get("content-type") || "";
    if (!response.ok || type.includes("application/json")) {
      throw new Error(await readErrorMessage(response));
    }

    await readStream(response, assistant);

    if (!assistant.content) {
      assistant.error = true;
      assistant.content = "The model returned an empty reply.";
    }
  } catch (error) {
    if (error.name === "AbortError") {
      assistant.stopped = true;
      if (!assistant.content) {
        const index = chat.messages.indexOf(assistant);
        if (index !== -1) chat.messages.splice(index, 1);
      } else {
        assistant.stats = "Stopped";
      }
    } else if (!assistant.content) {
      assistant.error = true;
      assistant.content = explainClientError(error);
    } else {
      assistant.stats = explainClientError(error);
    }
  } finally {
    assistant.streaming = false;
    if (assistant.omitted > 0 && !assistant.error) {
      const note = `Oldest ${assistant.omitted} not sent`;
      assistant.stats = assistant.stats ? `${assistant.stats} · ${note}` : note;
    }
    liveMessage = null;
    currentAbort = null;
    setBusy(false);
    chat.updatedAt = Date.now();
    saveState();
    if (assistant.stopped) announce("Stopped.");
    else if (assistant.error) announce("The reply failed.");
    else announce("Reply finished.");
    renderAll();
    if (stickToBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
    inputEl.focus();
  }
}

async function readStream(response, assistant) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) handleLine(line, assistant);
  }

  if (buffer.trim()) handleLine(buffer, assistant);
}

function handleLine(line, assistant) {
  const trimmed = line.trim();
  if (!trimmed) return;

  let event;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (event.type === "token") {
    assistant.content += event.content || "";
    schedulePaint();
  } else if (event.type === "done") {
    assistant.stats = formatStats(event);
  } else if (event.type === "meta") {
    assistant.omitted = Number(event.omitted) || 0;
  } else if (event.type === "error") {
    throw new Error(event.message || "The reply stopped early.");
  }
}

function schedulePaint() {
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => {
    paintQueued = false;
    if (!liveMessage) return;
    const bubble = document.querySelector("#live-bubble");
    if (!bubble) return;
    bubble.innerHTML = renderBody(liveMessage);
    if (stickToBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
  });
}

function retryLast() {
  if (busy) return;
  const chat = activeChat();
  const last = chat.messages[chat.messages.length - 1];
  if (!last) return;
  if (last.role === "assistant") chat.messages.pop();
  const nowLast = chat.messages[chat.messages.length - 1];
  if (!nowLast || nowLast.role !== "user") return;
  stickToBottom = true;
  saveState();
  renderAll();
  askModel();
}

function createChat() {
  if (busy) return;
  const chat = blankChat();
  state.chats.push(chat);
  state.activeId = chat.id;
  stickToBottom = true;
  saveState();
  renderAll();
  inputEl.focus();
}

function selectChat(id) {
  if (!id || id === state.activeId) return;
  state.activeId = id;
  stickToBottom = true;
  saveState();
  renderAll();
  messagesEl.scrollTop = messagesEl.scrollHeight;
  inputEl.focus();
}

function deleteChat(id) {
  if (busy) return;
  const chat = state.chats.find((item) => item.id === id);
  if (!chat) return;
  if (!confirm(`Delete "${chat.title}"?`)) return;

  state.chats = state.chats.filter((item) => item.id !== id);
  if (!state.chats.length) {
    const fresh = blankChat();
    state.chats = [fresh];
    state.activeId = fresh.id;
  } else if (state.activeId === id) {
    state.activeId = [...state.chats].sort((a, b) => b.updatedAt - a.updatedAt)[0].id;
  }
  saveState();
  renderAll();
}

async function copyMessage(button) {
  const message = activeChat().messages.find((item) => item.id === button.dataset.id);
  if (!message) return;
  await writeClipboard(button, message.content, "Copy");
}

async function copyCode(button) {
  const code = button.closest(".codeblock")?.querySelector("code")?.textContent ?? "";
  await writeClipboard(button, code, "Copy");
}

async function writeClipboard(button, text, original) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "Copied";
  } catch {
    button.textContent = "Could not copy";
  }
  setTimeout(() => {
    button.textContent = original;
  }, 1200);
}

function renderAll() {
  renderSidebar();
  renderTranscript();
}

function renderSidebar() {
  const ordered = [...state.chats].sort((a, b) => b.updatedAt - a.updatedAt);
  chatListEl.innerHTML = ordered.map((chat) => {
    const active = chat.id === state.activeId ? " active" : "";
    return `
      <div class="chat-row${active}">
        <button type="button" class="chat-select" data-action="select" data-id="${chat.id}">
          <span class="chat-name">${escapeHtml(chat.title)}</span>
          <span class="chat-time">${escapeHtml(formatTime(chat.updatedAt))}</span>
        </button>
        <button type="button" class="chat-delete" data-action="delete" data-id="${chat.id}" aria-label="Delete ${escapeHtml(chat.title)}">×</button>
      </div>`;
  }).join("");
}

function renderTranscript() {
  const chat = activeChat();
  titleEl.textContent = chat.title;
  document.title = chat.title === "New chat" ? "Hearth — Local Chat" : `${chat.title} — Hearth`;
  metaEl.textContent = describeChat(chat);

  rendering = true;
  if (!chat.messages.length) {
    messagesEl.innerHTML = emptyHtml();
    rendering = false;
    return;
  }

  const banner = chat.messages.length > MAX_MESSAGES
    ? `<p class="banner">This chat is long. The model only reads the latest ${MAX_MESSAGES} messages.</p>`
    : "";

  const items = chat.messages.map((message, index) => {
    return renderMessage(message, { isLast: index === chat.messages.length - 1 });
  });

  messagesEl.innerHTML = `<div class="thread">${banner}${items.join("")}</div>`;
  if (stickToBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
  rendering = false;
}

function renderMessage(message, { isLast }) {
  const who = message.role === "user" ? "You" : "Hearth";
  const live = message.streaming ? ' id="live-bubble"' : "";
  const stats = message.stats && !message.streaming
    ? `<p class="stats">${escapeHtml(message.stats)}</p>`
    : "";

  let actions = "";
  if (isLast && !busy && !message.streaming) {
    const retryLabel = message.role === "assistant" ? "Try again" : "Get a reply";
    const copy = message.role === "assistant" && !message.error
      ? `<button type="button" data-action="copy" data-id="${message.id}">Copy</button>`
      : "";
    actions = `<div class="actions">${copy}<button type="button" data-action="retry">${retryLabel}</button></div>`;
  }

  return `
    <article class="msg ${message.role}${message.error ? " error" : ""}">
      <p class="who">${who}</p>
      <div class="bubble"${live}>${renderBody(message)}</div>
      ${stats}
      ${actions}
    </article>`;
}

function renderBody(message) {
  if (message.streaming && !message.content) {
    return `<p class="thinking">Thinking…</p>`;
  }
  if (message.streaming) {
    return `<div class="plain">${escapeHtml(message.content)}<span class="caret" aria-hidden="true"></span></div>`;
  }
  if (message.role === "user" || message.error) {
    return `<div class="plain">${escapeHtml(message.content)}</div>`;
  }
  return renderMarkdown(message.content);
}

function emptyHtml() {
  const buttons = STARTERS.map((prompt) => `
    <button type="button" data-action="starter" data-prompt="${escapeHtml(prompt)}">${escapeHtml(prompt)}</button>
  `).join("");

  return `
    <div class="empty">
      <p class="eyebrow">On this computer</p>
      <p class="welcome">Ask something local.</p>
      <p class="lead">Your message goes to Ollama, which runs the model on this machine. The first reply can take a few seconds while the model loads into memory.</p>
      <div class="starters">${buttons}</div>
    </div>`;
}

async function checkHealth() {
  statusText.textContent = "Checking Ollama…";
  statusDot.className = "dot";
  try {
    const response = await fetch("/api/health");
    const data = await response.json();
    builtinPromptEl.textContent = data.systemPrompt || "";
    const model = data.model || "the local model";
    taglineEl.textContent = `Chat with ${model} on this computer. The conversation stays here.`;
    hintEl.textContent = `Enter to send. Shift+Enter for a new line. Replies come from ${model} on this computer.`;

    if (data.ok && data.modelReady) {
      statusText.textContent = `Ollama is running · ${model}`;
      statusDot.className = "dot on";
      recheckButton.hidden = true;
    } else if (data.ok) {
      statusText.textContent = `Ollama is running, but ${model} is not installed.`;
      statusDot.className = "dot off";
      recheckButton.hidden = false;
    } else {
      statusText.textContent = "Ollama is not running.";
      statusDot.className = "dot off";
      recheckButton.hidden = false;
    }
  } catch {
    statusText.textContent = "The Hearth server is not responding.";
    statusDot.className = "dot off";
    recheckButton.hidden = false;
  }
}

function formatStats(event) {
  const tokens = Number(event.evalCount) || 0;
  const nanos = Number(event.evalDuration) || 0;
  const model = String(event.model || "").split(":")[0];
  const parts = [];
  if (model) parts.push(model);
  if (tokens) parts.push(`${tokens} tokens`);
  if (tokens && nanos) {
    const perSecond = tokens / (nanos / 1e9);
    parts.push(`${perSecond.toFixed(0)} per second`);
  }
  return parts.join(" · ");
}

function describeChat(chat) {
  const count = chat.messages.length;
  if (!count) return "Nothing is sent until you press Send.";
  const noun = count === 1 ? "1 message" : `${count} messages`;
  return `${noun} · saved in this browser`;
}

function makeTitle(text) {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= 42) return oneLine;
  return `${oneLine.slice(0, 42).trimEnd()}…`;
}

function formatTime(timestamp) {
  const minutes = Math.round((Date.now() - timestamp) / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return blankState();
    return sanitizeLoaded(JSON.parse(raw)) || blankState();
  } catch {
    return blankState();
  }
}

function sanitizeLoaded(data) {
  if (!data || !Array.isArray(data.chats)) return null;
  const chats = data.chats
    .filter((chat) => chat && typeof chat.id === "string" && Array.isArray(chat.messages))
    .map((chat) => ({
      id: chat.id,
      title: String(chat.title || "New chat").slice(0, 80),
      createdAt: Number(chat.createdAt) || Date.now(),
      updatedAt: Number(chat.updatedAt) || Date.now(),
      messages: chat.messages
        .filter((message) => message && (message.role === "user" || message.role === "assistant") && typeof message.content === "string" && message.content)
        .slice(-KEEP_ON_SCREEN)
        .map((message) => ({
          id: typeof message.id === "string" ? message.id : crypto.randomUUID(),
          role: message.role,
          content: message.content,
          stats: typeof message.stats === "string" ? message.stats : "",
          error: Boolean(message.error),
        })),
    }));

  if (!chats.length) return null;
  const activeId = chats.some((chat) => chat.id === data.activeId) ? data.activeId : chats[0].id;
  return {
    activeId,
    temperature: clampNumber(data.temperature, 0, 1.2, 0.7),
    systemPrompt: typeof data.systemPrompt === "string" ? data.systemPrompt.slice(0, 2000) : "",
    chats,
  };
}

function saveState() {
  for (const chat of state.chats) {
    if (chat.messages.length > KEEP_ON_SCREEN) {
      chat.messages = chat.messages.slice(-KEEP_ON_SCREEN);
    }
  }

  const extra = state.chats
    .filter((chat) => chat.id !== state.activeId)
    .sort((a, b) => a.updatedAt - b.updatedAt);
  while (state.chats.length > 40 && extra.length) {
    const remove = extra.shift();
    state.chats = state.chats.filter((chat) => chat.id !== remove.id);
  }

  const snapshot = {
    activeId: state.activeId,
    temperature: state.temperature,
    systemPrompt: state.systemPrompt,
    chats: state.chats.map((chat) => ({
      id: chat.id,
      title: chat.title,
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
      messages: chat.messages
        .filter((message) => message.content)
        .map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          stats: message.stats || "",
          error: Boolean(message.error),
        })),
    })),
  };

  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    announce("This browser could not store the chat. It will still work until you refresh.");
  }
}

function blankState() {
  const chat = blankChat();
  return {
    activeId: chat.id,
    temperature: 0.7,
    systemPrompt: "",
    chats: [chat],
  };
}

function blankChat() {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    title: "New chat",
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

function activeChat() {
  return state.chats.find((chat) => chat.id === state.activeId) || state.chats[0];
}

function applyControls() {
  temperatureInput.value = String(state.temperature);
  temperatureValue.textContent = state.temperature.toFixed(1);
  systemPromptInput.value = state.systemPrompt;
  syncSendButton();
  growInput();
}

function setBusy(next) {
  busy = next;
  sendButton.hidden = next;
  stopButton.hidden = !next;
  newChatButton.disabled = next;
  syncSendButton();
}

function syncSendButton() {
  sendButton.disabled = inputEl.value.trim().length === 0;
}

function growInput() {
  inputEl.style.height = "auto";
  inputEl.style.height = `${Math.min(inputEl.scrollHeight, 160)}px`;
}

function isNearBottom() {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
}

function announce(text) {
  liveStatus.textContent = "";
  window.setTimeout(() => {
    liveStatus.textContent = text;
  }, 30);
}

async function readErrorMessage(response) {
  try {
    const data = await response.json();
    return data.error || "The server could not answer.";
  } catch {
    return "The server could not answer.";
  }
}

function explainClientError(error) {
  if (String(error.message || "").includes("Failed to fetch")) {
    return "Could not reach the Hearth server. Make sure the terminal running it is still open.";
  }
  return error.message || "Something went wrong.";
}

function clampNumber(value, min, max, fallback) {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}
