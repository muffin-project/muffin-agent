# Local inference

Muffin talks to any server that speaks the OpenAI-compatible API: **Ollama**,
**LM Studio**, **llama.cpp** (`llama-server`), **vLLM**, or a LiteLLM proxy. None
of it is on by default. A local model is something you add; nothing is downloaded
or started for you.

## Connect a local server

1. **Choose a chat model that supports tool calls.** Start your server with
   that model available, then run `muffin init` in a terminal. Setup offers
   a model from the server it finds on loopback (Ollama 11434, LM Studio 1234,
   llama.cpp 8080, vLLM 8000). Set `MUFFIN_LOCAL_RUNTIME_URL` to look only at
   your server's API base URL.
2. **Finish setup on the same Muffin home.** The model list shows what the
   server advertises. Setup verifies the route with a tool call. If the
   inference check fails after saving the route, fix the model or server and
   run `muffin doctor --online` on the same Muffin home. Look for
   `probe tool call pass` in the inference result.
   If you skipped provider setup or need to change the saved endpoint, use
   `muffin model`.
   For a server without authentication, use the explicit form below and
   replace the example URL and model ID with yours.
3. **Check the first reply.** With the gateway running, try
   `muffin run "Reply with OK."`. A reply confirms the route can answer a
   conversation. If it fails, check that the server is reachable and that
   the selected model can generate a reply.

```sh
muffin model main --endpoint http://127.0.0.1:11434/v1 --no-auth qwen3:8b
```

- A connection that needs no key says so explicitly:
  `{ "kind": "openai-compat", "baseUrl": "http://127.0.0.1:11434/v1", "auth": "none" }`.
  Muffin never infers this from the address, and `muffin doctor` warns when
  `auth: none` points at a host that is neither this machine nor your LAN.
- `muffin fallback add local <model> --light [--url <base-url>]` adds a local
  model as a link of the light lane's chain. `muffin doctor` asks the server
  whether it is up and lists the model.

Use local models for light jobs (re-ranking, summaries, the typed judge). For the
main conversation, tool calls on a local server's `/v1` are less reliable than on
a hosted model, and small models struggle with long tool-heavy turns.

## A local System One judge

The shadow judge (`config.judgment`) can run on a local server instead of the
hosted one:

```json
{ "judgment": {
    "provider": "openai-compat",
    "baseUrl": "http://127.0.0.1:11434/v1",
    "model": "qwen3:4b",
    "auth": "none",
    "extraBody": { "reasoning_effort": "none" } } }
```

It asks closed questions (`noul`, `choice`, `score`) with **schema-constrained
decoding** (`response_format: json_schema`). A `score` is the weighted mean of
the ordered rubric levels, with confidence based on how concentrated the model's
distribution is. Muffin rejects incomplete replies. Two limits:

- The percentages are the model's stated numbers, **not calibrated** like the
  hosted judge's. They are signals, never decisions. For routine event signals,
  explicitly enable [`judgment.eventSignals`](ROUTINES-AND-RECENT-EVENTS.md#typed-signals-judgmenteventsignals-off-by-default).
- Size matters. On the 26 labelled cases in `evals/local-judge` (run on CPU),
  ~0.6B–1.7B models were close to chance (≈0.5–0.6 accuracy); a 4B model reached
  0.83 accuracy / 0.12 Brier. Measure your own model with
  `npx tsx evals/local-judge/run.ts --base-url <url> --model <name>`.

Set `baseUrl` to an HTTP(S) endpoint without credentials in the address. If
the server requires a key, use `apiKeyRef` in place of `auth: "none"`.
Nothing leaves the machine when the server is on loopback. The state sent to the
judge is the same redacted envelope the hosted judge gets.
