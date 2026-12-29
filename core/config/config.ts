import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { ensurePrivateDir, tightenPrivateFile } from './private-fs.js';
import { clearChainPauses } from './provider-chain.js';
import {
  CHATGPT_SEARCH_PROVIDER,
  isHttpEndpointWithoutCredentials,
  SEARCH_PROVIDER_IDS,
} from './providers.js';
import { REASONING_DIALECTS, THINKING_VALUES } from './thinking.js';

/**
 * One home, one config file, one database. Backup, export and "delete
 * everything about me" all have to be a single path — that is worth more than
 * XDG's three directories for a system whose data is this personal.
 */

/**
 * 3 separates main/light provider connections; v2 homes retain both original routes.
 * Reads migrate only in memory; an explicit save writes the current version.
 *
 * Version 2 moved the spend caps out of this file.
 *
 * They lived here *and* in the sealed `rot/budgets.json`, and the one that bound
 * was the copy nobody sealed. Keeping a deprecated-but-parsed `budget` would
 * have been the same defect wearing a warning label — a number that reads as the
 * cap and is not — so the field is gone and `loadConfig` migrates a v1 file in
 * memory instead of refusing to open it. See `core/rot/budgets.ts`.
 */
export const CONFIG_SCHEMA_VERSION = 3;

export type ProviderKind = 'anthropic' | 'openai-compat' | 'openai-chatgpt';

/**
 * The schema is the type, not a copy of it.
 *
 * Parsing was a cast — `JSON.parse(...) as Config` — which meant a config missing
 * `budget` produced `caps.monthlyUsd === undefined`, and `0 >= undefined` is
 * `false`, so the spend cap silently did not exist. A hand-edited file is the
 * normal case for this project (the owner is expected to edit it), so a wrong
 * field has to fail at load with a sentence about which field, not months later
 * as an absence of behaviour.
 */
export const InferenceProviderSchema = z
  .object({
    /** Explicit, never inferred from the URL: a wrong guess fails at the first call. */
    kind: z.enum(['anthropic', 'openai-compat', 'openai-chatgpt']),
    baseUrl: z.string().url().optional(),
    /**
     * `secret://name` — resolved through the secret store, never inlined here.
     * Obbligatoria **a meno che** il collegamento dichiari `auth: 'none'`
     * (vedi sotto): l'assenza non è mai un default silenzioso.
     */
    apiKeyRef: z.string().min(1).optional(),
    /**
     * `none` = questo endpoint non vuole una chiave (Ollama, llama.cpp,
     * LM Studio, vLLM senza `--api-key`, un proxy di rete fidato): nessun
     * header `Authorization` parte e nessun segreto viene cercato.
     *
     * È una dichiarazione **esplicita** dell'owner, mai dedotta dall'URL: un
     * `baseUrl` remoto senza `apiKeyRef` e senza `auth: 'none'` resta un
     * errore di config, come prima. Solo `openai-compat`: Anthropic e
     * ChatGPT hanno un'identità che è la chiave o il login.
     */
    auth: z.literal('none').optional(),
    /**
     * Come dire a un endpoint che **non** è OpenRouter di ragionare meno o
     * niente (#789). Dichiarato dall'owner, mai dedotto dall'URL: la deduzione
     * per hostname resta solo per OpenRouter, perché su Ollama/llama.cpp/vLLM
     * il campo giusto dipende dal server e dal modello.
     *
     * Assente = quello che si è sempre fatto (niente sul filo fuori da
     * OpenRouter). `reasoning_effort` manda il campo di primo livello che vLLM e
     * Ollama documentano: `none` per `thinking: off`, altrimenti il livello di
     * `thinking` così com'è — i livelli ammessi cambiano da server a server, e
     * il validatore è il server.
     */
    reasoningDialect: z.enum(REASONING_DIALECTS).optional(),
    /**
     * Le preferenze di instradamento, per un `baseUrl` che è uno **smistatore**
     * e non un modello.
     *
     * Serve perché «un modello» su OpenRouter non è una macchina: il
     * 28/08/2026, `qwen/qwen3.8-27b` aveva **dodici** provider a monte, con
     * prezzi diversi, quantizzazioni diverse (fp8, bf16) e politiche sui dati
     * diverse. Senza dire niente, si finisce su quello che costa meno — e
     * misurato in quella data si finiva su Chutes, che non onora i breakpoint
     * di cache che mandiamo: la cache era **0% su sei turni di fila** mentre
     * l'instradamento era perfettamente stabile.
     *
     * `dataCollection: 'deny'` è la manopola che conta più della cache, e
     * nessuno l'aveva mai decisa: il prompt dell'owner porta `identity.md` —
     * il patto privato, scritto a mano — e i ricordi richiamati. Oggi vanno a
     * chiunque sia il più economico dei dodici, senza vincoli su chi può
     * conservarli. È una scelta dell'owner, non mia: qui c'è la manopola, il
     * default non cambia comportamento, e `muffin doctor` la nomina.
     *
     * Assente = nessuna preferenza mandata, cioè quello che il gateway fa da
     * sé. Ogni campo è quello di OpenRouter, con lo stesso nome tradotto in
     * camelCase da un solo posto (`agent/providers/openai-compat.ts`), perché
     * un nome del fornitore copiato in due punti diverge al primo cambio.
     */
    routing: z
      .object({
        /** `only` di OpenRouter: instrada esclusivamente a questi slug. */
        only: z.array(z.string().min(1)).nonempty().optional(),
        /** `order`: prova questi in ordine. Attenzione — disattiva lo sticky routing. */
        order: z.array(z.string().min(1)).nonempty().optional(),
        /** `ignore`: salta questi slug. */
        ignore: z.array(z.string().min(1)).nonempty().optional(),
        /** `sort`: ordina in modo deterministico invece di bilanciare il carico. */
        sort: z.enum(['price', 'throughput', 'latency']).optional(),
        /** `require_parameters`: solo provider che supportano tutto ciò che la richiesta chiede. */
        requireParameters: z.boolean().optional(),
        /** `data_collection`: `deny` esclude i provider che possono conservare i dati. */
        dataCollection: z.enum(['allow', 'deny']).optional(),
        /** `quantizations`: filtra per quantizzazione — `fp8` e `bf16` non sono lo stesso modello. */
        quantizations: z.array(z.string().min(1)).nonempty().optional(),
      })
      .optional(),
    /**
     * La famiglia per cui i pin di `routing` sono stati validati l'ultima volta.
     *
     * La scrive `resolveModelSwitch` (`core/config/model-resolve.ts`) ogni volta
     * che rivalida con evidenza viva, mai a mano e mai senza evidenza: è il
     * marcatore che permette a `doctor` e a `muffin update` di *dire* — offline
     * e senza indovinare — che i pin derivano da un'altra era
     * (`routingForFamily: "qwen"`, modelli di oggi `"google"`), invece di
     * scoprirlo al primo turno fallito. Assente = mai validato: nessuna
     * accusa, nessun silenzio complice — solo niente da confrontare.
     */
    routingForFamily: z.string().min(1).optional(),
  })
  .superRefine((provider, ctx) => {
    if (provider.auth === 'none') {
      if (provider.apiKeyRef !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: "auth: 'none' and apiKeyRef are mutually exclusive — pick one",
          path: ['auth'],
        });
      }
      if (provider.kind !== 'openai-compat') {
        ctx.addIssue({
          code: 'custom',
          message: "auth: 'none' is only for openai-compat endpoints",
          path: ['auth'],
        });
      }
    } else if (provider.apiKeyRef === undefined) {
      ctx.addIssue({
        code: 'custom',
        message:
          "apiKeyRef is required (secret://name) unless the connection declares auth: 'none'",
        path: ['apiKeyRef'],
      });
    }
    if (provider.kind !== 'openai-chatgpt') return;
    if (
      provider.baseUrl !== 'https://api.openai.com/v1' ||
      provider.apiKeyRef !== 'secret://chatgpt'
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'ChatGPT requires its public endpoint and secret://chatgpt connection',
        path: ['kind'],
      });
    }
    if (
      provider.routing !== undefined ||
      provider.reasoningDialect !== undefined ||
      provider.routingForFamily !== undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'ChatGPT does not accept router or Chat Completions dialect settings',
        path: ['kind'],
      });
    }
  });

/**
 * One extra link of a lane's provider chain (ADR-0110): a connection and the
 * model to ask it for. The model travels with the link because a slug is only
 * meaningful on its own endpoint (`gpt-6.2-sol` does not exist on OpenRouter).
 */
export const FallbackLinkSchema = z.object({
  provider: InferenceProviderSchema,
  model: z.string().min(1),
});

/** At most a handful of links: each failed link costs one round trip. */
export const FALLBACK_CHAIN_MAX = 4;

/**
 * The names of the side jobs that are not the conversation, each choosable on
 * its own (`auxiliary.<task>`). The same idea as Hermes' `auxiliary.*`,
 * OpenClaw's `utilityModel` and Codex's `review_model`/`compact_prompt`: a fast
 * model for a side job is a per-task choice, not one global knob.
 */
export const AUXILIARY_TASKS = ['rerank', 'compaction', 'extraction', 'judge'] as const;
export type AuxiliaryTask = (typeof AUXILIARY_TASKS)[number];

/**
 * One side job's model, by a word or by a route.
 *
 * - `auto` (what an absent key means, except for `compaction`, which is
 *   `main`): a fast model taken from the user's own configured providers, free
 *   routes last — `core/config/auxiliary.ts`.
 * - `main` / `light`: exactly that lane's chain.
 * - `off`: do not run the job (recall falls back to full-text order, say).
 * - an object: this model, on `provider` (absent = the light lane's connection),
 *   then its own `fallbacks`. Strict, like OpenClaw's agent-level override: an
 *   explicit choice does not silently inherit the rest of the chain.
 */
export const AuxiliaryTaskSchema = z.union(
  [
    z.enum(['auto', 'main', 'light', 'off']),
    z
      .object({
        model: z.string().min(1),
        provider: InferenceProviderSchema.optional(),
        fallbacks: z.array(FallbackLinkSchema).max(FALLBACK_CHAIN_MAX).optional(),
        /** Recall's time budget when this task is the rerank; ms. Absent = recall's default. */
        budgetMs: z.number().int().min(250).max(60_000).optional(),
      })
      .strict(),
  ],
  {
    // A word that is not one of ours gets the list; an object keeps its own,
    // more precise, field error.
    error: (issue) =>
      typeof issue.input === 'object' && issue.input !== null
        ? undefined
        : 'dev\'essere "auto", "main", "light", "off" oppure { "model": "…", "provider"?: …, "fallbacks"?: […], "budgetMs"?: … }',
  },
);
export type AuxiliaryTaskConfig = z.infer<typeof AuxiliaryTaskSchema>;

export const ConfigSchema = z.object({
  schemaVersion: z.number().int().positive(),
  /** Main inference connection; light is independent after legacy normalization. */
  provider: InferenceProviderSchema,
  lightProvider: InferenceProviderSchema.optional(),
  /**
   * Ordered fallback links per lane, tried after the lane's own connection
   * when it is out of quota, signed out, rate limited or down (ADR-0110).
   * Absent or empty = the lane has one link, exactly as before. Written by
   * `muffin fallback`, never by a conversational command: a link names an
   * endpoint and a secret reference, the same trust as `provider`.
   */
  fallbacks: z
    .object({
      main: z.array(FallbackLinkSchema).max(FALLBACK_CHAIN_MAX).optional(),
      light: z.array(FallbackLinkSchema).max(FALLBACK_CHAIN_MAX).optional(),
    })
    .optional(),
  models: z.object({
    main: z.string().min(1),
    light: z.string().min(1),
    deep: z.string().min(1).optional(),
  }),
  /**
   * Per-task model for the side jobs (rerank, compaction, extraction, judge).
   * Absent = `auto` for every task but `compaction`, which is `main` (ADR-0116,
   * decision 13): nothing to configure, and the default comes from the
   * connections and models the user already set up.
   */
  auxiliary: z
    .object({
      rerank: AuxiliaryTaskSchema.optional(),
      /** Pause after a rerank budget timeout, capped at one day like provider backoff. */
      rerankCooldownMs: z
        .number()
        .int()
        .min(1)
        .max(24 * 60 * 60_000)
        .optional(),
      compaction: AuxiliaryTaskSchema.optional(),
      extraction: AuxiliaryTaskSchema.optional(),
      judge: AuxiliaryTaskSchema.optional(),
      /**
       * Overrides of the small/fast model `auto` tries first on the user's
       * main provider, by catalog provider id (`openrouter`, `chatgpt`,
       * `anthropic`, `xai`). A model slug replaces the shipped alias; `null`
       * says "this provider has none for me" and skips it.
       */
      fastModels: z.record(z.string().min(1), z.string().min(1).nullable()).optional(),
    })
    .strict()
    .optional(),
  /**
   * La cartella in cui lavorano i turni quando nessuna superficie ne sceglie
   * una standoci dentro.
   *
   * Senza questo campo il gateway, che launchd avvia in `~/.muffin`, e
   * `muffin run`, che inoltra al gateway, finiscono sempre in
   * `~/muffin-workspace`: una cartella vera, ma non il progetto su cui
   * l'owner sta lavorando. Il REPL non ne ha bisogno — chi lo apre da un
   * progetto ha già scelto la cartella con `cd` — mentre le superfici
   * supervised non hanno un `cd` da cui leggere la scelta. Questo campo è
   * quella scelta, dichiarata una volta e valida per tutte.
   *
   * Assente = comportamento di sempre (`~/muffin-workspace`, o
   * `MUFFIN_WORKSPACE`). Non può nominare la home né una sua sottocartella:
   * `resolveWorkspace` rifiuta quel caso da sempre, e `muffin workspace set`
   * lo rifiuta prima di scrivere, con una frase invece di un silenzio.
   */
  workspace: z
    .string()
    .min(1)
    .refine((path) => isAbsolute(path), {
      message:
        'workspace deve essere un percorso assoluto: `muffin workspace set <cartella>` lo scrive così',
    })
    .optional(),
  /**
   * Il ragionamento sul turno di conversazione, quando l'owner non vuole quello
   * che il profilo del suo modello dichiara.
   *
   * Assente significa «quello che dice il profilo», mai un valore implicito:
   * `agent/profiles/*.json` resta il posto dove sta la conoscenza *sul modello*
   * (Fable 5 va in 400 se glielo spegni, un qwen3 ragiona di default), e questo
   * campo è la conoscenza *sull'installazione* — una manopola dell'owner, che
   * ADR-0036 mette esplicitamente fra le cose che Muffin stesso può scrivere.
   * Le due cose sono separate perché un `muffin update` che porta un profilo
   * nuovo non deve cancellare una scelta dell'owner, e una scelta dell'owner
   * non deve viaggiare dentro un file di profilo che vale per tutti.
   *
   * Vale **solo per la corsia principale**. Le corsie della memoria
   * (estrazione, giudice, reranker) chiedono `off` da sé e non leggono né
   * questo campo né il profilo: lì il ragionamento non è un extra, è un costo
   * puro che ha già mangiato il tetto dei token una volta
   * (`core/memory/corsie-senza-reasoning.test.ts`).
   */
  thinking: z.enum(THINKING_VALUES).optional(),
  /**
   * Absent means no web search, and the tool is simply not registered — the
   * same posture as the shell without a working sandbox. A capability that
   * costs the owner money per call does not get switched on by a default.
   */
  search: z
    .discriminatedUnion('provider', [
      z.object({
        provider: z.enum(SEARCH_PROVIDER_IDS),
        /** `secret://name`, like the model key. Never the key itself. */
        apiKeyRef: z.string().min(1),
        maxResults: z.number().int().min(1).max(20).optional(),
      }),
      z.strictObject({
        provider: z.literal(CHATGPT_SEARCH_PROVIDER.id),
        maxResults: z.number().int().min(1).max(20).optional(),
      }),
    ])
    .optional(),
  /**
   * Quale embedder indicizza la memoria. Assente = Ollama locale coi suoi
   * default, che è il comportamento di sempre: nessuna migrazione, nessun
   * cambio per chi non tocca niente.
   *
   * Esiste perché `core/memory/embed.ts` dichiara da sempre, nel suo primo
   * commento, che l'interfaccia c'è «perché sia una scelta di configurazione e
   * non architetturale» — e la scelta non si poteva fare: `buildRuntime`
   * costruiva `new OllamaEmbedder()` e basta, e `OpenAICompatEmbedder` era
   * codice che nessuno istanziava. Su una VPS senza Ollama installato questo
   * significa che niente viene indicizzato e il recall resta solo testuale,
   * senza che nulla di rotto lo dica.
   *
   * Il locale resta il default per la ragione scritta lì: un agente che legge
   * tutto quello che scrivi è l'ultimo posto da cui mandare ogni frase a terzi
   * per indicizzarla. Ma restare local-first non è la stessa cosa che essere
   * local-only.
   */
  embedder: z
    .object({
      kind: z.enum(['ollama', 'openai-compat']),
      /** Pause vector recall and indexing while keeping the selected route. */
      enabled: z.boolean().optional(),
      model: z.string().min(1).optional(),
      /**
       * Obbligatoria per `openai-compat`: la dimensione è cotta nel DDL della
       * tabella vettoriale, quindi indovinarla sbagliata significa un indice
       * che si rifà da solo al primo boot dopo aver scoperto l'errore.
       */
      dimensions: z.number().int().positive().optional(),
      baseUrl: z.string().url().optional(),
      /** `secret://name`, come la chiave del modello. Mai la chiave. */
      apiKeyRef: z.string().min(1).optional(),
      /**
       * Dove si va quando il primario non risponde.
       *
       * Il caso che l'ha prodotto: ollama giù sulla macchina dell'owner,
       * `EmbedderUnavailable` a ogni giro, niente indicizzato per giorni e il
       * recall solo testuale. Se il locale è giù e una chiave API c'è, non c'è
       * ragione perché la memoria smetta di indicizzarsi.
       *
       * Non annidato ricorsivamente di proposito: una catena di fallback è una
       * cosa che nessuno sa più leggere quando si rompe, e qui il secondo passo
       * è già la rete. Le regole — stessa dimensione obbligatoria, scambio
       * appiccicoso, `id` di chi ha davvero embeddato — stanno in
       * `FallbackEmbedder`, e sono lì che vanno lette.
       */
      fallback: z
        .object({
          kind: z.enum(['ollama', 'openai-compat']),
          model: z.string().min(1).optional(),
          dimensions: z.number().int().positive().optional(),
          baseUrl: z.string().url().optional(),
          apiKeyRef: z.string().min(1).optional(),
        })
        .optional(),
    })
    .optional(),
  /**
   * System One — il sensore semantico degli `ask` (issue #740, fase shadow;
   * ADR-0096). **Spento per default e per assenza**: una config che non
   * nomina questo campo non spinge un byte verso nessuno, e il comportamento
   * del ramo `ask` resta quello di sempre.
   *
   * Quando c'è, l'runtime giudica **in shadow** ogni ask della famiglia
   * shell: il verdetto tipizzato (con probabilità) finisce in
   * `ask_judgments`, accanto alla decisione che l'owner prenderà comunque —
   * mai al posto suo. Il giudizio non può consumare un ask, né toccare il
   * kernel: la sovranità deterministica resta intera (ADR-0095/#607).
   *
   * Che cosa parte dalla macchina: l'envelope compatto dell'azione
   * (richiesta dell'owner, capability e riga di effetto, comando/risorsa,
   * descrizione del modello, taint e principal) — **redatto** con la stessa
   * `redactText` del tracing, mai segreti, mai la conversazione intera. Chi
   * lo accende lo fa sapendo questo; chi non lo accende non paga niente.
   *
   * `provider` è un literal perché l'interfaccia è di Muffin e TypeSafe è un
   * adattatore, non il piano: altri provider arrivano come letterali nuovi,
   * non come stringhe libere.
   *
   * `eventSignals` apre, solo quando è esplicito, un flusso separato verso
   * il provider configurato: la frase redatta di un evento recente e i
   * conteggi della sua linea di base (ADR-0116 §6, D1).
   */
  judgment: z
    .discriminatedUnion('provider', [
      z.object({
        provider: z.literal('typesafe'),
        /** `secret://name` — risolto dal registro dei segreti, mai inline. */
        apiKeyRef: z.string().min(1),
        baseUrl: z.string().url().optional(),
        /** Il modello richiesto; assente = il default dell'adapter. */
        model: z.string().min(1).optional(),
        /** Timeout per tentativo; assente = quello dell'adapter. */
        timeoutMs: z.number().int().positive().optional(),
        /** Retries dopo il primo tentativo; assente = quello dell'adapter. */
        maxRetries: z.number().int().min(0).max(5).optional(),
        eventSignals: z.boolean().optional(),
      }),
      /**
       * Un System One **locale** (MC-26): qualunque server compatibile OpenAI
       * (Ollama, LM Studio, llama.cpp, vLLM, un proxy LiteLLM) che risponde a
       * domande chiuse con decodifica vincolata da JSON schema. Stessa
       * disciplina del giudice ospitato: spento per assenza, solo shadow, le
       * probabilità sono segnali e non verità. Qui `baseUrl` e `model` sono
       * obbligatori — non esiste un default sensato per «il tuo server» — e
       * l'envelope non lascia la macchina se il server è su loopback.
       *
       * `auth: 'none'` (default di un server locale) oppure `apiKeyRef`. Non
       * si deduce dall'URL: la dichiarazione è dell'owner.
       */
      z
        .object({
          provider: z.literal('openai-compat'),
          baseUrl: z
            .string()
            .refine(
              isHttpEndpointWithoutCredentials,
              'expected an HTTP(S) endpoint without credentials',
            ),
          model: z.string().min(1),
          auth: z.literal('none').optional(),
          apiKeyRef: z.string().min(1).optional(),
          timeoutMs: z.number().int().positive().optional(),
          eventSignals: z.boolean().optional(),
          /** Un interruttore specifico del server (es. `{"reasoning_effort":"none"}`), unito al corpo. */
          extraBody: z.record(z.string(), z.unknown()).optional(),
        })
        .refine((j) => (j.auth === 'none') !== (j.apiKeyRef !== undefined), {
          message: "declare exactly one of auth: 'none' or apiKeyRef",
          path: ['auth'],
        }),
    ])
    .optional(),
  // No `budget` here, deliberately. The caps are a rail, so they live inside the
  // seal (`rot/budgets.json`, read by `core/rot/budgets.ts`) and this file — which
  // the agent is meant to be able to change while talking (ADR-0036) — must not
  // carry a second copy of them.
  /**
   * Quanto è grande il blocco degli **eventi recenti importanti** che le
   * routine dell'owner ricevono (ADR-0116 §6): quanti fatti «carichi»
   * (importanza 2) e quanti «notevoli» (importanza 1). È la dimensione del
   * prompt, non un giudizio su cosa conti. Assenti valgono 5 e 5; 0 spegne
   * quella fascia.
   */
  recentEvents: z
    .object({
      charged: z.number().int().min(0).max(50).optional(),
      notable: z.number().int().min(0).max(50).optional(),
    })
    .optional(),
  rot: z.object({ mode: z.enum(['hardened', 'single-user']) }),
  traces: z.object({ retentionDays: z.number().int().positive() }),
  /** Legacy setting kept for existing and rolled-back homes. D1 fixes the runtime text at V2. */
  prompt: z.object({ version: z.enum(['v1', 'v2']) }).optional(),
  /**
   * Le note vocali, quando vanno trascritte in casa.
   *
   * Tutto opzionale e senza default nello schema, come `provider.routing`: una
   * config che non nomina l'audio deve restare byte per byte quella di prima,
   * e un campo assente qui vuol dire «cerca nel PATH», non «disattivato».
   *
   * Esiste solo per il ramo locale. Il ramo diretto — audio spedito al modello
   * — non ha niente da configurare, perche' la domanda «questo modello accetta
   * audio?» si misura sul provider (`agent/providers/modalita.ts`) invece di
   * essere una manopola che qualcuno deve ricordarsi di girare.
   */
  audio: z
    .object({
      /** Il binario whisper.cpp. Assente: `whisper-cli` dal PATH. */
      whisperBin: z.string().min(1).optional(),
      /** Il modello ggml. Assente: `<home>/models/ggml-base.bin`, se c'e'. */
      whisperModel: z.string().min(1).optional(),
      /** Il convertitore. Assente: `ffmpeg` dal PATH. */
      ffmpegBin: z.string().min(1).optional(),
      /**
       * Routing declared by the owner. Absent = `auto` (measured on the
       * provider catalogue). `local` transcribes at home without asking the
       * catalogue — the way out for local endpoints that declare no
       * modalities. `direct` never transcribes locally.
       */
      mode: z.enum(['auto', 'local', 'direct']).optional(),
      /**
       * Recorded consent to download the default whisper model (142 MiB)
       * when local transcription first needs it. Written by
       * `muffin surface enable telegram --download-voice-model`; absent or
       * false means Muffin never downloads it and says so instead.
       */
      provisionModel: z.boolean().optional(),
      /**
       * Voice out (#1319): local Piper synthesis, owner-private only.
       * Absent means the feature is **off** and declared as such in
       * `muffin doctor` — unlike the inbound fields, absence here is not
       * "look in the PATH", because speaking is a declared choice: the
       * voice is a fixed synthetic identity the owner picks once, and
       * the spoken text never leaves the house (no cloud TTS, no
       * cloning). Present but incomplete (no model) is configured-but-
       * broken: doctor and the fallback line say which piece is missing.
       */
      tts: z
        .object({
          /** Il binario Piper. Assente: `piper` dal PATH. */
          piperBin: z.string().min(1).optional(),
          /** Il modello voce `.onnx`, con `.onnx.json` accanto. Nessun default, mai scaricato da Muffin. */
          piperModel: z.string().min(1).optional(),
          /** Speaker index for multi-speaker Piper voices. Assente: Piper's default. */
          speaker: z.number().int().min(0).optional(),
        })
        .optional(),
    })
    .optional(),
  surfaces: z.object({
    /** Where Muffin speaks when nobody asked. Deliberately not the CLI by default. */
    default: z.string().min(1),
    enabled: z.array(z.string().min(1)).min(1),
    /**
     * Per-surface settings. The owner chat id lives here and not in an env var:
     * it is configuration, it survives a reboot, and `muffin surface enable`
     * writes it once instead of every shell needing to export it.
     */
    telegram: z
      .object({
        /**
         * Who the owner *is*. Absent means unpaired, and unpaired means nobody
         * is the owner — which is the fail-closed direction and the whole point
         * of replacing "whoever messaged first".
         */
        ownerUserId: z.number().int().optional(),
        /** Where to deliver. A room, which is a different question from who. */
        ownerChatId: z.number().int().optional(),
        /**
         * Which messages ring the phone (ADR-0118, U5). `important` (default):
         * the final answer, approval cards, command replies and work
         * messages; a queue confirmation or a conversational preamble arrive
         * silently. `all`: every message rings, as before.
         */
        notifications: z.enum(['important', 'all']).optional(),
        /** The outstanding pairing code, hashed. Cleared the moment it matches. */
        pairing: z
          .object({
            hash: z.string().min(1),
            expiresAt: z.string().min(1),
            attempts: z.number().int().nonnegative(),
          })
          .optional(),
        /**
         * Where the Bot API lives, when it is not Telegram's own servers.
         *
         * A documented deployment mode, not a test hook: Telegram publishes
         * the Bot API server as software you can run yourself — *"You can run
         * it locally and send the requests to your own server instead of
         * `https://api.telegram.org`"* (core.telegram.org/bots/api) — and it
         * is what removes the download size limit and allows plain-HTTP
         * webhooks. The request shape is identical either way,
         * `<base>/bot<token>/METHOD`, which is why one field is enough.
         *
         * It also happens to be the seam the acceptance suite was missing.
         * `evals/acceptance/provider.ts` can point the real binary at a fake
         * model because `init --base-url` exists; Telegram had no equivalent,
         * so pairing and delivery were provable only in-process — the exact
         * "green tests no real path reaches" gap `harness.ts` was built
         * against. Left absent, the default is Telegram's own host.
         */
        apiBase: z.string().url().optional(),
      })
      .optional(),
    /**
     * Same shape as `telegram`, one field different: `ownerUserId` is a
     * **string**, never `z.number()`. A Discord snowflake is a 64-bit id — real
     * ones already exceed `Number.MAX_SAFE_INTEGER` (2^53), so parsing one
     * through `z.number()` would silently round it, and a config file is
     * exactly the hand-edited, JSON-serialised path where that rounding is
     * invisible until the id it produces never matches anyone.
     */
    discord: z
      .object({
        ownerUserId: z
          .string()
          .regex(/^[0-9]+$/)
          .optional(),
        pairing: z
          .object({
            hash: z.string().min(1),
            expiresAt: z.string().min(1),
            attempts: z.number().int().nonnegative(),
          })
          .optional(),
      })
      .optional(),
  }),
});

export type Config = z.infer<typeof ConfigSchema>;

export type InferenceLane = 'main' | 'light';
export type InferenceProviderConfig = Config['provider'];

export { keyRefOf } from './key-ref.js';

/** Older/programmatic configurations use the same explicit connection on both lanes. */
export function inferenceProvider(
  config: Config,
  lane: InferenceLane = 'main',
): InferenceProviderConfig {
  return lane === 'light' ? (config.lightProvider ?? config.provider) : config.provider;
}

export type FallbackLink = z.infer<typeof FallbackLinkSchema>;

/**
 * A lane's links in priority order: its own connection and model first, then
 * the configured fallbacks. Always at least one element.
 */
export function inferenceChain(
  config: Config,
  lane: InferenceLane = 'main',
): [FallbackLink, ...FallbackLink[]] {
  return [
    { provider: inferenceProvider(config, lane), model: config.models[lane] },
    ...(config.fallbacks?.[lane] ?? []),
  ];
}

/** Capture both connections before changing one, so the other cannot follow an inherited default. */
export function withInferenceProvider(
  config: Config,
  lane: InferenceLane,
  provider: InferenceProviderConfig,
): Config {
  const lightProvider = structuredClone(inferenceProvider(config, 'light'));
  return lane === 'light'
    ? { ...config, lightProvider: structuredClone(provider) }
    : { ...config, provider: structuredClone(provider), lightProvider };
}

export const DEFAULT_CONFIG: Omit<Config, 'provider' | 'models'> = {
  schemaVersion: CONFIG_SCHEMA_VERSION,
  rot: { mode: 'single-user' },
  traces: { retentionDays: 90 },
  surfaces: { default: 'cli', enabled: ['cli'] },
};

export function muffinHome(): string {
  return process.env['MUFFIN_HOME'] ?? join(homedir(), '.muffin');
}

export const paths = (home = muffinHome()) => ({
  home,
  config: join(home, 'config.json'),
  db: join(home, 'muffin.db'),
  rot: join(home, 'rot'),
  // What `muffin init` copied from `defaults/` and the hash it had that day —
  // written once per file, at copy time, by `recordCopied`
  // (core/config/defaults-drift.ts), never touched again by anything else
  // (not even `muffin rot reseal`). `muffin doctor` reads it to tell "never
  // touched since init" from "the owner edited this" without needing Git.
  defaultsManifest: join(home, 'defaults-manifest.json'),
  /**
   * Il nonce del recinto delle skill nel system prompt, uno per installazione.
   *
   * Non è un segreto nel senso di `secrets/` — non apre niente — ma è
   * imprevedibile da chi non può leggere questa home, che è esattamente la
   * proprietà che serve a un recinto. Vive in un file suo perché deve essere
   * **stabile fra processi**: derivarlo a ogni boot rifarebbe il difetto che ha
   * motivato questa riga (prompt diverso a ogni `muffin run`, cache a zero).
   */
  promptNonce: join(home, 'prompt-nonce'),
  /**
   * Dove va il modello whisper, quando `config.audio.whisperModel` non lo dice.
   *
   * Local transcription prepares the model when it first needs it only with
   * recorded owner consent (`audio.provisionModel`); otherwise the audio
   * path reports the manual remedy.
   * Dentro la home e non in `rot/`: non e' una cosa dell'identita', e' un
   * pezzo di macchina rimpiazzabile.
   */
  whisperModel: join(home, 'models', 'ggml-base.bin'),
  // Outside the root of trust on purpose: the voice is the part that learns,
  // so the agent may propose changes to it through the ratchet. `identity.md`
  // lives under rot/ and stays fixed. One entry here rather than the same
  // join() written out at each call site.
  voice: join(home, 'voice.md'),
  // Legacy owner character file, still read when present (ADR-0107 pending).
  // Not shipped any more; the shared character is `defaults/rot/identity.md`.
  persona: join(home, 'persona.md'),
  /**
   * The owner's own standing instructions (ADR-0112, layer 3): optional,
   * outside `rot/` because it is the owner's profile, not product policy.
   * Loaded after the shipped foundation, owner class only, own budget.
   * Nothing in the product writes it: not init, update, adopt or migrate.
   */
  user: join(home, 'user.md'),
  /**
   * Il semaforo che dice «fermo di proposito, non morto».
   *
   * Esiste perche' launchd non ha un equivalente di
   * `RestartPreventExitStatus`: con `KeepAlive: true` riporta su il gateway
   * anche quando e' stato l'owner a fermarlo — misurato sulla sua macchina il
   * 28/08/2026 («ho buttato giu il gateway e lo ha riportato su da solo,
   * questo non va bene»).
   *
   * Ma launchd *sa* leggere il filesystem: `KeepAlive: {PathState: {<questo>:
   * false}}` vuol dire «tienilo vivo finche' questo file NON esiste»
   * (launchd.plist(5)). Quindi lo stop scrive il file, e launchd smette di
   * insistere. Su Linux non serviva — `RestartPreventExitStatus` c'e' gia' —
   * ma vale lo stesso: `gateway run` lo controlla da se', quindi il
   * comportamento e' identico sulle due macchine invece che simile.
   */
  gatewayStopped: join(home, 'gateway.stopped'),
  vault: join(home, 'vault'),
  traces: join(home, 'traces'),
  sessions: join(home, 'sessions'),
  secrets: join(home, 'secrets'),
  /**
   * Le copie prese prima di una mutazione, una directory per turno.
   *
   * Decisione owner del 16/08 (requirements-status.md#il-modello-di-reversibilità--la-decisione-sotto-fswrite, via B): il journal vive nel
   * filesystem sotto `~/.muffin/`, non in una tabella. Costa una migrazione in
   * meno su un database che sta gia accumulando dati veri, e la forma e
   * ispezionabile con `ls` il giorno che qualcosa va storto.
   */
  undo: join(home, 'undo'),
  /**
   * Il git ombra del workspace (`core/checkpoint`): un `GIT_DIR` per workspace,
   * fuori dal workspace e fuori da ogni scrittura del sandbox.
   */
  checkpoints: join(home, 'checkpoints'),
});

/**
 * The v1 → v2 step: `budget` stops living here.
 *
 * In memory, not on disk, and that is the whole migration story. A loader that
 * rewrites the file it was asked to read is a surprise in every read-only
 * command and a race between the gateway and a REPL; `saveConfig` writes the
 * current version anyway, so the file upgrades itself the first time anything
 * changes a setting. Until then every load repairs it again, which is what
 * "idempotent" has to mean for a step nobody runs on purpose.
 *
 * The dropped numbers are **not** copied into `rot/budgets.json`. Letting an
 * unsealed file's value flow into the seal on its own is precisely the hole this
 * closes, so the note says what was there and leaves the decision — and the
 * `muffin rot reseal` that carries it — to the owner.
 */
function migrateV1(
  raw: Record<string, unknown>,
  note: (line: string) => void,
): Record<string, unknown> {
  const { budget, ...rest } = raw;
  if (budget !== null && typeof budget === 'object') {
    const b = budget as { monthlyUsd?: unknown; perTenantDailyUsd?: unknown };
    note(
      `config.json era schemaVersion 1: "budget" non vive più qui — il tetto viene da rot/budgets.json, ` +
        `dentro il sigillo. I valori che c'erano (monthlyUsd ${String(b.monthlyUsd)}, ` +
        `perTenantDailyUsd ${String(b.perTenantDailyUsd)}) non sono stati copiati: se vuoi quel tetto, ` +
        `scrivilo in rot/budgets.json e riavvia.`,
    );
  }
  return { ...rest, schemaVersion: 2 };
}

function migrateV2(
  raw: Record<string, unknown>,
  note: (line: string) => void,
): Record<string, unknown> {
  if (raw.lightProvider === undefined)
    note(
      'config.json schemaVersion 2: main and light retain their existing provider; future lane changes are independent.',
    );
  return {
    ...raw,
    schemaVersion: 3,
    lightProvider: raw.lightProvider ?? structuredClone(raw.provider),
  };
}

/** Indexed by the version being left behind, so the ladder reads in one direction. */
const MIGRATIONS: Record<
  number,
  (raw: Record<string, unknown>, note: (line: string) => void) => Record<string, unknown>
> = {
  1: migrateV1,
  2: migrateV2,
};

/**
 * @param onNote receives one line per migration step that changed something.
 *   Nothing here is silent by design: a config whose meaning shifted under the
 *   owner has to say so somewhere they look, so `buildRuntime` prints these at
 *   boot and `doctor` shows them as a check. Callers that do not pass it are
 *   read-only paths where the note would have nowhere to go.
 */
export function loadConfig(home = muffinHome(), onNote: (line: string) => void = () => {}): Config {
  const file = paths(home).config;
  if (!existsSync(file)) {
    throw new ConfigError(`no config at ${file}`, 'run `muffin init` first');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ConfigError(
      `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      'fix the syntax, or move it aside and run `muffin init`',
    );
  }

  // Version first: a file from a future build will fail validation for reasons
  // that have nothing to do with the real problem. An *older* one is not that
  // case — it is a home that has been here longer than the schema, which is the
  // normal case for the only install that exists, so it gets migrated rather
  // than refused. Bricking it would have been a fix worse than the defect.
  const version = (raw as { schemaVersion?: unknown }).schemaVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new ConfigError(
      `config schemaVersion ${String(version)}, this build understands ${CONFIG_SCHEMA_VERSION}`,
      'fix the field, or move the file aside and run `muffin init`',
    );
  }
  if (version > CONFIG_SCHEMA_VERSION) {
    throw new ConfigError(
      `config schemaVersion ${version}, this build understands ${CONFIG_SCHEMA_VERSION}`,
      'upgrade muffin — a newer build wrote this file',
    );
  }
  let migrated = raw as Record<string, unknown>;
  for (let v = version; v < CONFIG_SCHEMA_VERSION; v++) {
    const step = MIGRATIONS[v];
    if (!step) {
      throw new ConfigError(
        `no migration from config schemaVersion ${v} to ${v + 1}`,
        'upgrade muffin, or migrate the file by hand',
      );
    }
    migrated = step(migrated, onNote);
  }

  const validated = ConfigSchema.safeParse(migrated);
  if (!validated.success) {
    // Names the field. "config non valida" sends someone reading the schema.
    const issues = validated.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new ConfigError(
      `${file} is invalid — ${issues}`,
      'fix those fields, or re-run `muffin init --force`',
    );
  }
  return {
    ...validated.data,
    lightProvider: structuredClone(inferenceProvider(validated.data, 'light')),
  };
}

export function saveConfig(config: Config, home = muffinHome()): void {
  const file = paths(home).config;
  if (!ensurePrivateDir(dirname(file))) {
    throw new ConfigError(
      `non posso scrivere ${file}: la directory privata non è stata stabilita (symlink sulla catena)`,
      'rimuovi il symlink e riprova',
    );
  }
  const canonical = {
    ...config,
    schemaVersion: CONFIG_SCHEMA_VERSION,
    lightProvider: structuredClone(inferenceProvider(config, 'light')),
  };
  writeFileSync(file, `${JSON.stringify(canonical, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  tightenPrivateFile(file);
}

/**
 * Where a secret may live. Ordered: `home` is asked first.
 *
 * `home` is this install's own store, inside `MUFFIN_HOME`. `persistent` is a
 * fixed path outside it — `$XDG_CONFIG_HOME/muffin/secrets/` — and exists so the
 * dev loop `muffin uninstall --yes && muffin init` finds the key again without
 * re-pasting it. That is ADR-0030's actual principle (*"la chiave vive fuori
 * dalla home wipeata"*) with the CWD-dependence removed: the old answer was a
 * gitignored `.env` in the working directory, which `fs_read` can open, because
 * `root` is the repo and the ceiling for a low-risk read is taint 3.
 *
 * **Why `home` wins.** A per-install secret must be able to shadow the shared
 * one, or `muffin secret set` becomes a command with no effect on a machine that
 * has a persistent key. The other order fails silently, which is the direction
 * that never gets noticed.
 */
export type SecretBackend = 'home' | 'persistent';

export const SECRET_BACKENDS: readonly SecretBackend[] = ['home', 'persistent'];

function xdgConfigHome(): string {
  const xdg = process.env['XDG_CONFIG_HOME'];
  return xdg !== undefined && xdg.length > 0 ? xdg : join(homedir(), '.config');
}

export function secretDir(backend: SecretBackend, home = muffinHome()): string {
  return backend === 'home' ? paths(home).secrets : join(xdgConfigHome(), 'muffin', 'secrets');
}

export type SecretLocation = { backend: SecretBackend; path: string };

const secretNamePattern = /^[a-z0-9_]+$/i;

export function requireOrdinarySecretName(name: string): void {
  if (!secretNamePattern.test(name)) {
    throw new ConfigError('Invalid secret name.', 'Use letters, digits and underscores.');
  }
  // Private OAuth files belong to their adapters on case-folding volumes too.
  switch (name.toLowerCase()) {
    case 'xai_oauth':
      throw new ConfigError(
        'secret://xai_oauth is the xAI login session, not an API key',
        'Use `muffin auth login xai` for the session or `muffin secret set xai_api_key` for an API key.',
      );
    case 'google_calendar_oauth_session':
      throw new ConfigError(
        'The Google Calendar authorization is reserved for the agenda adapter.',
        'Manage it with `muffin calendar status` or `muffin calendar connect`.',
      );
  }
}

/**
 * Which backend answers for this name, without reading the value.
 *
 * Separate from `readSecret` so `doctor` can say *where* the key came from
 * without loading it. A chain nobody can see is how a hardened install keeps
 * reading the old copy forever — the migration looks done from every angle
 * except the one that matters.
 */
export function locateSecret(ref: string, home = muffinHome()): SecretLocation | null {
  const name = requireSecretRef(ref);
  for (const backend of SECRET_BACKENDS) {
    const path = join(secretDir(backend, home), name);
    if (existsSync(path)) return { backend, path };
  }
  return null;
}

/** Every backend that holds this name. More than one means one is shadowing the other. */
export function locateSecretAll(ref: string, home = muffinHome()): SecretLocation[] {
  const name = requireSecretRef(ref);
  return SECRET_BACKENDS.map((backend) => ({
    backend,
    path: join(secretDir(backend, home), name),
  })).filter((l) => existsSync(l.path));
}

/**
 * Secrets live in a 0600 file, referenced by name from the config.
 *
 * Stated plainly rather than dressed up: this is filesystem permissions, not
 * encryption at rest. It keeps keys out of the config, out of the traces (see
 * tracing/redact.ts) and out of any diff, which is what actually leaks them in
 * practice. Age-encrypted storage is a declared gap, not a silent one.
 *
 * Both directories are on the tools' `denyRead` list (`agent/runtime.ts`), so
 * adding a backend here without adding it there re-opens the hole this chain was
 * built to close.
 */
export function readSecret(ref: string, home = muffinHome()): string {
  const name = requireSecretRef(ref);
  requireOrdinarySecretName(name);
  const found = locateSecret(ref, home);
  if (!found) {
    throw new ConfigError(
      `missing secret "${name}" — cercato in ${SECRET_BACKENDS.map((b) => secretDir(b, home)).join(' e ')}`,
      `write it with \`muffin secret set ${name}\``,
    );
  }
  return readFileSync(found.path, 'utf8').trim();
}

export function writeSecret(
  name: string,
  value: string,
  home = muffinHome(),
  backend: SecretBackend = 'home',
): string {
  requireOrdinarySecretName(name);
  const dir = secretDir(backend, home);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  const file = join(dir, name);
  writeFileSync(file, `${value}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

/** One durable authority for values entered by an owner-facing flow. */
export function writeAuthoritativeSecret(name: string, value: string, home = muffinHome()): string {
  const persistent = writeSecret(name, value, home, 'persistent');
  // Compatibility reads of an old home copy remain supported until this path
  // acquires a replacement. Once it does, keeping a shadow would make the
  // winner depend on precedence instead of the owner's latest action.
  rmSync(join(secretDir('home', home), name), { force: true });
  // A new credential is the owner fixing an account: its paused chain links
  // are used again at once, not after the cooldown (ADR-0110).
  try {
    clearChainPauses(home, { apiKeyRef: `secret://${name}` });
  } catch {
    // advisory state; the secret is what the owner asked for
  }
  return persistent;
}

export function requireSecretRef(ref: string): string {
  const name = ref.startsWith('secret://') ? ref.slice('secret://'.length) : null;
  if (!name || !secretNamePattern.test(name)) {
    throw new ConfigError(`malformed secret reference: ${ref}`, 'expected secret://<name>');
  }
  return name;
}

/** Carries the remedy with the error: a config failure the user cannot fix is a bug. */
export class ConfigError extends Error {
  constructor(
    message: string,
    readonly remedy: string,
  ) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * `surfaces.default` as it is on disk **right now**, or `fallback` if the file
 * cannot be read or no longer parses.
 *
 * A separate door from `loadConfig` because the callers are separate in kind.
 * `loadConfig` runs at boot, and a bad config there must stop the boot — the
 * owner is watching, and a home that silently ran on defaults would be worse
 * than a refusal. This one runs on the scheduler's 30-second beat inside a
 * process that is already up, to answer one question: where does the owner read
 * *now*. Turning `muffin surface default telegram` into a remedy that works on
 * a running gateway is the whole reason it exists (`Runtime.defaultChannel`,
 * ADR-0060 §1-ter), and taking the process down because the owner is halfway
 * through hand-editing `config.json` would be a cure worse than the defect.
 *
 * No caching and no stat: the read is a few hundred bytes twice a minute, and a
 * cache keyed on mtime is exactly the kind of cleverness that reintroduces the
 * staleness this function was written to remove.
 */
export function readDefaultChannel(home: string, fallback: string): string {
  try {
    return loadConfig(home).surfaces.default;
  } catch {
    return fallback;
  }
}
