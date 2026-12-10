# dsh-suggest-replies

Codex-style **suggested replies** for DeepSeek Harness: after a turn settles, up to three chips appear above the composer with concrete next messages, written by the session's own model. One click fills the composer; `Cmd`/`Ctrl`-click sends immediately.

The row is **model-only**, and the request lives in component state (a module-level store that an earlier build relied on could lose a result across client reloads). There is no local heuristic fallback on purpose: a guessed “continue / more detail” chip is rarely worth a click, and showing one would also make a broken model route look like a working suggestion. No result means no row.

## How it works

```
browser                                host
  turn settles, composer idle
  POST /plugin/suggest-replies/suggest ──▶  ctx.llm.prepareCall(session route)
    { sessionId, seq, answer,                → stream the suggestion prompt
      question, lang }                       → parse a strict JSON array
  chips render on success  ◀───────────────  { suggestions: [{label, prompt}] }
  nothing renders on failure                  cache by answer
```

- **Context**: the closing answer of the newest settled turn (head + tail, bounded) and the human message that opened the exchange.
- **Route**: the model recorded on the answer itself (`providerMetadata`), so suggestions come from the model that actually wrote it. Falls back to the configured `provider`/`model` pair, then to `agentDefaultModel.currentSelection()` when the answer carries no route.
- **Budget**: `maxOutputTokens` 900, `timeoutMs` 75 s, `temperature` 0.3, and the route's least supported reasoning effort. One request per answer, in-flight de-duplication, answer-keyed cache (`cacheSize`, default 100).
- **Prompt**: a fixed system instruction asking for 1–3 `{label, prompt}` objects in the conversation's language, plus a JSON context frame. Labels are capped at 40 chars, prompts at 240; duplicates collapse; at most three survive.
- **Failures**: any non-2xx or unparsable result is remembered for that answer — no row, no retry storm, no double billing.

### Privacy

The closing answer and the previous human message are sent to **your own Host process** over a same-origin, cookie-authenticated route outside `/api`. The Host then sends them to the configured model route — the same provider that produced the answer. Set `enabled: false` to turn the feature off entirely.

## Behaviour

- The row appears only when a turn has settled, the composer is idle (`phase === "plain"`), the draft is empty, and the Host returned suggestions.
- Clicking a chip writes the prompt with `inputActions.setDraft(...)` and focuses the composer; `Cmd`/`Ctrl`-click calls `submit()`.
- The `×` button dismisses the row **for that answer only**; the next answer brings suggestions back. Dismissals persist in `localStorage` (`dsh-suggest-replies:dismissed`, up to 50 sessions) and dismissed answers never trigger a model call.
- A hidden tab does not spend a call; returning to the tab requests the pending answer.
- Copy follows the active DSH locale (`zh` / `en`); the suggestion language follows the conversation.

## Config

Settings → Plugins → `dsh-suggest-replies` (or the loader row in the profile patch):

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Show model-written suggestions at all |
| `provider` / `model` | — | Explicit route; empty uses the Host default selection |
| `maxOutputTokens` | `900` | Output cap per request (too small truncates the JSON array) |
| `timeoutMs` | `75000` | End-to-end deadline (the route is often slow) |
| `minAnswerChars` | `24` | Answers shorter than this skip the model call |
| `maxAnswerChars` | `6000` | Answer characters sent to the model |
| `temperature` | `0.3` | Sampling temperature |
| `cacheSize` | `100` | Answer-keyed results kept by the Host |

`semantic: false` (the pre-0.3 spelling) is still accepted as “disabled”.

## Install

```sh
dsh plugin --profile desktop add github:ZenithJoyH/dsh-suggest-replies
# or from a checkout:
dsh plugin add /path/to/dsh-suggest-replies
```

The package ships a `cordis.patch.yml` bundle patch that inserts one loader row; the browser half is discovered through `package.json`'s `dsh.client` declaration.

## Slots and services

| Side | Uses |
| --- | --- |
| Browser | slot `conversation.input.dock` (id `suggest-replies`, order 6); standard props `useChat`, `useInput`, `inputActions`; `fetch` to the plugin route |
| Host | `webServer.register` (exact route), `connection.requestRejection` (fence), optional `llm` + `agentDefaultModel` |

No generated Remote descriptors, no `/api` surface, no build step — `lib/client.js` is the shipped bundle.

## Test

```sh
npm test
```

- `test/host.test.mjs` — config resolution, prompt framing, output parsing (JSON, fenced, string arrays, duplicates, caps), request validation, route selection, the prepared model call (route, token cap, reasoning effort, purpose), the answer cache, and the HTTP surface (200, cache hit, 401/403 fence, 405, 400, `enabled: false`).
- `test/client.smoke.cjs` — dock render and chip clicks (fill vs Cmd-click send), hide conditions, per-answer dismissal, the Host request shape and cache, and that failures/empty results render nothing.

## Troubleshooting

The row is silent by design, so nothing appearing looks the same as a failure. The Host writes one NDJSON line per decision to `$DSH_HOME/suggest-replies.log` (default `~/.dsh/suggest-replies.log`, reset at 256 KB):

| `event` | Meaning |
| --- | --- |
| `client-loaded` | the browser half of this version is running |
| `client` + `event: "dock"` | what the row decided: `seq`, `items`, `hidden`, `failed`, `textChars`, ... |
| `request` | an answer was sent to the Host (`skip: true` means it was too short) |
| `route` | the model route actually used |
| `model-output` | finish reason, character count, first 400 chars |
| `result` | how many chips survived parsing |
| `parse-failed` | the model answered but nothing parsed (look at `finish`) |
| `error` | the model call failed |

`debug: false` turns the log and the `/plugin/suggest-replies/debug` route off.

After updating the plugin, **refresh the page once**: the client hot-reload re-registers the slot, but a dock instance that is already mounted keeps running the code it was created with. A failed answer retries by itself once, and again when the window regains focus, so a slow model call no longer needs a refresh.

## Limits

- The row appears only after the model answers, typically 1–3 s after a turn; there is no placeholder row.
- Each settled answer costs one small model call on the configured route.
- Suggestion quality follows the model's read of the answer; raise `maxAnswerChars` when a long answer's tail is not enough context.

## License

MIT
