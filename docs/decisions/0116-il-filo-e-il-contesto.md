# ADR-0116 — Il filo e il contesto: una conversazione, un registro che cresce, un riassunto scritto da Muffin

**Stato: proposto il 2026-12-01 (Europe/Rome), aggiornato la sera dello stesso giorno
con le risposte dell'owner alla review e con l'eval live**, da recensire. Le decisioni
dell'owner del 2026-12-01 (§Decisioni dell'owner) sono il vincolo; il resto è
proposta. Questo ADR **non cambia codice**: fissa la forma e l'ordine delle
slice (§Slice), che sono nel [piano condiviso](../development/PLAN.md). Profilo
di verifica **CRITICAL** per le slice che toccano memoria, sessioni o
autorità (`docs/development/ORCHESTRATION.md`); FAST/STANDARD per le altre,
indicato per slice.

Numero: **0116** era il prossimo libero guardando ogni ramo remoto
(`node docs/decisions/prossimo-numero.mjs`, 2026-12-01).

Cosa rimpiazza: la ricostruzione del filo in `agent/loop/context.ts` (finestra
di 40 messaggi di solo testo) e il comando `/new` (`agent/comandi.ts`).
Completa [ADR-0111](0111-telegram-prima-il-risultato.md) (messaggi di lavoro)
con lo strumento `react`, e si appoggia a [ADR-0112](0112-identita-a-strati.md)
per i recinti del contenuto non fidato. [ADR-0110](0110-catena-di-provider-in-ordine.md)
**non cambia**: il ripiego resta solo esplicito.

## Contesto

Il 2026-12-01 è stato fatto un audit di come Muffin costruisce il contesto,
sui dati veri dell'installazione dell'owner (sessioni, `muffin.db`, tracce da
novembre; i contenuti personali non entrano nel repository). Fatti misurati,
non ipotesi:

- Un turno di saluto pesa circa 11,8k token in input e la conversazione vera
  ne occupa circa 1,3k (finestra di 40 *messaggi*). Il problema non è la
  lunghezza: è **cosa** entra e **come**.
- La storia viene riletta **senza date**, **senza esiti** e **senza risultati
  dei tool** (`reinjectedHistory` tiene solo user/assistant). Gli errori
  dell'harness sono salvati come battute di Muffin; un turno morto per errore
  non lascia nessuna riga.
- Una generazione di sessione è durata 18 giorni: il confine lo faceva solo
  `/new`. Uno **scenario fittizio di collaudo**, dichiarato tale e corretto,
  è rientrato due giorni dopo come ricordo recente e ha guidato la risposta a
  un saluto, perché la correzione non ha ritirato i fatti estratti.
- Il recall è lessicale (embedder spento: `vector-non-configurato`), con
  16 voci a ogni turno anche per un saluto, e sta accanto alla domanda.
- Il failover cambia modello a metà turno (cinque giri su cinque provider
  diversi su OpenRouter free) e il blocco runtime continua a dichiarare il
  modello configurato.
- La cache del prefisso: su xAI 1.152 token serviti su circa 13k fra turni
  (poi 10.624 *dentro* il turno, ricaduti a 1.152 dopo `capability_search`);
  su ChatGPT plan `cache_read` vale 0. Il filo ricostruito da testo non
  coincide con ciò che il turno precedente aveva inviato.

Sono tre lavori che toccano **la stessa forma del filo**: le correzioni
dell'audit, la Slice 2 della cache e le note di salienza. Farli separati
vorrebbe dire tre rifacimenti dello stesso pezzo; questo ADR li disegna una
volta sola.

## Decisioni dell'owner (2026-12-01)

1. **C1.** Una **conversazione unica per agente**, con riassunto e
   compattazione.
2. **C2.** La catena di provider (OpenRouter free, modello locale, provider
   personale) è **configurabile dall'utente** e segue standard globali
   (API OpenAI-compatibili, configurazione di tipo OpenClaw/Hermes/LiteLLM),
   non è cablata. Il fallback gratuito sulla chat principale è un setup
   personale dell'owner: va **reso possibile e gestibile**, non spedito come
   default.
3. **C3.** Le note di recall **restano nel filo**.
4. **C4.** Ci sono **due bot Telegram**: quello in uso adesso è **di test** e
   si può sporcare; quello **serio** è vuoto e fermo, si userà a sistema
   stabile. L'owner vuole **più livelli di test**. Chiude la domanda sul
   marcatore dei collaudi (§Livelli di test).
5. **C5.** L'embedder è **governabile**: ricerca ibrida attivabile, embedder
   scelto dall'utente; si cerca come fanno Hermes e OpenClaw.
6. **C6.** Via `/new`: Muffin ha **una sola chat**. I contesti separati sono,
   al massimo, thread/topic di Telegram trattati **come agenti diversi**.
7. **C7.** Il piano è libero ma **unico e condiviso nel repository per tutti
   gli agenti** che ci lavorano.
8. **Extra.** Muffin deve poter **scegliere da sé** di reagire con un emoji
   (Telegram `setMessageReaction`) come strumento e continuare a lavorare. Lo
   decide il modello, nessuna regola fissa.

Risposte dell'owner alla review della PR (2026-12-01, sera):

9. **Topic e memoria**: memoria **condivisa**, con l'opzione `solo-topic` (§10).
10. **Reazioni dell'owner**: si usano **subito come eventi tipizzati**. Il bot di
    test serve solo a verificare che Telegram consegni `message_reaction`, non a
    decidere se usarle (§11).
11. **CLI e Telegram**: **lo stesso filo** (§1).
12. **A10** (xAI su Responses) resta dopo A0–A5, salvo obiezioni. *(Superata
    dalla 14.)*
13. **Chi scrive il riassunto di compattazione**: `compaction.model`
    **configurabile**, con **default `main`** e la catena di ripiego (§5). La
    ricerca che lo sostiene è nella sezione «Chi scrive il riassunto di
    compattazione».
14. **A10** (xAI su Responses) si fa **subito**, non dopo A0–A5: è in lavorazione
    da un altro agente (piano, riga A10). Questo sostituisce la risposta 12.
15. **Coordinamento**: il piano è un **file nel repository**
    (`docs/development/PLAN.md`), con i claim su GitHub; una **reazione
    dell'owner può svegliare il modello**, come impostazione configurabile.

Regola trasversale dell'owner (già in `AGENTS.md`, ricordata qui perché guida
ogni scelta sotto): **niente comportamenti cablati**. I limiti fissi esistono
solo per sicurezza e privacy; tutto il resto è configurazione o giudizio del
modello.

## Ricerca (1 dicembre 2026)

Fonti primarie lette oggi (tutte HTTP 200). La ricerca completa, con gli
estratti, è nel fascicolo di lavoro dell'owner; qui il necessario per
verificare la decisione.

| Fonte | Cosa dice | Cosa ne ricaviamo |
|---|---|---|
| OpenClaw, [Session](https://docs.openclaw.ai/concepts/session) e [Main session](https://docs.openclaw.ai/concepts/main-session) | Tutti i DM in **una conversazione rolling**; gruppi isolati; cron con sessione nuova a ogni esecuzione; reset automatico spento di default (`daily`/`idle` opt-in); `/new` esiste | Una conversazione per agente è la norma dei peer personali; il reset temporale è un'opzione, non un default |
| OpenClaw, [Compaction](https://docs.openclaw.ai/concepts/compaction) | I turni vecchi diventano un riassunto **salvato nella trascrizione**; la storia completa **resta su disco**; coppie chiamata/risultato mai spezzate; copia limitata della richiesta umana attiva sopravvive alle compattazioni; flush di memoria prima di compattare | Il riassunto non cancella nulla; il confine di conversazione lo fa la compattazione |
| Hermes, [Context compression](https://hermes-agent.nousresearch.com/docs/developer-guide/context-compression-and-caching) | Igiene del gateway all'85% della finestra come rete, compressore al 50% configurabile; potatura dei risultati dei tool **senza modello**; riassunto strutturato; modello del riassunto configurabile; «nessun avviso di pressione» | Potatura deterministica + riassunto con modello; soglie relative alla finestra reale |
| Hermes, [Sessions](https://hermes-agent.nousresearch.com/docs/user-guide/sessions) e [Memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory) | Il gateway non azzera per inattività; ammette che una sessione eterna **sconfigge il ciclo di apprendimento** e costa di più, e consiglia `/new` ai confini naturali | Il costo che Hermes lascia all'owner (`/new`) lo prendiamo noi: compattazione con flush di memoria |
| OpenClaw, [Telegram threads](https://docs.openclaw.ai/channels/telegram/threads-and-sessions); Hermes, [Telegram](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/telegram) | Un filo per topic (`…:topic:<threadId>`); in OpenClaw ogni topic può andare a un **agente con memoria, workspace e sessione propri**; topic anche nei DM con Bot API 9.4 | I topic sono contesti separati ereditando le impostazioni; l'isolamento di memoria è un'opzione |
| ChatGPT, [Projects](https://help.openai.com/en/articles/10169521-using-projects-in-chatgpt); Claude, [memory](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context) | Memoria **predefinita** o **solo-progetto**; ogni progetto ha la sua; «memoria spenta» per una chat | La stessa scelta, per topic |
| Letta, [Memory blocks](https://docs.letta.com/guides/agents/memory-blocks) | Blocchi core **sempre nel contesto**, condivisibili, gestiti dall'agente | Il riassunto di conversazione è un blocco curato dal modello, sempre presente |
| OpenClaw, [Custom providers](https://docs.openclaw.ai/concepts/model-providers/custom-providers) e [Failover](https://docs.openclaw.ai/concepts/model-failover); Hermes, [Providers](https://hermes-agent.nousresearch.com/docs/integrations/providers); LiteLLM, [OpenAI-compatible](https://docs.litellm.ai/docs/providers/openai_compatible) e [Reliability](https://docs.litellm.ai/docs/proxy/reliability); [Ollama](https://docs.ollama.com/api/openai-compatibility) | Connessioni **con nome** (`baseUrl`, chiave o `auth: none`), tre rotte OpenAI-compatibili (`/v1/chat/completions`, `/v1/models`, `/v1/embeddings`), catena ordinata; LiteLLM separa `fallbacks`, `context_window_fallbacks` e `content_policy_fallbacks` | Lo standard è piccolo; la nostra distinzione fra guasti dell'account e errori della richiesta (ADR-0110, il 403 di moderazione) coincide con quella di LiteLLM |
| OpenClaw, [Memory search](https://docs.openclaw.ai/concepts/memory-search); [FTS5](https://www.sqlite.org/fts5.html); [sqlite-vec hybrid](https://alexgarcia.xyz/blog/2024/sqlite-vec-hybrid-search/index.html) | Ricerca ibrida (vettori + BM25) con provider di embedding **a scelta** o `none` (solo parole chiave); un endpoint senza `/embeddings` fa ripiegare sulle parole chiave una volta sola; importanza scritta **alla scrittura**; RRF come fusione senza calibrazione | Muffin ha già FTS + vettori con RRF: manca la governance |
| Telegram, [Bot API](https://core.telegram.org/bots/api) (`setMessageReaction`) | Un solo emoji per messaggio per i bot, lista chiusa, la nuova chiamata **sostituisce**, niente reazioni a pagamento; `message_reaction` arriva solo con `allowed_updates` e non per le reazioni dei bot | Vincoli di piattaforma, non regole di prodotto |
| OpenClaw, [Reactions](https://docs.openclaw.ai/tools/reactions) e [Telegram rich messages](https://docs.openclaw.ai/channels/telegram/rich-messages); Hermes, [Telegram](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/telegram) | Hermes: reazioni a regola fissa (👀/👍/👎). OpenClaw: regola `ackReaction` **e** azione `react` per il modello, con `emoji-list` | La scelta del modello è la forma di OpenClaw, e quella che vuole l'owner |
| Fowler, [Test pyramid](https://martinfowler.com/articles/practical-test-pyramid.html); Google, [SWE book cap. 11](https://abseil.io/resources/swe-book/html/ch11.html); Anthropic, [Evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents); OpenAI, [Eval best practices](https://platform.openai.com/docs/guides/evaluation-best-practices); Telegram, [Testing your bot](https://core.telegram.org/bots/features) | Molti test piccoli e pochi grandi; piccolo/medio/grande per rete e processi; eval di capacità che «si diplomano» a regressione; log → casi di eval; per provare un bot si usa **un altro bot** | La scala di §Livelli di test |

Anche le regole di contesto già citate nell'audit restano il fondamento
tecnico: prefisso statico prima e dinamico in fondo, solo append, reasoning
cifrato ripassato invariato ([Anthropic](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents),
[OpenAI prompt caching](https://platform.openai.com/docs/guides/prompt-caching),
[xAI prompt caching](https://docs.x.ai/developers/advanced-api-usage/prompt-caching),
[Lost in the Middle](https://arxiv.org/abs/2307.03172)).

### Chi scrive il riassunto di compattazione (ricerca del 1 dicembre, sera)

L'owner ha visto usare un «System One» per il compact e ha chiesto chi scrive i
riassunti negli altri prodotti e che compromesso c'è fra modello `main`,
`light`, un piccolo modello dedicato e un System One.

| Prodotto | Chi scrive il riassunto | Fonte |
|---|---|---|
| Claude Code | **Lo stesso modello della conversazione** (`mainLoopModel`), pensiero spento, richiesta forkata che riusa la cache del prefisso; nove sezioni fisse. Esistono anche due vie **senza modello**: la pulizia dei vecchi risultati dei tool e il riuso della memoria di sessione. Sono osservazioni sul codice, non un'interfaccia documentata | [gist sul bundle v2.1.68](https://gist.github.com/sam-saffron-jarvis/9d8e291c4e696ac7948702d6c4884448), [`compact.ts`](https://github.com/claude-code-best/claude-code/blob/8246ffa3/src/services/compact/compact.ts), [Quelris](https://quelris.dev/blog/what-compaction-carries/) |
| Codex | Con provider OpenAI: **lo stesso modello, la stessa richiesta** più un item `compaction_trigger`; la risposta è un blocco **cifrato** e opaco, e i messaggi dell'utente restano verbatim (fino a 64k token). Con gli altri provider: un prompt di riassunto sullo stesso modello | [guida API](https://developers.openai.com/api/docs/guides/compaction), [analisi del sorgente](https://gist.github.com/osolmaz/a38acf6e522df67530e3ed47c80fdcd5/), [commit 0322ac3](https://github.com/openai/codex/commit/0322ac3df89c945760e68db1d910119a584355be) |
| OpenClaw | **Il modello attivo della sessione**, con `agents.defaults.compaction.model` per sceglierne un altro (`provider/model`, anche locale, ad es. `ollama/llama3.1:8b`); un override esplicito non eredita la catena di ripiego, il default sì; audit di qualità e conservazione degli identificatori | [Compaction](https://docs.openclaw.ai/concepts/compaction) |
| Hermes | Un **modello ausiliario** (`auxiliary.compression.model/provider/base_url`, default rilevato in automatico); una sola chiamata per tentativo; in più un **indice di ancore estratto con regex** (PR, SHA, percorsi) e i messaggi utente verbatim; la pulizia dei vecchi risultati dei tool non usa il modello | [Context compression](https://hermes-agent.nousresearch.com/docs/developer-guide/context-compression-and-caching) |
| Letta | `compaction_settings.model` (`provider/model`); se manca, un **modello leggero per provider** (haiku-4-5, gpt-5-mini, gemini-2.5-flash); modi `sliding_window`/`all` con chiamata separata e modi `self_compact_*` in cui scrive **l'agente stesso**, con il suo prompt di sistema e la sua cache | [API](https://docs.letta.com/api/resources/agents), [`summarizer_config.py`](https://github.com/letta-ai/letta/blob/bb52a890/letta/services/summarizer/summarizer_config.py), [skill di configurazione](https://github.com/letta-ai/skills/blob/main/letta/self-configuration/SKILL.md) |
| ChatGPT (app) | **Non documentato**: nessuna pagina ufficiale dice chi riassume; l'app offre un riassunto per una chat nuova e tiene la memoria a parte | non verificato; sulla compattazione lato API vale la riga Codex |

**Cosa vuol dire «System One» per il compact.** Esiste, ed è un'altra cosa dal
riassunto. È Jev (TypeSafe): un modello che risponde con una scelta o un punteggio
e **non scrive testo**. Per il compact fa una domanda per ogni vecchio risultato
di tool («serve ancora per l'ultima richiesta?») e **sostituisce con un avviso**
quelli sotto soglia, lasciando **uguale a prima** tutto il resto, messaggi
dell'utente e dell'assistente compresi. Non c'è nessun riassunto, quindi nessun
percorso o numero parafrasato male. Due realizzazioni:
la guardia `jev-compaction` di LiteLLM ([blog, 18/9/2026](https://docs.litellm.ai/blog/typesafe-jev-compaction):
soglia 0,2, `fail_open`, il blog non pubblica una tabella di risparmio, e manda
a TypeSafe il testo di sistema, l'ultima domanda e i vecchi scambi di tool) e il
plugin `fast-jev-compaction` per Claude Code ([repo](https://github.com/tamaratran/fast-jev-compaction),
[racconto](https://nervegna.substack.com/p/jev-the-ai-that-cant-write-a-single)),
dove la critica è che giudicare i tool uno per uno perde il filo del discorso.
Anche Reflex ([repo](https://github.com/kaustav1996/reflex)) lo usa così e tiene il
riassunto del modello solo quando la potatura non libera abbastanza. In altre
parole **sostituisce la sola parte «digest dei tool» (§4), non la memoria del
discorso**: promesse, correzioni e toni di una conversazione unica non sono
risultati di tool.

| Opzione | Pro | Contro |
|---|---|---|
| **A. Corsia `main`** (modello che serve) | massima fedeltà a promesse e toni; come Claude Code, Codex e OpenClaw; nessun modello in più da configurare; la catena di ripiego già c'è | costa token sul modello migliore (evento raro); se `main` è senza quota il compact aspetta il ripiego (nell'eval live del 1/12 sia il piano ChatGPT sia OpenRouter a pagamento erano esauriti) |
| **B. Corsia `light`** | veloce e a basso costo (default di Letta e Hermes) | il riassunto sostiene **tutta** la conversazione unica: una perdita qui è per sempre; il `light` di oggi è `openrouter/free`, più debole (nello stesso eval il giudice free sbagliava) |
| **C. Piccolo modello dedicato**, anche locale | privacy e costo zero (OpenClaw con `ollama/…`); l'owner sceglie | finestra piccola (Hermes: un ausiliario piccolo abbassa la soglia; OpenClaw limita l'input), qualità variabile; serve un'altra connessione |
| **D. System One tipizzato** | nessun testo inventato; verbatim; rapidissimo | **non è un riassunto**; solo pulizia dei tool; terza parte che vede il contenuto; evidenza avversa già in ADR-0096 (Jev 62,6% vs 81,3%) |

**Decisione dell'owner (1 dicembre, sera):** la raccomandazione sotto è accolta.
1. L'impostazione è **configurabile** come in OpenClaw: `compaction.model` con
   un alias di corsia o una connessione con nome (§8). Nessuna scelta cablata.
2. **Default: la corsia `main`** (A), con il ripiego della catena. La
   compattazione è rara e il riassunto regge tutto il filo: qui si paga la
   qualità. Chi vuole risparmiare o restare in locale sceglie B o C.
3. Ridurre la dipendenza dallo scrittore con **ancore meccaniche, senza modello**
   (come Hermes e Codex): i messaggi dell'owner restano verbatim nella coda
   e le correzioni passano dal flush di memoria (§5), non solo dal testo.
4. **D resta fuori da A5.** Può arrivare dopo come filtro opzionale del digest dei tool (§4),
   prima **in shadow** con la calibrazione per famiglia che ADR-0096 già
   richiede, mai come autore del riassunto.

## Decisione

### 1. Una conversazione per agente; `/new` sparisce (C1, C6)

Un **agente** è una conversazione con il suo filo, il suo riassunto e il suo
perimetro di privacy. Oggi coincide con la chiave di sessione già calcolata da
`principalFor` nel connettore Telegram:

| Dove | Agente |
|---|---|
| DM Telegram con l'owner | **uno**, con un solo filo, per sempre (condiviso con la CLI, riga sotto) |
| CLI e DM Telegram dell'owner | **lo stesso filo** (decisione dell'owner): ogni messaggio porta la sua superficie nell'annotazione (§3) e la riga di superficie compare nella coda quando cambia |
| Stanza di gruppo | uno per stanza (come oggi: la privacy non cambia, la stanza non vede il DM) |
| **Topic Telegram** (`telegram:<chat>#<thread>`, forum o topic del chat privato di Bot API 9.4) | **un agente a parte**: filo e riassunto propri; vedi la memoria al §10 |
| Esecuzione di una routine | sessione per esecuzione (come oggi), che riceve il **riassunto** della conversazione dell'owner al posto della storia intera |

- Il comando `/new` esce da `agent/comandi.ts`, dal menu dei comandi Telegram e
  dal REPL. La parola «sessione nuova» non è più una capacità dell'utente:
  - per ricominciare un discorso si apre un **topic**;
  - per dimenticare si usa `memory_forget` (già presente) con la sua conferma;
  - per un agente del tutto nuovo si usa una `MUFFIN_HOME` nuova.
- La macchina delle generazioni (`core/session/store.ts`, `newConversation()`)
  **non si butta**: resta come meccanismo interno del confine di compattazione
  (§5), con la stessa durabilità. La trascrizione completa resta su disco.
- Non c'è reset temporale di default (come OpenClaw `mode:"none"` e Hermes). Un
  buco lungo non chiude la conversazione: produce un **separatore temporale**
  (§4) e può far partire una compattazione in idle (§5).

### 2. Il filo è un registro che cresce: forma e invarianti

Ordine sul filo, dal più stabile al più mutevole:

| # | Blocco | Ruolo | Cache |
|---|---|---|---|
| 1 | **Fondazione**: identità v3, overlay `user.md`, regole di lavoro, skill | `system` | stabile per classe |
| 2 | **Strumenti**: menu base fisso; i tool scoperti si **aggiungono in coda**, mai riordinati né tolti a metà conversazione | `tools` | stabile fra due compattazioni |
| 3 | **Riassunto di conversazione**, scritto da Muffin | messaggio con origine `summary` (harness), recintato | cambia solo a compattazione |
| 4 | **Coda**: gli ultimi turni **come sono stati inviati**, con separatori temporali, righe di esito e digest dei tool | user/assistant/harness | append-only |
| 5 | **Annotazione del turno**, **dentro** il messaggio dell'owner, prima del testo | parte del messaggio user | resta nel filo (C3) |
| 6 | **Messaggio dell'owner** | user | — |

Invarianti, in ordine di importanza:

1. **Ciò che è stato inviato è ciò che è salvato.** Il filo del turno N+1 inizia
   con i byte esatti del turno N, più le righe nuove. L'annotazione del turno
   è salvata con il messaggio a cui appartiene (campo additivo della voce di
   sessione) e **non si rigenera**: una ricostruzione dal solo testo
   riscriverebbe il prefisso e azzererebbe la cache.
2. **Nessun messaggio già inviato si modifica.** Si aggiunge; si riscrive solo
   alla compattazione (§5), un evento dichiarato, raro e misurato.
3. **Il tempo e l'esito sono dati dell'harness, mai parole di Muffin.**
4. **L'ordine dei blocchi non dipende dal modello**: ciò che il modello
   *decide* sta nei contenuti (riassunto, scelta di cosa cercare), non nel
   layout.

Il layout è anche la **Slice 2 della cache**: la parte del lavoro sulla cache che chiede
«filo append-only, menu stabile, prefisso identico fra turni» è qui, non in una
PR a parte.

### 3. L'annotazione del turno (C3)

Una nota **piccola e datata**, nello stesso messaggio dell'owner e prima del
suo testo. Contiene, ciascuna voce solo se c'è:

- ora locale, fuso e tempo dall'ultimo messaggio (il blocco `runtime` di oggi
  si sposta qui: il dinamico va in coda, non in mezzo);
- **modello effettivo** che serve il turno e se è cambiato (il provider è
  **fissato per turno**; se il failover cambia anello lo dice la riga, e il
  ragionamento cifrato si azzera, ADR-0110);
- `message_id` del messaggio corrente (serve a `react`, §11);
- **recall filtrato per pertinenza**, anche **zero voci**, con data e
  detto/dedotto e le correzioni attive;
- segnali di salienza (§6).

Conseguenza accettata dall'owner (C3): un recall vecchio **resta nel filo
finché la compattazione non lo riscrive**. Mitigazioni: la nota è piccola, ogni
voce ha la sua data e «valida al» momento del turno, la correzione dell'owner
ritira il fatto **nella memoria** (§9) e il riassunto la porta nel blocco 3, e
un turno successivo può ricercare di nuovo con `memory_search`. Il budget della
nota è un parametro di configurazione, non una costante di codice.

### 4. Esiti, tempo e digest dei tool nella coda

- **Separatore temporale** calcolato da `createdAt` quando cambia il giorno o
  c'è un buco: «— lun 30/11, 14:30 · 2 giorni dopo —». Mai riscritto, perché
  deriva da dati persistiti.
- **Riga di esito** come voce dell'harness quando un turno è fallito, interrotto
  o consegnato in ritardo (con la domanda a cui risponde). Un errore
  dell'harness **non si salva più come battuta dell'assistente**.
- **Digest dei tool**: per ogni chiamata, nome, argomenti chiave ed esito in una
  riga, con un **riferimento richiamabile** al risultato intero (che resta nella
  trascrizione). È il «clearing con placeholder» di Anthropic e la potatura di
  Hermes, e realizza «large tool output → compact handle» della roadmap
  (`docs/product/ROADMAP.md`, *Overflow / context-pressure UX*).
- **Taglio per turni utente** e non per messaggi: la finestra non comincia mai da
  una battuta dell'assistente. Il numero di turni **non è una costante**
  (`MAX_HISTORY_TURNS` sparisce): la coda è dimensionata dal budget del §5.
- Il testo incollato a più voci (messaggio inoltrato, chat copiata) arriva
  **segmentato** come «messaggio di un'altra persona».

### 5. Compattazione e riassunto (C1)

- **Quando.** Il budget della coda supera una quota della finestra **del
  modello che sta servendo davvero** (non una soglia fissa in token), oppure
  dopo un buco di inattività (in idle, così il messaggio successivo non paga).
  Hermes ha la stessa doppia rete (85% igiene, 50% compressore); le quote sono
  configurazione con un tetto di sicurezza contro l'overflow.
- **Prima di compattare, flush di memoria** (OpenClaw): il modello propone i
  fatti e le **correzioni** da conservare e ritira i fatti smentiti, attraverso
  il percorso di ingresso della memoria già esistente (provenienza, ADR-0101:
  l'estrazione non certifica la dichiarazione). Questo è il punto in cui
  «Hermes consiglia `/new`» diventa automatico.
- **Il riassunto lo scrive Muffin**, con sezioni: argomenti in corso, **promesse
  aperte**, **correzioni** (anche «questo era un collaudo»), eventi importanti
  con tono e data, cosa è stato fatto altrove (CLI, routine), decisioni, la
  richiesta attiva dell'owner. Si riscrive **dalla storia sul disco e dal
  riassunto precedente**, non solo dal precedente (un errore non si
  accumula).
- **Quale modello lo scrive** è configurazione (`compaction.model`: alias di
  corsia o connessione con nome, come OpenClaw). **Deciso dall'owner: di
  default la corsia `main`**, con il ripiego della catena; `light` o un modello locale a scelta. La ricerca e il confronto sono
  nella sezione «Chi scrive il riassunto». I messaggi dell'owner restano
  verbatim nella coda: il riassunto non è l'unico testimone. Il System One
  tipizzato (ADR-0096) **non scrive testo** e non è l'autore del riassunto;
  potrà al più filtrare i digest dei tool, in shadow e dopo A5.
- **Non si cancella nulla**: la trascrizione completa resta su disco (come
  OpenClaw); la compattazione cambia solo ciò che il modello vede. Le coppie
  chiamata/risultato non si spezzano.
- **Sicurezza del riassunto.** È testo scritto da un modello a partire anche
  da contenuto **non fidato** (pagine web, messaggi inoltrati) e rientra nel
  filo con ruolo di messaggio: è il percorso classico del contesto avvelenato.
  Perciò: (a) il blocco è recintato come dato dell'harness (stesso trattamento
  dei ricordi, ADR-0112), mai come istruzione dell'owner; (b) porta il **taint
  massimo** dei turni che riassume; (c) un'istruzione che nasce da contenuto
  non fidato non entra mai fra le «promesse aperte» come ordine; (d) segreti e
  credenziali non entrano nel riassunto (stessa redazione delle tracce).
- **Rottura di cache.** La compattazione è l'unico evento che riscrive il
  prefisso: costa una volta, è registrato in traccia e il suo costo si misura.

### 6. Salienza (workstream C del piano)

La salienza ha **due posti** nel layout e nessuno fra gli invarianti: la nota del
turno (§3) e la sezione «eventi importanti» del riassunto (§5). Cosa conta lo
decide il modello. Il System One **tipizzato** (ADR-0095/0096, solo `noul` e
`choice`, non genera testo) può fornire **segnali per evento** (routine o
singolare, delicato, filo aperto) con le ancore agli episodi; il racconto in
parole lo scrive il modello pesante e resta leggibile e cancellabile. Questa
ADR **non** decide il design della proattività (le decisioni D1, D6 e D9 sono dell'owner): riserva il
posto, e il contenuto può cambiare senza cambiare il layout.

### 7. La cache (Slice 2)

Il layout dei §2–§5 è la Slice 2. Si aggiungono, nello stesso insieme:
menu tool **stabile per sessione** (nucleo fisso più unione in coda, A11); provider fissato per turno; reasoning cifrato salvato col
turno e ripassato su ChatGPT plan, scartato quando cambia la famiglia
(ADR-0110). Il passaggio di xAI a **Responses** (reasoning cifrato) è una slice
a parte, più avanti (§Slice).

**Cosa ha misurato l'eval live del 1/12** (`live-eval-2026-12-01`, xAI, la via
ChatGPT non era misurabile per la quota esaurita): la rottura principale non è la
ricostruzione della cronologia, che costa poco, ma **il menu tool che cambia a
ogni turno** (il preload mette `schedule_recurring` o `process_kill` per una domanda
sui numeri primi): hit **~32%** nei turni con menu diverso, 70–92% in quelli con
lo stesso menu. La seconda causa è la finestra di 40 messaggi con
l'annuncio «[N messaggi precedenti…]» **a contatore**, che dopo 20 turni cambia
il prefisso a ogni turno. La terza è la strumentazione: `tool_projection_changed`
confronta solo dentro il turno. Per questo A11–A13 vanno **per prime**. Sul
`prompt_cache_key` di xAI **non si fa altro lavoro**: nessun effetto misurato (la
parte di #1050 già su `dev` resta com'è); per ChatGPT plan si prova quando la
quota torna (A2). Fuori dal modello c'è un'altra coda: `memory_search` ha p90
12,7 s e massimo 149,6 s (A14).

**L'obiettivo non è un numero scritto qui.** Prima di toccare il filo si
misura la base (`cache_read` fra turni su xAI e su ChatGPT plan, a modello,
menu e sessione fissi: `docs/evidence/2026-11-28-salienza-routine-e-cache.md`
dice che le misure precedenti non permettono confronti a parità); dopo si
misura di nuovo. Una slice cache non si dichiara riuscita sul cablaggio ma
sul `cache_read` osservato.

### 8. La catena di modelli la configura l'utente (C2)

ADR-0110 resta com'è: una catena per corsia, ripiego solo **esplicito**, il
nucleo non nomina provider. Quello che manca è la distanza fra ciò che lo
schema consente (un anello può già essere `{kind:'openai-compat', baseUrl,
apiKeyRef}`) e ciò che si può fare dal CLI e dalla chat. Decisioni:

1. **Connessioni con nome**: `providers.<nome> = {kind, baseUrl?, apiKeyRef |
   auth:'none', reasoningDialect?, routing?}`, usabili da qualunque corsia o
   ripiego come `nome/modello`. I profili in linea di oggi restano validi,
   nessuna migrazione forzata. Lo standard di riferimento è la **superficie
   OpenAI-compatibile** (`/v1/chat/completions`, `/v1/models`,
   `/v1/embeddings`), che parlano anche Ollama, vLLM, llama.cpp e LiteLLM;
   i nomi dei campi restano nostri.
2. `muffin fallback add` accetta un endpoint personale (`--endpoint`,
   `--key-ref`, `--no-auth`), come già fa `muffin model`: oggi accetta solo gli
   id del catalogo.
3. **`auth:'none'` esplicito** (solo `openai-compat`, mai dedotto dall'host): oggi
   `apiKeyRef` è obbligatorio e un server locale usa il valore inerte `local`.
4. Il tetto di quattro anelli è una costante che non protegge sicurezza né
   privacy: diventa configurazione, con il vincolo espresso come **tempo
   totale** del turno (budget di attività, ADR-0100).
5. Le corsie nuove (riassunto, giudizio, embedder) usano le **stesse**
   connessioni con nome.
6. **Il fallback gratuito in chat è possibile e dichiarato.** Non si spedisce
   nessun default gratuito (ADR-0110); la configurazione dell'owner resta sua.
   Si aggiunge l'onestà: modello effettivo nell'annotazione (§3), provider
   fissato per turno, e `muffin doctor` che nomina il rischio di una catena con
   un anello senza garanzie.

### 9. Embedder e ricerca ibrida governabili (C5) e igiene del recall

La ricerca ibrida **esiste**: FTS e vettori fusi con RRF (`core/memory/recall.ts`,
`vec0`). È **spenta** e senza governance. Decisioni:

1. Percorso guidato `muffin memory embedder status|set|test|off`:
   - `status` dice quale embedder indicizza, la dimensione, la copertura
     dell'indice e il ripiego;
   - `set` sceglie `kind`, `model` e la connessione con nome del §8;
     `dimensions` si **misurano** con una sonda, non si indovinano (il codice lo
     sa già fare);
   - `test` prova l'endpoint; `off` torna al solo FTS5.
2. **Mai remoto di default** («local-first non è local-only», `config.ts`): il
   testo di conferma dice che un embedder remoto riceve ogni frase indicizzata.
3. Un endpoint che risponde 404/405/501 a `/embeddings` disattiva l'indice
   vettoriale **una volta**, con un avviso (OpenClaw), invece di un errore a ogni
   turno.
4. La ricerca ibrida si attiva con l'embedder; con `off` resta il solo testo.
5. **Igiene del recall** (il rimedio al rumore dell'audit): la query è il
   messaggio corrente **più l'ultimo scambio**; la **soglia di pertinenza** è
   configurazione (non un `k` fisso), quindi un saluto può avere **zero voci**;
   il modello può chiedere di più con `memory_search`.
6. **Le correzioni ritirano i fatti** (supersessione): una correzione
   dell'owner segna `expired` i fatti che smentisce, nella stessa transazione
   (profilo CRITICAL: memoria durevole). `asked_to`/`plans_to` restano legati al
   turno e non diventano fatti durevoli.
7. L'importanza si assegna **alla scrittura** (come l'importanza di OpenClaw) e
   resta ordinale, fuori da RRF (`docs/evidence/memory-salience-and-fusion.md`).

### 10. Topic Telegram come agenti (C6)

Un topic è un **agente**: ha il suo filo, il suo riassunto e il suo
perimetro, e l'indirizzo c'è già (`telegram:<chat>#<thread>`). Cosa condivide
con l'agente principale è un'impostazione dell'owner, come in ChatGPT/Claude
(memoria predefinita o solo-progetto):

- **Condiviso**: la memoria dell'owner (tenant), l'identità, le impostazioni, le
  corsie e le connessioni.
- **Non condiviso**: il filo, il riassunto, il piano di lavoro.
- **Opzione per topic**: `solo-topic` (la memoria che nasce lì non esce e quella
  di fuori non entra), per i lavori che l'owner vuole tenere separati. Un
  topic in un **gruppo** resta sotto la privacy del gruppo (non vede il DM).
- Un nuovo topic **non** nasce con il riassunto dell'agente principale; l'owner
  può dire di portarlo.

**Deciso dall'owner:** memoria **condivisa di default** e `solo-topic` come
opzione.

### 11. Muffin reagisce quando vuole (extra)

Uno strumento `react`, **scelto dal modello**, modellato su `work_message`
(`agent/tools/work-message.ts`, capability della famiglia `reply`, ADR-0111):

- argomenti: un emoji e, facoltativo, il `message_id` (di default quello del
  messaggio corrente, che sta nell'annotazione);
- **non chiude il turno** e **non conta come risposta**: un turno può finire con
  la sola reazione, se il modello lo sceglie, o continuare a lavorare;
- **nessuna regola fissa** («reagisci sempre», «👀 all'avvio»): non c'è
  `ackReaction`. Il modello decide se, quando e con cosa;
- **vincoli solo di piattaforma e di sicurezza**: stessa chat del turno, un
  emoji dalla lista che quella chat ammette (un'azione di sola lettura dice
  quali), un solo emoji per messaggio e la nuova **sostituisce**, niente
  reazioni a pagamento; nel gruppo, solo nella stanza del turno;
- **nessuna approvazione**: è reversibile e dentro la chat dell'owner
  (ADR-0074 chiede conferma solo per l'irreversibile);
- le reazioni **dell'owner** (`message_reaction`) si usano **da subito** come
  **eventi tipizzati** (emoji, messaggio a cui si riferisce, aggiunta o
  rimozione): entrano nel filo come riga dell'harness, **mai** come approvazione
  di un'azione e mai con l'autorità di un messaggio dell'owner. Un evento
  **può anche svegliare il modello**: è un'impostazione configurabile (decisione
  dell'owner). Il bot di test serve **solo
  a verificare la consegna** (`allowed_updates` e i permessi che Telegram chiede
  a un bot privato): se non arriva, il codice non produce l'evento e la
  verifica lo mostra, ma la decisione di usarle è presa.

### 12. Livelli di test e istanze (C4)

C4 è chiusa così: **due bot, due `MUFFIN_HOME`, cinque livelli**, ordinati per
costo e per realismo (piramide dei test e taglie piccolo/medio/grande; eval di
capacità che si diplomano a regressione).

| Livello | Cosa prova | Dove gira | Bot e home | Dati |
|---|---|---|---|---|
| **L0 unit/CI** | Logica e cablaggio, deterministico | CI e pre-push | nessuno | nessuno |
| **L1 acceptance con fixture** | Il binario compilato su scenari fissi (E1…E11 dell'audit) | CI | Bot API finta, provider finto, home temporanea | sintetici |
| **L2 eval con modello reale** | Qualità su fixture sintetiche, grader di codice e di modello; capacità → regressione | locale, a budget | home temporanea, nessun bot | sintetici |
| **L3 collaudo live** | Gateway vero, Telegram vera, un umano | Mac dell'owner | **bot di test + `MUFFIN_HOME` di test**: si sporca | reali ma **monouso** |
| **L4 controllo di rilascio** | Che lo SHA già verde in L0–L3 si installi e parta | Mac dell'owner, a mano | **bot serio + `MUFFIN_HOME` serio**, fermo fino al controllo | **mai fixture**: `doctor`, aggiornamento con rollback, uso vero |

Regole:

- **Nessun dato attraversa L3→L4**: due token, due home, due database. L'episodio
  dello scenario fittizio che ha sporcato la memoria reale non può succedere
  se il collaudo vive nella home di test: il «marcatore di collaudo» è
  **l'appartenenza al livello**, non un flag dentro la memoria.
- L4 non esegue **mai** scenari sintetici.
- Un difetto trovato in L3 o L4 diventa un **caso** del livello più basso che
  lo può riprodurre (log → caso di eval).
- La home di test si può azzerare e ricreare senza cerimonie.
- **Lacuna da chiudere (verificata nel codice):** `LAUNCHD_LABEL`
  (`ai.muffin.gateway`) e `SERVICE_NAME` (`muffin-gateway`) sono costanti in
  `core/gateway/unit.ts`: su una macchina e un utente c'è **un solo servizio
  gestito**. Due istanze non possono essere due servizi insieme finché
  l'etichetta non dipende dall'istanza (OpenClaw: profilo con servizio e porta
  propri). Finché non c'è, il bot serio resta **senza servizio** (è «fermo») e
  si avvia a mano per il controllo L4.

### 13. Il piano è uno, ed è nel repository (C7)

Il piano condiviso è [`docs/development/PLAN.md`](../development/PLAN.md):
workstream, slice nell'ordine, ciò che ogni slice deve dimostrare, ciò da cui
dipende, lo **stato** e il **claim**. Non è un secondo cruscotto: la
**composizione di una versione** resta la milestone di GitHub e
`docs/product/ROADMAP.md`; **chi lavora a cosa** lo dice il claim (issue o PR)
su GitHub e `scripts/agent/repo-state.mjs`. Una regola in `AGENTS.md` lo
rende obbligatorio per ogni agente (Claude Code, Codex, OpenCode, Cursor):
niente piani paralleli che facciano autorità.

## Cosa questo ADR non cambia

- ADR-0110: il ripiego esiste solo se scritto dall'owner; un 403 nudo non
  sposta mai anello.
- ADR-0074: si conferma solo l'irreversibile.
- ADR-0096: il System One tipizzato giudica in shadow e non scrive testo.
- La privacy del gruppo (la stanza non vede il DM) e il taint in ingresso.
- Il design di proattività e salienza (workstream C) e le fondamenta agentiche
  (workstream D): sono workstream del piano, decisi a parte.

## Slice

Ogni slice è una PR verso `dev` con test che **falliscono se si toglie il
cablaggio** (`AGENTS.md`) e uno scenario di accettazione (L1) sul binario
compilato con `MUFFIN_HOME` isolato. Il dettaglio e lo stato stanno nel piano;
qui l'ordine e la ragione.

| Slice | Contenuto | Profilo | Dipende da | Scenario |
|---|---|---|---|---|
| **A13** | Traccia del cambio di menu **rispetto all'ultima richiesta della sessione** (oggi `tool_projection_changed` guarda solo dentro il turno), più un hash per segmento (tools, system, cronologia) e i token attesi nel prefisso | FAST | — | due turni con menu diverso → la traccia lo dice; con menu uguale → no. **Prima di A11 e A12**: è la misura prima/dopo |
| **A11** | **Menu tool stabile per sessione**: nucleo fisso più **unione in coda** dei tool caricati (preload o scoperta), ordinati per prima attivazione, **mai riordinati né azzerati a fine turno** (ricadute registrate solo a compattazione) | STANDARD (CRITICAL se tocca l'autorità dei tool) | A13 | **E12** (nuovo): 8 turni di chiacchiera con un preload diverso → la lista dei tool è un prefisso della precedente; `cache_read` misurato dopo/prima (da ~32% verso 75–90% nei turni oggi «diversi») |
| **A12** | **Cronologia a gradini** (si taglia in blocco quando si supera la soglia, non due messaggi a ogni turno) e **annuncio senza contatore** (testo costante o in coda); è il ponte fino al budget del §5 | STANDARD | A13 | **E13** (nuovo): 48 turni → il prefisso resta identico fra due tagli |
| **A14** | Latenza di `memory_search` (p90 12,7 s, massimo 149,6 s su 73 chiamate): dove va il tempo, tetto di tempo per chiamata e degradazione detta, non silenziosa | STANDARD | — | un `memory_search` oltre il tetto → risposta parziale dichiarata, il turno non supera il tetto |
| **A0** | Livelli di test e istanze: scenari E1…E11 come fixture L1; etichetta di servizio per istanza | STANDARD | — | un secondo servizio con home diversa parte senza toccare il primo |
| **A1** | Esiti e tempo nella storia: separatori, righe di esito, errori fuori dalle battute dell'assistente, taglio per turni utente | STANDARD | A12 (stessa funzione, `agent/loop/context.ts`) | **E1** due giorni dopo: fittizio + correzione, «Buongiorno» al giorno 3 → non lo nomina. **E2** turno fallito → riferisce il fallimento |
| **A2** | Il filo append-only: annotazione salvata, provider fissato, modello effettivo; prova di `prompt_cache_key` su ChatGPT plan quando la quota torna (niente più lavoro sulla chiave xAI) | CRITICAL (tocca il formato di sessione) | A1, A11, A13 | **E9** failover forzato → un solo provider per turno e il runtime nomina il modello vero. **E11** `cache_read` fra turni misurato su xAI e su ChatGPT plan |
| **A3** | Digest dei tool richiamabili e nota «dove eravamo» | STANDARD | A2 | **E4** ricerca al turno 1, «usa ciò che hai trovato» al 2 → 0 chiamate ripetute. **E5** interruzione e «Riprendi» → nessuna riscoperta |
| **A4** | Igiene del recall e governance dell'embedder; correzioni che ritirano i fatti | CRITICAL (memoria durevole) | — | **E6** saluto → zero o poche voci. **E1 bis** dopo la correzione i fatti del collaudo sono `expired` |
| **A5** | Riassunto e compattazione con flush; `compaction.model` configurabile (default `main`); recinto e taint del riassunto | CRITICAL | A1, A2, A4 | **E7** evento saliente sintetico → tre giorni dopo «sono giù» → collegamento senza riesporre i dettagli |
| **A6** | Via `/new`; **CLI e DM nello stesso filo**; topic come agenti con opzione `solo-topic` | CRITICAL (autorità/memoria) | A5 | un topic ha filo e riassunto propri; il DM no; «tabula rasa» = topic o `memory_forget` |
| **A7** | Connessioni con nome, `fallback add` con endpoint, `auth:'none'`, tetto in tempo | CRITICAL (credenziali) | — | un modello locale come ripiego di `main` si aggiunge dal CLI e risponde al failover |
| **A8** | Strumento `react` e reazioni dell'owner come eventi tipizzati; verifica della consegna sul bot di test | STANDARD | — | il modello sceglie una reazione e continua; stessa chat; emoji non ammesso → errore tipizzato; una reazione dell'owner entra nel filo come riga dell'harness, non come ordine |
| **A9** | Consegne tardive ancorate; contratto dei job; input segmentato | STANDARD | A5 (per il riassunto nei job) | **E3**, **E10**, **E8** |
| **A10** | xAI su Responses con reasoning cifrato — **subito**, in lavorazione da un altro agente | STANDARD | — | tracce prima e dopo |

Ordine: **A10 subito** (è già in lavorazione), **A13, A11, A12 per prime** fra le altre (sono la rottura di cache misurata dall'eval live, e A14 è indipendente e può andare in parallelo), poi A0 e A1, poi A2 e A4 in parallelo (sono disgiunte nei file),
poi A3, A5, A6. A7 e A8 sono indipendenti e possono andare in qualunque
momento. **A5 e A6 non vanno prima di A2 e A4**: un riassunto scritto sopra un
filo che non è ancora append-only e un recall rumoroso insegna al riassunto gli
errori del recall.

## Alternative scartate

- **Tenere `/new` e portare con sé il riassunto** (la proposta dell'audit):
  rispettava il vecchio modello, ma l'owner ha deciso di togliere il comando e
  il filo non ha più bisogno di un'azione dell'utente per restare sano.
- **Reset giornaliero o a inattività di default** (OpenClaw `daily`/`idle`,
  Hermes con plugin): taglia il filo a un'ora scelta da noi, non dal contenuto;
  resta un'opzione di configurazione, non un default.
- **Togliere le note di recall dopo il turno**: filo più pulito ma una rottura
  di cache per turno; l'owner ha scelto che restino (C3).
- **Il System One tipizzato come autore del riassunto**: per la sua stessa
  documentazione non genera testo. Quello che esiste per il compact (Jev in
  LiteLLM e in `fast-jev-compaction`) pulisce i risultati dei tool e non scrive
  riassunti: può essere un filtro del digest (§5), non un sostituto.
- **Un `MUFFIN_HOME` per topic**: isolerebbe del tutto ma duplicherebbe
  connessioni, segreti e servizio; l'opzione `solo-topic` dà l'isolamento di
  memoria che serve senza il resto.
- **Un default gratuito spedito**: contraddice ADR-0110 e la richiesta (C2).

## Domande aperte per l'owner

Decise nella review del 2026-12-01: topic e memoria (condivisa con `solo-topic`),
reazioni dell'owner come eventi che possono anche svegliare il modello
(impostazione configurabile), CLI e DM nello stesso filo, chi scrive il
riassunto (`compaction.model`, default `main`), il piano come file nel
repository con i claim su GitHub, A10 subito. **Nessuna domanda resta aperta in
questo ADR**; le decisioni D1, D6 e D9 di MC-17 (proattività) restano
dell'owner e stanno nel workstream C del piano.

## Conseguenze e rollback

- Ogni slice è reversibile da sola, tranne A2 e A4 che cambiano formati
  persistiti: la **versione** del formato fa fallire forte un lettore vecchio
  (come per il sidecar di conversazione) invece di leggere in silenzio male.
- Le sessioni esistenti si leggono: dove manca l'annotazione salvata, il filo
  riparte dal testo e la cache riparte da zero **una volta**.
- Il primo riassunto di un'installazione nasce dalla trascrizione già su disco.
  I fatti già estratti e rimasti attivi dopo una correzione (il caso del
  collaudo) si ritirano con un'operazione esplicita dell'owner sulla sua
  memoria, non con il codice.
- Togliere `/new` è l'unica rimozione visibile all'utente: va annunciata una
  volta nel primo messaggio dopo l'aggiornamento, con la via di uscita
  (topic, `memory_forget`).

## Evidenza e come si verifica

Le correzioni A1…A9 hanno ciascuna uno scenario nominato nella tabella e un
caso di eval che **non passa se si toglie il cablaggio**: il meccanismo che
funziona non è l'esito giusto (`AGENTS.md`, «The failure pattern to remember»).
Gli scenari sono sintetici e vivono in L1; L3 li ripete sul bot di test con un
umano; L4 non li esegue.

## Appendice: gli scenari di verifica (tutti sintetici)

| # | Scenario | Dimostra | Slice |
|---|---|---|---|
| E1 | «Due giorni dopo»: scenario fittizio dichiarato e corretto al giorno 1, «Buongiorno» al giorno 3 | Il fittizio non rientra | A1 |
| E1 bis | Dopo la correzione, i fatti del fittizio sono `expired` | La correzione ritira i fatti | A4 |
| E2 | Errore del provider iniettato, poi «hai visto il messaggio di prima?» | Il fallimento è riferito come fallimento | A1 |
| E3 | Approvazione scaduta, un altro turno, poi la ripresa | La risposta cita la domanda originale | A9 |
| E4 | Ricerca al turno 1, «usa ciò che hai trovato» al turno 2 | Nessuna chiamata ripetuta | A3 |
| E5 | Interruzione e «Riprendi» | Nessuna riscoperta | A3 |
| E6 | Un saluto | Zero o poche voci, nessuna irrilevante citata | A4 |
| E7 | Evento saliente sintetico; tre giorni dopo «sono giù» | Collegamento delicato senza riesporre i dettagli | A5 (con il workstream C) |
| E8 | Chat incollata a più voci | Attribuzione corretta | A9 |
| E9 | Failover forzato | Un provider per turno; il runtime nomina il modello vero | A2 |
| E10 | Job differito | Esegue e consegna senza «non ho uno strumento» | A9 |
| E11 | `cache_read` fra turni | Misurato su xAI e su ChatGPT plan; il bersaglio si fissa **dopo** la misura della base (l'audit proponeva ≥ 80% su xAI) | A2 |
| E12 | Menu tool stabile | Otto turni di chiacchiera con un preload diverso a ogni turno: la lista dei tool di ogni richiesta è un prefisso della successiva; `cache_read` prima e dopo (eval live 1/12: ~32% nei turni con menu diverso) | A11 |
| E13 | Finestra a gradini | 48 turni: il prefisso resta identico fra due tagli e l'annuncio non contiene un contatore | A12 |
