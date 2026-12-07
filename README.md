# Hearth

A chatbot that runs on your computer. It talks to **Llama 3.2** through **Ollama**. No API key. No cloud. No npm packages. The program is a page plus one Node server, and you can read both.

## How to talk about it

**Resume title:** Hearth — Local LLM Chatbot

**One line:** Built a full-stack chatbot that streams answers from Llama 3.2 on my own machine, with conversation memory, a system prompt, and safe markdown rendering.

**Bullets you can paste:**

- Built a local chatbot in HTML, CSS, and JavaScript that streams token-by-token replies from Llama 3.2 through Ollama, with no cloud API and no third-party libraries.
- Wrote a small Node.js HTTP server that serves the page, attaches a system prompt, and translates Ollama’s streaming protocol into a simpler event stream.
- Stored multiple conversations in the browser and resent recent messages on every turn so the model could follow the thread.
- Rendered model output as markdown only after escaping HTML, so a reply cannot inject a script into the page.

**Stack:** Node.js, vanilla HTML/CSS/JS, Ollama, Llama 3.2

**Honest boundary:** You built the application around the model. You did not train Llama. Llama 3.2 is an existing model. Ollama runs it. Hearth is the page, the memory, and the server that connects them. Say that plainly. It is a stronger answer than claiming you “built an LLM.”

## Run it

You need two programs already installed: Node.js 18 or newer, and Ollama with Llama 3.2 pulled (`ollama pull llama3.2`).

In PowerShell, from this folder:

```powershell
npm start
```

Leave that window open. In the browser, open:

```text
http://127.0.0.1:3000
```

On Windows you can also double-click `start-hearth.bat`. It starts the same server and opens the browser. Closing that window stops the chatbot.

Stop the server with Ctrl+C.

Opening `index.html` by double-click does not work. The page is a JavaScript module, and it calls `/api/chat` on this server. The server is what reaches Ollama.

The first reply can sit on “Thinking…” for a few seconds. That is Llama loading into memory. Later replies start faster.

## Read it in this order

Give this about an hour the first time. Run the app, then read.

| Time | File | Question to answer when you finish |
| --- | --- | --- |
| 10 min | Click around the running app | What happens if you refresh? What does Temperature change? |
| 10 min | `public/index.html` | Where is each piece of the screen? |
| 15 min | `public/app.js` | What runs when you press Enter? |
| 15 min | `server.js` | What does the server add before it calls Ollama? |
| 10 min | `public/markdown.js` | Why is the text escaped before any `<strong>` tags are added? |
| 5 min | `public/styles.css` | Skim. Come back when you want to change how it looks. |

`styles.css` is the look. You do not need it to explain the architecture.

## Follow one message

This is the whole product. If you can tell this story without looking, you understand the project.

1. You press Enter. The form listener calls `submitText`.
2. `submitText` adds your text to the open chat as a message with `role: "user"`, then calls `askModel`.
3. `askModel` adds an empty assistant message, shown as “Thinking…”, and `fetch`es `POST /api/chat` with the conversation, the temperature, and the custom instructions.
4. `handleChat` in `server.js` checks that list. It keeps the latest 20 messages, drops anything that is not `user` or `assistant`, and puts the system prompt at the front.
5. The server calls Ollama at `http://127.0.0.1:11434/api/chat` with `stream: true`.
6. Ollama sends many lines of JSON. Each line’s `message.content` is the **next piece** of the answer, not the whole answer. The last line has `"done": true` plus timing numbers.
7. `forwardLine` turns those into simpler lines for the browser: `{"type":"token","content":"Hi"}` and, at the end, `{"type":"done", ...}`.
8. `readStream` appends each piece to the assistant message. `schedulePaint` updates that one bubble. The rest of the page is not rebuilt on every piece.
9. When the reply is finished, `renderMarkdown` formats it, `saveState` writes the chat to `localStorage`, and the bubble shows a line like `llama3.2 · 86 tokens · 24 per second`.

The model does not remember you. The next question works only because step 3 sends the earlier messages again.

## Two protocols

Ollama’s line:

```json
{"model":"llama3.2","message":{"role":"assistant","content":"Hi"},"done":false}
```

Our line:

```json
{"type":"token","content":"Hi"}
```

The server translates on purpose. The browser only has to handle these events:

| `type` | Meaning |
| --- | --- |
| `meta` | How many old messages were left out of this request |
| `token` | The next piece of text |
| `done` | The model finished. Includes `evalCount` (tokens generated) and `evalDuration` (nanoseconds spent generating them) |
| `error` | Something failed after the stream had already started |

`evalDuration` is in nanoseconds. Divide by 1,000,000,000 to get seconds. Tokens per second is `evalCount / (evalDuration / 1e9)`. That math is in `formatStats`.

This format is called **NDJSON**: newline-delimited JSON. One JSON object, then a newline, then the next object. `JSON.stringify` escapes any newline that appears *inside* the text, so splitting the stream on `\n` does not break a message in half.

## What each file is for

**`server.js`** — The only thing that talks to Ollama. It also serves the page. It binds to `127.0.0.1`, so other computers on the Wi-Fi cannot open it.

**`public/index.html`** — The screen: sidebar, transcript, message box. A module script at the bottom loads `app.js` after the HTML exists.

**`public/app.js`** — Clicks, the list of chats, streaming, and `localStorage`.

**`public/markdown.js`** — Turns a finished reply into HTML. It handles paragraphs, `#` headings, lists, quotes, fenced code, `` `inline code` ``, `**bold**`, `*italic*`, and `http` links. It is a small formatter, not a full markdown parser.

**`public/styles.css`** — Layout and color.

**`start-hearth.bat`** — Windows shortcut. It changes to this folder, opens the browser, and runs `node server.js`.

## Words you should be able to define

**Ollama.** A program on your computer that runs language models and exposes them at `http://127.0.0.1:11434`. Hearth calls that local address. It does not call a hosted chat API.

**Model.** The network that writes the text. Here that is `llama3.2`. Hearth does not contain the model. Ollama does. Change it by starting the server with `$env:OLLAMA_MODEL="some-other-model"; npm start` after you have pulled that model.

**System prompt.** Hidden instructions about how to behave. They go out as a message with `role: "system"`. You do not see that message in the transcript. The built-in text is `DEFAULT_SYSTEM_PROMPT` in `server.js`. The box under “Instructions to the model” replaces it when you type something. Leave the box blank to use the built-in text.

**Message.** One turn. It has a `role` (`user` or `assistant`) and `content` (the text). A conversation is a list of these.

**Streaming.** The model sends the answer as it writes it. The page adds each piece to the bubble, which is why the reply looks typed. While pieces are arriving, the bubble is plain text. Half-written markdown looks broken (an unclosed ` ``` ` for example), so formatting runs once, when the reply is done.

**Temperature.** A number that changes how the next word is chosen. Lower values stick to likely words. Higher values allow more variety. It does not add knowledge. The slider runs from 0 to 1.2. The default is 0.7. The server checks the number again so a made-up request cannot send a wild value.

**localStorage.** Storage in this browser, on this computer, under the key `hearth.v1`. Refresh keeps your chats. Clearing site data for `127.0.0.1` deletes them. It is not a database, and Ollama never sees the key.

**HTML escaping.** Model text is untrusted. `escapeHtml` turns `<` into `&lt;` before the page inserts it. The markdown formatter then adds only tags it created itself, such as `<strong>` and `<code>`. A reply that contains `<script>` shows up as text.

## Design choices

**There is a server, even though Ollama is already local.** The page needs one place that checks the conversation, attaches the system prompt, and simplifies the stream. That place is `server.js`. The page and the API share the origin `http://127.0.0.1:3000`.

**No Express.** Node’s `http` module is enough. The request path stays in one file you can read top to bottom.

**The latest 20 messages are sent.** Older ones stay on screen (up to 60) so you can scroll back, and a banner appears once a chat passes 20. `sanitizeHistory` also caps each message at 8,000 characters and the whole request at about 80,000 characters. The banner and the “Oldest N not sent” note exist so the screen and the model’s view do not silently disagree.

**The reply bubble is updated in place.** `schedulePaint` writes into `#live-bubble`. Rebuilding the whole transcript on every token would throw away the scroll position and do a lot of work for a few letters.

**Errors stay calm on the page.** If Ollama is down, the bubble says so. The raw Ollama message is printed in the terminal that is running Hearth.

## Watch it in the browser tools

1. Open the page, then press F12 and choose the Network tab.
2. Send a short message.
3. Click the `chat` request. The response body grows as lines of JSON while the bubble types.
4. Look at the terminal. You should see `chat  messages=1` and then `chat done`.

That is the same stream from both ends.

## A three-minute demo

1. Point at the green dot: “Ollama is running on this machine. The model is Llama 3.2.”
2. Send a question and let the reply stream. Mention the tokens-per-second line.
3. Ask a follow-up that only makes sense if the first answer is remembered. Then say you resend the messages; the model has no memory of its own.
4. Open “How a message moves” and walk the five steps.
5. Open “Instructions to the model” and read the built-in system prompt out loud.
6. Refresh. The chat is still there. That is `localStorage`.

## Change the model or the port

```powershell
$env:OLLAMA_MODEL="llama3.2"
$env:PORT="3001"
npm start
```

`OLLAMA_URL` overrides `http://127.0.0.1:11434` if Ollama is listening somewhere else.

Changing `server.js` needs a restart. Changing files in `public/` only needs a browser refresh.

## If something breaks

**The browser cannot connect.** The terminal running `npm start` is closed, or something else is already using port 3000. The terminal prints a port message when that happens.

**“Ollama is not running.”** Open the Ollama app, or run `ollama serve`. Then press “Check again”.

**“The model is not installed.”** Run `ollama pull llama3.2`.

**The page is blank and the address starts with `file://`.** Use `http://127.0.0.1:3000` instead.

**A reply fails halfway.** The bubble keeps whatever text arrived. “Try again” deletes that answer and asks with the same history.

## Exercises

Do these before you put it on a resume. Each one proves a piece of the story.

1. In `public/index.html`, change the visible name Hearth to your name. Refresh the browser. You should not need to restart the server.
2. In `server.js`, change one sentence of `DEFAULT_SYSTEM_PROMPT`. Restart with `npm start`. Open “Instructions to the model” and confirm the new sentence is there. Ask the bot who it is.
3. In `emptyHtml` inside `public/app.js`, add a fourth starter prompt. Refresh and click it.
4. Drag Temperature to 0, ask for three names for a cat, then drag it to 1.2 and press “Try again”. The second list should wander more. You will not always see a dramatic difference on a short answer. That is still a true description of the setting.

## What you could add later

A login and a real database, once you want chats to follow you across browsers. A second model selector, once you have pulled another model. A test that sends one message and checks that a `done` event arrives.

Add those when you can explain them the same way you can explain this version.
