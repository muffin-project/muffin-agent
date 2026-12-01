import { discoverOpenAICompatModels, type ModelDiscovery } from './models-discovery.js';

/**
 * The local inference servers Muffin recognises by their documented default
 * port (MC-26). Every one of them serves the OpenAI-compatible
 * `GET /v1/models` and `POST /v1/chat/completions`, takes no credential by
 * default, and accepts a JSON schema as `response_format` — so one adapter
 * (`OpenAICompatProvider`, `auth: 'none'`) serves them all and this table only
 * says **where to look and what to call what we found**.
 *
 * Sources (read 2026-12-01):
 * - Ollama `http://localhost:11434/v1` — https://docs.ollama.com/api/openai-compatibility
 * - LM Studio `http://localhost:1234/v1` — https://lmstudio.ai/docs/developer/openai-compat
 * - llama.cpp `llama-server` `http://localhost:8080/v1` — https://github.com/ggml-org/llama.cpp/blob/HEAD/tools/server/README.md
 * - vLLM `http://localhost:8000/v1` — https://docs.vllm.ai/en/stable/serving/online_serving/openai_compatible_server/
 * Hermes and OpenClaw probe the same ports (and list them as plain
 * "custom" endpoints); LiteLLM reaches all four as `openai/<model>` + `api_base`.
 *
 * The port names the *likely* server, not a proven one: another program can sit
 * on 8080. The label says "porta di default", and what is used is decided by
 * the owner's choice, never by the guess.
 */
export type LocalServerId = 'ollama' | 'lmstudio' | 'llamacpp' | 'vllm' | 'custom';

export type LocalServerEntry = {
  id: LocalServerId;
  label: string;
  /** The loopback `baseUrl` (with `/v1`) a default install listens on. */
  baseUrl: string;
};

export const LOCAL_SERVERS: readonly LocalServerEntry[] = [
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  { id: 'llamacpp', label: 'llama.cpp (llama-server)', baseUrl: 'http://127.0.0.1:8080/v1' },
  { id: 'vllm', label: 'vLLM', baseUrl: 'http://127.0.0.1:8000/v1' },
];

export type DetectedLocalServer = LocalServerEntry & { models: readonly string[] };

/** Short enough that a machine with nothing listening never makes the caller feel hung. */
export const LOCAL_DETECT_TIMEOUT_MS = 1_000;

/**
 * Ids that name a model which only produces vectors. A chat lane cannot use
 * one, and offering it as a "model" is a first-run trap. This only filters what
 * is *offered*; a model typed by hand is never refused here.
 */
export function isEmbeddingModelId(id: string): boolean {
  return /(^|[/:_-])(embed|embedding|embeddings|bge|e5|gte)([/:_.-]|$)|nomic-embed/i.test(id);
}

/**
 * Which of the default local servers answer right now.
 *
 * Loopback only and in parallel: it never scans a network and never sends a
 * credential; any failure reads as "not there". `only` **replaces** the default
 * list (`MUFFIN_LOCAL_RUNTIME_URL`: an owner who moved the port, and a test that
 * must not depend on what happens to be running on the machine).
 */
export async function detectLocalServers(
  opts: {
    only?: readonly string[] | undefined;
    timeoutMs?: number | undefined;
    fetch?: typeof globalThis.fetch | undefined;
  } = {},
): Promise<DetectedLocalServer[]> {
  const byUrl = new Map(LOCAL_SERVERS.map((s) => [s.baseUrl, s]));
  const candidates: LocalServerEntry[] =
    opts.only === undefined
      ? [...LOCAL_SERVERS]
      : opts.only.map(
          (baseUrl) =>
            byUrl.get(baseUrl) ?? { id: 'custom' as const, label: new URL(baseUrl).host, baseUrl },
        );
  const answers = await Promise.all(
    candidates.map(
      async (entry): Promise<[LocalServerEntry, ModelDiscovery]> => [
        entry,
        await discoverOpenAICompatModels({
          baseUrl: entry.baseUrl,
          timeoutMs: opts.timeoutMs ?? LOCAL_DETECT_TIMEOUT_MS,
          ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
        }),
      ],
    ),
  );
  const found: DetectedLocalServer[] = [];
  for (const [entry, answer] of answers) {
    if (answer.status !== 'known') continue;
    found.push({ ...entry, models: answer.models.filter((id) => !isEmbeddingModelId(id)) });
  }
  return found;
}
