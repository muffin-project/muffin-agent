# Local inference

Muffin talks to any server that speaks the OpenAI-compatible API: **Ollama**,
**LM Studio**, **llama.cpp** (`llama-server`), **vLLM**, or a LiteLLM proxy. None
of it is on by default. A local model is something you add; nothing is downloaded
or started for you.

## Connect a local server

- `muffin init` looks for a server on its default loopback port (Ollama 11434,
  LM Studio 1234, llama.cpp 8080, vLLM 8000) and offers it. Set
  `MUFFIN_LOCAL_RUNTIME_URL` to look only at one URL.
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
