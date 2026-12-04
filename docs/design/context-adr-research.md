# Ricerca per l'ADR «filo e contesto» (MC-19)

1 dicembre 2026. Tutti gli URL sono stati scaricati oggi dal box e hanno risposto HTTP 200; gli estratti citati vengono dal testo delle pagine. Codice: `dev` a `ec6ed173`. Questo file è la ricerca completa; l'ADR (`docs/decisions/0116-…`) ne porta la sintesi.

Domande dell'owner a cui risponde: C1 (conversazione unica con riassunto e compattazione), C2 (catena provider configurabile con standard globali), C3 (note di recall nel filo), C5 (embedder governabile, ricerca ibrida), C6 (via `/new`; topic Telegram come agenti), C7 (piano unico condiviso), «extra» (reazioni come strumento scelto dal modello), C4 (livelli di test, chiusa dal messaggio dell'owner con i due bot).

---

## 0. In una riga

I peer più vicini (Hermes e OpenClaw) **hanno già una conversazione rolling per i DM** e **tengono comunque `/new`**; nessuno dei due ha l'agente che decide da sé di reagire (Hermes fa reazioni a regola fissa, OpenClaw ha sia la regola fissa sia l'azione `react` per il modello). Il nostro vantaggio è poter togliere `/new` **perché il confine di sessione lo gestisce la compattazione con riassunto**, cosa che entrambi lasciano all'owner. Il costo da pagare è disegnare bene riassunto, flush di memoria e topic.

---

## 1. Provider configurabili (C2)

### Cosa fanno i peer

| Sistema | Come si configura un endpoint personale | Ripieghi | Fonte |
|---|---|---|---|
| **Hermes** | «Funziona con qualunque endpoint OpenAI-compatibile: se il server implementa `/v1/chat/completions` ci si punta». `config.yaml`: `model: {provider: custom, base_url, api_key \| key_env}`; senza chiave per loopback. Provider personalizzati **con nome** (`/model custom:local:qwen-2.5`). `config.yaml` è l'unica fonte di verità per modello ed endpoint | `fallback_providers:` lista ordinata di `{provider, model, base_url?, api_mode?}`; cambio a metà sessione senza perdere la conversazione; **attivazione una sola volta per sessione**. Le attività ausiliarie (compressione, titoli, visione) di default usano il modello principale e si possono instradare altrove una per una | [Providers](https://hermes-agent.nousresearch.com/docs/integrations/providers) |
| **OpenClaw** | `models.providers.<id>` con `baseUrl`, `api: "openai-completions"`, `models[]`; server senza autenticazione con `auth: "none"` esplicito (il rilevamento automatico vale solo per loopback e RFC1918); `models.mode: "merge"\|"replace"` | Due stadi: rotazione dei profili di autenticazione nello stesso provider, poi `agents.defaults.model.fallbacks`; un errore «modello sconosciuto/ritirato» salta le credenziali e passa oltre | [Custom providers](https://docs.openclaw.ai/concepts/model-providers/custom-providers), [Model failover](https://docs.openclaw.ai/concepts/model-failover) |
| **LiteLLM** (de facto standard dei gateway) | `model: openai/<nome>` + `api_base`, con avviso: «se vedi Not Found controlla che `api_base` abbia il suffisso `/v1`» | Tre tipi **distinti**: `fallbacks` (tutti gli errori residui, p.es. rate limit), `context_window_fallbacks`, `content_policy_fallbacks`. Ordine: in sequenza | [OpenAI-compatible](https://docs.litellm.ai/docs/providers/openai_compatible), [Reliability](https://docs.litellm.ai/docs/proxy/reliability) |
| **Ollama** | Espone `/v1/chat/completions`, `/v1/models` e `/v1/embeddings` (campi `model`, `input`, `dimensions`, …) | — | [OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility) |

Lo «standard globale» che emerge è piccolo e concreto: **tre rotte HTTP OpenAI-compatibili** (`/v1/chat/completions`, `/v1/models`, `/v1/embeddings`), un **nome per ogni connessione** (`baseUrl` + riferimento alla chiave o `auth: none`) e una **catena ordinata** che distingue i guasti dell'account dagli errori della richiesta. Cambiare i nomi dei campi per somigliare a un peer non è l'obiettivo: lo è poter usare lo stesso endpoint ovunque serva un modello.

### Muffin oggi (verificato nel codice)

- Lo schema accetta **già** qualunque `{kind: 'openai-compat', baseUrl, apiKeyRef}` come anello di catena (`core/config/config.ts`, `FallbackLinkSchema`), e `muffin model --endpoint … --key-ref …` configura un endpoint locale come anello 1 (`docs/user/PROVIDERS.md`). ADR-0110 dice già: il ripiego esiste **solo se scritto dall'owner**, il nucleo non nomina provider.
- Lacune reali:
  1. `muffin fallback add <provider> <modello>` accetta **solo gli id del catalogo** (`openrouter|chatgpt|anthropic|xai`, `cli/fallback.ts` → `catalogLink`): un modello locale o un provider personale come **ripiego** si può solo scrivere a mano nel file.
  2. `apiKeyRef` è obbligatorio anche per un server locale senza autenticazione (oggi si inserisce il valore inerte `local`): OpenClaw ha `auth: "none"` esplicito.
  3. Le connessioni non hanno nome: ogni anello ripete endpoint e chiave. Hermes e OpenClaw hanno provider con nome riusabili da più corsie.
  4. `FALLBACK_CHAIN_MAX = 4` è una costante di codice che non protegge né sicurezza né privacy (il costo è un giro di rete per anello fallito).
  5. Le catene esistono solo per `main` e `light`. Le corsie che il lavoro MC-17/MC-19 aggiunge (riassunto, giudizio, embedder) non hanno catena né nome di connessione comune (l'embedder ha un suo `fallback` a un solo livello).
- «OpenRouter free nella chat principale» è oggi **una configurazione dell'owner**, già possibile come anello esplicito. Quello che manca non è un permesso ma l'**onestà nel contesto**: il blocco runtime dichiarava il modello configurato mentre il turno girava su un altro (audit §3 R4), e su OpenRouter ogni giro può finire su un provider diverso.

### Raccomandazione per l'ADR

Nessun comportamento nuovo sui provider: si **chiude il divario fra ciò che lo schema consente e ciò che il CLI/Telegram permettono**, e si rende il contesto onesto.

1. Connessioni con nome (`providers.<nome> = {kind, baseUrl?, apiKeyRef | auth:'none', reasoningDialect?, routing?}`) usabili da qualunque corsia o ripiego come `nome/modello`; i profili in linea di oggi restano validi (nessuna migrazione forzata).
2. `muffin fallback add` accetta `--endpoint/--key-ref/--no-auth` come `muffin model`.
3. `auth: 'none'` esplicito (solo `openai-compat`, mai dedotto dall'host).
4. Tetto della catena = configurazione, con il vincolo di sicurezza espresso come **tempo totale** (il budget di attività di ADR-0100), non come numero di anelli.
5. Pinning del provider per turno e **modello effettivo nell'annotazione del turno** (vedi ADR §Annotazione).
6. Nessun ripiego implicito, nessun default gratuito spedito: la config dell'owner resta sua.

---

## 2. Embedder governabile e ricerca ibrida (C5)

### Cosa fanno i peer

- **OpenClaw** (`memory_search`): due ricerche in parallelo, vettoriale e testuale (BM25), con **merge pesato**, poi `rilevanza ibrida × decadimento di recenza × moltiplicatore di importanza`, poi MMR per la diversità. `memory.search.provider` sceglie fra `openai` (default), `gemini`, `voyage`, `mistral`, `local` (llama.cpp gestito), `ollama`, `lmstudio`, `openai-compatible`, oppure `"none"` = **solo parole chiave** (`memory status` dice `fts-only`). Se l'endpoint risponde 404/405/501 alla prima richiesta di embedding, lo ricorda e passa alle sole parole chiave senza altre richieste. Importanza assegnata **una volta, alla scrittura**, da un workflow che ha già un modello in mano; senza importanza il valore è neutro. [Memory search](https://docs.openclaw.ai/concepts/memory-search)
- **Hermes**: memoria curata in file piccoli (2.200 + 1.375 caratteri, snapshot congelato a inizio sessione) + `session_search` su FTS5 (≈20 ms); i provider di memoria esterni (Honcho, Mem0, …) sono plugin che aggiungono ricerca semantica *accanto* a quella interna, mai al suo posto. [Memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)
- **Letta**: i blocchi di memoria core sono **sempre nel contesto**, condivisibili fra agenti e gestiti dall'agente; l'archivio sta fuori e si interroga a richiesta. [Memory blocks](https://docs.letta.com/guides/agents/memory-blocks)
- **Tecnica**: FTS5 ha `bm25()` incorporato ([FTS5](https://www.sqlite.org/fts5.html)); sqlite-vec descrive tre fusioni (keyword-first, rerank, **Reciprocal Rank Fusion**) e dice che «le cose sono tutte dentro SQLite, nessun servizio di terzi» ([sqlite-vec hybrid](https://alexgarcia.xyz/blog/2024/sqlite-vec-hybrid-search/index.html), [KNN](https://alexgarcia.xyz/sqlite-vec/features/knn.html)).
- **OpenAI-compatibile**: `/v1/embeddings` con `dimensions` ([Ollama](https://docs.ollama.com/api/openai-compatibility), [LiteLLM embedding](https://docs.litellm.ai/docs/embedding/supported_embedding), [OpenAI](https://platform.openai.com/docs/api-reference/embeddings)).

### Muffin oggi

- **La ricerca ibrida esiste già**: FTS + vettori fusi con **RRF** (k=60) in `core/memory/recall.ts`, vettori con `sqlite-vec` (`core/memory/vectors.ts`, `vec0`), chunk per `embedding_v` (più embedder possono coesistere, il backlog è «per l'embedder di adesso»).
- Config: `config.embedder = {kind: 'ollama'|'openai-compat', enabled?, model?, dimensions?, baseUrl?, apiKeyRef?, fallback?}` con la nota «local-first non vuol dire local-only» e un'azione `embedder off/on` (`core/config/actions-builtins.ts`).
- Ma sull'installazione dell'owner il recall è `fts, vector-non-configurato` (audit §2): **il meccanismo c'è, la governance no**. Non esiste un percorso guidato «scegli l'embedder → misura la dimensione → prova → riconosci il costo/privacy → riempi il backlog», né un comando che dica in chiaro quale embedder sta indicizzando e a che punto è.

### Raccomandazione per l'ADR

1. Governance = **scelta dell'owner, mai di default remota**: stato leggibile (`muffin memory embedder status`: embedder attivo, dimensione, copertura dell'indice, fallback), scelta (`set` con `kind`, `model`, endpoint nominato come in §1, `dimensions` **misurate** dalla sonda e non indovinate — già previsto dal codice), prova (`test`), spegnimento (`off`). Il testo del consenso dice che un embedder remoto riceve ogni frase indicizzata.
2. La ricerca ibrida si attiva **con** l'embedder; con `off` resta il solo FTS5 come oggi (stesso modello di OpenClaw `provider:none`).
3. Un 404/405/501 dall'endpoint di embedding disattiva l'indice vettoriale con un avviso, non un errore a ogni turno (OpenClaw).
4. Le soglie di pertinenza del recall sono **configurazione** (e il modello può chiedere di più con `memory_search`), non un `k` fisso in codice. Il recall automatico di un saluto può avere zero voci.
5. La salienza resta quella di `memory-salience-and-fusion.md`: ordinale, fuori da RRF, un posto protetto; viene scritta **una volta alla scrittura** (come l'importanza di OpenClaw), e i segnali tipizzati MC-17 la integrano.

---

## 3. Una conversazione, riassunto, `/new`, topic come agenti (C1, C3, C6)

### Cosa fanno i peer

- **OpenClaw — la sessione principale** (`agent:<id>:main`): tutti i DM, da qualunque canale, atterrano in **una conversazione rolling**; i gruppi sono isolati; i cron hanno una sessione nuova per esecuzione. Reset automatico **spento di default** (`mode:"none"`), con `daily`/`idle` come opt-in; `/new` e `/reset` esistono e il messaggio di conferma va nella sessione nuova. La continuità viene da `MEMORY.md` (sempre caricato), dalle note giornaliere (ri-caricate dopo `/new`) e dal **flush di memoria prima della compattazione**. [Session](https://docs.openclaw.ai/concepts/session), [Main session](https://docs.openclaw.ai/concepts/main-session)
- **OpenClaw — compattazione**: i turni vecchi diventano una voce di riassunto **salvata nella trascrizione**, i recenti restano intatti, **la storia completa resta su disco**, le coppie chiamata/risultato dei tool non si spezzano, e il riassunto conserva una copia limitata della **richiesta umana attiva** anche attraverso compattazioni ripetute. Il pruning dei risultati dei tool è un passo a parte e leggero. [Compaction](https://docs.openclaw.ai/concepts/compaction)
- **Hermes**: due livelli di compressione. L'**igiene del gateway** scatta all'85% della finestra come rete di sicurezza; il compressore dell'agente al 50% (configurabile). Fasi: (1) potatura dei risultati dei tool senza modello, (2) confini, (3) **riassunto strutturato**, (4) assemblaggio; ri-compressione iterativa; «prepared compaction» opt-in; coda protetta; *nessun avviso di pressione* («facevano arrendere il modello»). Anche il modello del riassunto è configurabile (`auxiliary.compression`). [Compression](https://hermes-agent.nousresearch.com/docs/developer-guide/context-compression-and-caching)
- **Hermes — sessioni**: «le conversazioni del gateway non si azzerano per inattività né a mezzanotte», solo `/new`; il nucleo ignora le vecchie politiche di reset (c'è un plugin a parte). Ammette però il problema che noi vogliamo risolvere: una sessione eterna «sconfigge il ciclo di apprendimento» e «costa di più», quindi consiglia `/new` ai confini naturali e di chiedere all'agente di «ricordare ciò che vale» prima. [Sessions](https://hermes-agent.nousresearch.com/docs/user-guide/sessions), [Memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)
- **Topic Telegram come contesti separati**
  - Hermes: ogni topic ha la sua sessione; con la **Threaded Mode** di BotFather (Bot API 9.4, febbraio 2026) i topic funzionano anche nel DM; `dm_threads: shared \| per_thread`. Chiave: `agent:main:<piattaforma>:group:<chat>:<thread>`. [Telegram](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/telegram)
  - OpenClaw: chiave di sessione con `:topic:<threadId>`; **ogni topic può essere instradato a un agente diverso** (`agentId`) con workspace, memoria e sessione propri; il topic eredita le impostazioni del gruppo salvo override. [Threads and sessions](https://docs.openclaw.ai/channels/telegram/threads-and-sessions)
  - Bot API: `has_topics_enabled` e `allows_users_to_create_topics` per i chat privati; `message_thread_id` sui messaggi. [Telegram Bot API](https://core.telegram.org/bots/api)
  - Muffin ha già l'indirizzo `telegram:<chatId>#<threadId>` per i forum (`connectors/telegram/surface.ts`).
- **Memoria e «progetti» nei prodotti consumer**
  - ChatGPT: memoria salvata e cronologia chat sono controlli **separati**; un progetto può usare memoria predefinita o **solo-progetto**, e un progetto condiviso è sempre solo-progetto. [Memory](https://help.openai.com/en/articles/8590148-memory-in-chatgpt), [Projects](https://help.openai.com/en/articles/10169521-using-projects-in-chatgpt)
  - Claude: ogni progetto ha la **sua memoria**, usata insieme a quella fuori dai progetti ma non a quella di altri progetti; «memoria spenta» per una singola chat; chat in incognito che non entrano nella ricerca. [Chat search and memory](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context), [Projects](https://support.claude.com/en/articles/9519177-how-can-i-create-and-manage-projects)
  - Letta: blocchi core sempre visibili, condivisibili tra agenti. [Memory blocks](https://docs.letta.com/guides/agents/memory-blocks)

### Cosa ne ricavo per Muffin

1. Togliere `/new` è coerente con OpenClaw (sessione principale unica per default) e **risolve** ciò che Hermes riconosce come costo: il confine di sessione lo crea la **compattazione**, e il flush di memoria avviene lì, non a un comando.
2. Nessuno dei due ha un riassunto **tipizzato per cose aperte** (promesse, correzioni, eventi): è il nostro valore aggiunto (audit §5 blocco 3) e il rimedio per C1 (scenario fittizio non dichiarato come tale).
3. I topic come agenti: il modello comune è **un filo per topic, impostazioni ereditate, instradamento opzionale a un agente con memoria propria**. L'opzione del prodotto è la stessa di ChatGPT/Claude: memoria condivisa dell'owner di default, **solo-topic** a scelta.
4. «Tabula rasa» non è un comando: si ottiene con un topic nuovo (nuovo filo), con `memory_forget` (già presente) o con una nuova `MUFFIN_HOME` (nuovo agente). Nessuno dei peer lo ritiene un motivo per tenere `/new` nel ruolo di «cancella tutto».
5. Rischio: senza `/new` l'errore di un riassunto si propaga a lungo. Mitigazione dall'ADR: il filo completo resta su disco (OpenClaw), il riassunto si **riscrive** dalla storia e non solo dal riassunto precedente a ogni compattazione, e una correzione dell'owner lo corregge subito.

---

## 4. Reazioni come strumento del modello («extra»)

- **Bot API** (`setMessageReaction`): «i bot possono impostare **una sola reazione per messaggio**»; l'elenco degli emoji ammessi è chiuso (`ReactionTypeEmoji`); un emoji personalizzato solo se già presente o consentito dagli admin; le reazioni a pagamento non sono ammesse; una nuova chiamata **sostituisce** quella precedente; parametro `is_big`. Le reazioni degli utenti arrivano come `message_reaction`, ma servono `allowed_updates` esplicito e (per il testo della documentazione) il bot deve essere amministratore; **non arrivano le reazioni impostate dai bot**. [Bot API](https://core.telegram.org/bots/api)
- **Hermes**: reazioni opt-in a regola fissa (👀 all'avvio, 👍 alla consegna, 👎 all'errore); in un gruppo senza permesso falliscono in silenzio. È il modello «regola», non «scelta». [Telegram](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/telegram)
- **OpenClaw**: **entrambi**. `ackReaction` a regola (con ambito) e, **per il modello**, l'azione `react (chatId, messageId, emoji)` del tool messaggi, più `emoji-list` per sapere quali emoji la chat accetta; `""` rimuove; si attiva/disattiva con `actions.reactions`; le reazioni **dell'utente** diventano eventi di sistema (`reactionNotifications: off|own|all`). [Rich messages](https://docs.openclaw.ai/channels/telegram/rich-messages), [Reactions](https://docs.openclaw.ai/tools/reactions), [Events](https://docs.openclaw.ai/channels/telegram/events), [Messaging](https://docs.openclaw.ai/channels/telegram/messaging)
- **Muffin**: nessun codice per le reazioni (cercato in `connectors/`, `core/`, `agent/`). Il modello esiste già per un tool che parla all'owner senza chiudere il turno: `work_message` (`agent/tools/work-message.ts`, capability `reply`, ADR-0111).

### Raccomandazione

Strumento `react` **scelto dal modello**, nessuna regola «reagisci a ogni messaggio». Vincoli solo di piattaforma e di sicurezza: stessa chat e stesso `message_id` del turno (mai un'altra chat), un emoji dalla lista valida che la chat accetta (il modello può chiederla), non chiude il turno e non conta come risposta (un turno può finire con la sola reazione, e la scelta è sua), capability della stessa famiglia di `reply`, nessuna approvazione. Il `message_id` del messaggio corrente compare nell'annotazione del turno. Le reazioni dell'owner arrivano più tardi come **eventi tipizzati** (mai approvazioni: ADR-0074).

---

## 5. Livelli di test e istanze (C4, deciso dall'owner: due bot)

Decisione dell'owner (1/12): il bot in uso adesso è **di test** e si può sporcare; quello **serio** è vuoto e fermo e si userà a sistema stabile; vuole più livelli di test.

### Standard

- **Piramide dei test** (Fowler): molti test piccoli e veloci, pochi test di alto livello. [Practical Test Pyramid](https://martinfowler.com/articles/practical-test-pyramid.html)
- **Dimensioni dei test** (Google, *Software Engineering at Google*, cap. 11): small = un processo, nessuna rete; medium = più processi, solo localhost; large = oltre localhost, riservati ai casi che non si possono provare altrimenti. [SWE Book ch.11](https://abseil.io/resources/swe-book/html/ch11.html)
- **Eval per agenti** (Anthropic): tre tipi di grader (codice, modello, umano); **eval di capacità** (quanto spesso riesce, tasso basso) e **eval di regressione** (devono restare ≈100%); una capacità che sale a un tasso alto **si diploma** a regressione. [Demystifying evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)
- **OpenAI**: eval-driven development («valuta presto e spesso»), «log everything» per estrarre casi, automatizza e calibra con feedback umano. [Evaluation best practices](https://platform.openai.com/docs/guides/evaluation-best-practices)
- **Telegram**: «puoi provare il bot senza disturbare gli utenti facendo girare un'altra istanza su un altro account bot» (altro token da BotFather); esiste anche un ambiente di test dedicato. [Bots: Testing your bot](https://core.telegram.org/bots/features)
- **Istanze separate nei peer**: OpenClaw — profilo `--profile` con configurazione, directory di stato, workspace, servizio, porta e **token Telegram propri** (il suo «rescue bot»). Hermes — un profilo è una home separata con config, memorie, sessioni e database propri; due agenti non devono condividere la stessa home. [Multiple gateways](https://docs.openclaw.ai/gateway/multiple-gateways), [Profiles](https://hermes-agent.nousresearch.com/docs/user-guide/profiles)

### Cosa c'è già in Muffin (verificato)

- L0: `npm test` (vitest), `typecheck`, `biome`, hook pre-push, `ci.yml`.
- L1: `evals/acceptance` (binario compilato, provider finto e Bot API finta, `MUFFIN_HOME` temporaneo).
- L2: `evals/character`, `evals/memory`, `evals/system`; `npm run e2e:real` (CLI isolata con `HOME`, `MUFFIN_HOME`, `MUFFIN_WORKSPACE`, XDG e `TMPDIR` isolati, OpenRouter free, budget fisso).
- L3: `evals/e2e/telegram.ts` («corsia end-to-end reale su Telegram», token di un bot **di prova**, «non quello installato»).
- **Lacuna trovata**: `LAUNCHD_LABEL = 'ai.muffin.gateway'` e `SERVICE_NAME = 'muffin-gateway'` sono **costanti** (`core/gateway/unit.ts`): su una macchina e un utente può esserci **un solo servizio gestito**. Due istanze con `MUFFIN_HOME` diverse non possono essere due servizi installati insieme; finché non c'è un'etichetta per istanza, il bot serio resta «fermo» (nessun servizio) e si avvia a mano al controllo di rilascio.

### Raccomandazione (la scala va nell'ADR e nel piano)

| Livello | Cosa prova | Dove gira | Bot e home | Dati |
|---|---|---|---|---|
| **L0 unit/CI** | Logica e cablaggio, deterministico | CI e pre-push | nessuno | nessuno |
| **L1 acceptance con fixture** | Il binario compilato su scenari fissi (E1…E11 dell'audit) | CI | Bot API finta, provider finto, home temporanea | sintetici, fixture marcate |
| **L2 eval con modello reale** | Qualità su fixture sintetiche, con grader di codice e di modello; capacità → regressione | locale, a budget | home temporanea, nessun bot | sintetici |
| **L3 collaudo live (bot di test)** | Il gateway vero, Telegram vera, un umano | Mac dell'owner | **bot A + `MUFFIN_HOME` di test**, si sporca | reali ma **monouso**: la home di test si può azzerare |
| **L4 controllo di rilascio (bot serio)** | Che lo SHA già verde in L0–L3 si installi e parta | Mac dell'owner, a mano | **bot B + `MUFFIN_HOME` serio**, fermo fino al controllo | **mai scenari sintetici**; solo `doctor`, aggiornamento con rollback e uso vero |

Regole: nessun dato attraversa L3→L4 (due token, due home, due database); L4 non esegue mai fixture; un test che fallisce a un livello diventa un caso del livello sotto (regola Anthropic/OpenAI «log everything → caso di eval»). Il «marcatore dei test» di C4 diventa **l'appartenenza al livello**: il fatto che un messaggio sia di collaudo lo dice *quale home lo riceve*, non un flag dentro la memoria.

---

## 6. Cosa cambia rispetto all'audit

- Audit §8 decisione 6 (`/new` porta il riassunto?) → superata: `/new` sparisce.
- Audit §8 decisione 4 (marcatore) → chiusa dalla scala di test a due bot.
- Audit §5: il riassunto non è più «sopravvive a `/new`»; è **il** confine di conversazione.
- La priorità 6 dell'audit (riassunto e flush) sale: senza `/new` è il meccanismo portante, non un'aggiunta.

## 7. Fonti (HTTP 200, 1/12/2026)

Hermes: [Providers](https://hermes-agent.nousresearch.com/docs/integrations/providers) · [Sessions](https://hermes-agent.nousresearch.com/docs/user-guide/sessions) · [Memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory) · [Context compression and caching](https://hermes-agent.nousresearch.com/docs/developer-guide/context-compression-and-caching) · [Telegram](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/telegram) · [Profiles](https://hermes-agent.nousresearch.com/docs/user-guide/profiles)
OpenClaw: [Session](https://docs.openclaw.ai/concepts/session) · [Main session](https://docs.openclaw.ai/concepts/main-session) · [Compaction](https://docs.openclaw.ai/concepts/compaction) · [Memory search](https://docs.openclaw.ai/concepts/memory-search) · [Custom providers](https://docs.openclaw.ai/concepts/model-providers/custom-providers) · [Model failover](https://docs.openclaw.ai/concepts/model-failover) · [Telegram threads and sessions](https://docs.openclaw.ai/channels/telegram/threads-and-sessions) · [Telegram messaging](https://docs.openclaw.ai/channels/telegram/messaging) · [Telegram rich messages](https://docs.openclaw.ai/channels/telegram/rich-messages) · [Telegram events](https://docs.openclaw.ai/channels/telegram/events) · [Reactions](https://docs.openclaw.ai/tools/reactions) · [Multiple gateways](https://docs.openclaw.ai/gateway/multiple-gateways)
Altri agenti e prodotti: [Letta memory blocks](https://docs.letta.com/guides/agents/memory-blocks) · [ChatGPT Memory](https://help.openai.com/en/articles/8590148-memory-in-chatgpt) · [ChatGPT Projects](https://help.openai.com/en/articles/10169521-using-projects-in-chatgpt) · [Claude memory](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context) · [Claude projects](https://support.claude.com/en/articles/9519177-how-can-i-create-and-manage-projects)
Standard: [LiteLLM OpenAI-compatible](https://docs.litellm.ai/docs/providers/openai_compatible) · [LiteLLM reliability](https://docs.litellm.ai/docs/proxy/reliability) · [LiteLLM embedding](https://docs.litellm.ai/docs/embedding/supported_embedding) · [Ollama OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility) · [OpenAI embeddings](https://platform.openai.com/docs/api-reference/embeddings) · [SQLite FTS5](https://www.sqlite.org/fts5.html) · [sqlite-vec hybrid](https://alexgarcia.xyz/blog/2024/sqlite-vec-hybrid-search/index.html) · [sqlite-vec KNN](https://alexgarcia.xyz/sqlite-vec/features/knn.html)
Telegram: [Bot API](https://core.telegram.org/bots/api) (Bot API 10.5 del 22/11/2026; `setMessageReaction`, `ReactionTypeEmoji`, `message_reaction`, topic nei chat privati) · [Bots: features, Testing your bot](https://core.telegram.org/bots/features)
Test: [Fowler, Practical Test Pyramid](https://martinfowler.com/articles/practical-test-pyramid.html) · [SWE at Google, ch. 11](https://abseil.io/resources/swe-book/html/ch11.html) · [Anthropic, Demystifying evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) · [OpenAI, Evaluation best practices](https://platform.openai.com/docs/guides/evaluation-best-practices)

Non verificato: il comportamento reale di un bot privato con `message_reaction` senza essere amministratore (la documentazione Telegram lo richiede in generale; OpenClaw le riceve nei DM). Va provato con una sonda sul bot di test prima di promettere le reazioni dell'owner come input.

## 8. Chi scrive il riassunto di compattazione (1/12, sera)

Sintesi completa e fonti nell'ADR-0116, sezione «Chi scrive il riassunto di compattazione».
- Stesso modello della conversazione: Claude Code (gist sul bundle v2.1.68, `compact.ts`), Codex (guida API compaction, analisi sorgente), OpenClaw (default; override `agents.defaults.compaction.model`).
- Modello ausiliario/leggero: Hermes (`auxiliary.compression.*`), Letta (`compaction_settings.model`, default leggero per provider; modi `self_compact_*`).
- ChatGPT app: non documentato.
- «System One» per il compact = Jev (TypeSafe) che punteggia i vecchi risultati dei tool e li sostituisce con un avviso (LiteLLM `jev-compaction`, blog 18/9/2026; `fast-jev-compaction`); non scrive testo.
- Decisione dell'owner: `compaction.model` configurabile, default `main` con catena di ripiego; System One solo come filtro opzionale del digest dei tool in shadow.
