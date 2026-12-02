# Audit latenza Muffin — 27 novembre 2026 (Europe/Rome)

**Repo:** `muffin-project/muffin-agent` `dev` `01678d10d50c00e861ba10713cb78580ea744842`  
**Metodo:** verifica dei path nel codice (non ipotesi). I numeri di traccia (`67–134 ms`, `cache_read_tokens` `1.152 / 10.892`, `10.624 → 1.152` dopo `capability_search`, `2.93+2.96+2.92 s`, `reasoning_tokens` / `reasoning_constraint_degraded`) sono quelli misurati sul Mac dell'owner in `2026-11-27.jsonl`. Quel file non è su questa macchina; il codice è stato letto per spiegare *perché* quei numeri escono così.

**Risposta breve alla domanda dell'owner** («sta ricostruendo il context ogni volta? perché? cosa fa il codice in quel momento?»):

Sì, il contesto *semantico* (history, recall, orologio) viene ricostruito all'inizio di ogni turno nuovo — è voluto. Ma quella preparazione locale dura solo **67–134 ms**. I secondi che si vedono su Telegram come «sto preparando il contesto» **non sono** quel lavoro: l'etichetta resta appiccicata troppo a lungo, e il tempo vero se ne va in attesa del modello (failover + TTFT), in tre `web_search` in serie, e in un reasoning xAI lasciato sul default `high`.

---

## 1. Perché «sto preparando il contesto» resta visibile per secondi

### Cosa fa davvero la preparazione locale

In `agent/loop/engine.ts` il blocco `if (!run.contextBuilt)` (da riga 587) legge la history, fa il recall, chiama `buildContext` e imposta `run.contextBuilt = true` (riga 791). È lavoro locale (SQLite + vettori + assemblaggio). Le tracce dicono 67–134 ms: coerente col codice, non c'è un rebuild lento «ogni volta» di un prefisso già pronto. Il system prompt di classe (`deps.systemPrompts[turnClass]`) è già stato costruito **una volta all'avvio** (`agent/context/assemble.ts` righe 46–52, 292–298).

### Quando si accende l'etichetta, e quando dovrebbe cambiare

1. **Accensione.** `connectors/telegram/connector.ts` riga 3106, dentro `arm()` — *prima* di `runTurn`, quindi anche prima del recall:

   ```ts
   transcript.report({ type: 'preparing_context' });
   ```

   `connectors/telegram/transcript.ts` righe 851–853 imposta `status = 'sto preparando il contesto'`.

2. **L'evento `round` non la toglie.** `agent/loop/round.ts` riga 526 emette `{ type: 'round', n }` all'ingresso di ogni giro, *prima* della chiamata al modello. Ma in `transcript.ts` righe 854–856:

   ```ts
   case 'round':
     if (status === null) status = 'sto pensando';
     break;
   ```

   Se `preparing_context` è già passato, `status !== null`, quindi l'etichetta **non** diventa «sto pensando». Il commento in `transcript.ts` righe 624–627 descrive proprio «sto pensando · Ns» come stato di attesa dei primi token: quel percorso è morto quando la bozza è partita con «sto preparando il contesto».

3. **Il cambio successivo è `model_status`, non i primi token.** `round.ts` righe 800–824 fanno **prima** `await deps.provider.resolveReasoning?.(call)` e **solo dopo** `requestChatResult` → `invoke` → `execution.beginModelCall` (`round.ts` 737–738, `execution-budget.ts` 183–221). `beginModelCall` chiama subito `emit()` con `status: 'waiting_for_model'`. Il transcript (`transcript.ts` 860–866) mappa ogni `model_status` non-`stalled` su **«sto lavorando»**, non su «sto pensando».

### Quindi l'etichetta resta su «preparando» durante… cosa?

| Fase | Dove | Etichetta sulla bozza |
| --- | --- | --- |
| Recall + `buildContext` (67–134 ms) | `engine.ts` 587–791 | «sto preparando il contesto» — corretto |
| Evento `round`, compaction, assembly della `ChatCall` | `round.ts` 526–659 | **resta** «preparando» (`if (status === null)`) |
| `resolveReasoning` (possibile GET catalogo ChatGPT, timeout 10 s) | `round.ts` 800, `openai-chatgpt.ts` 71–147, `chatgpt-oauth.ts` 55 e 1009 | **resta** «preparando»: è *prima* di `beginModelCall` |
| Failover della catena + TTFT LLM (5–11 s) | `chain.ts` 385–456, dopo `beginModelCall` | per codice dovrebbe già essere **«sto lavorando»**, non «preparando» e non «pensando» |

Il failover (`muffin.provider.failover` in `agent/runtime.ts` 618–626, eseguito da `ProviderChain.chat` / `chatStream`) avviene **dentro** la chiamata al provider, quindi **dopo** `beginModelCall`. Non tiene l'etichetta su «preparando». Lo stesso vale per il TTFT.

Se in chat si è vista «sto preparando il contesto» per molti secondi, le cause nel codice sono due, eventualmente sovrapposte:

- **Etichetta appiccicosa (certo):** `round` non promuove a «sto pensando», quindi tutto il tratto pre-`invoke` — in particolare `resolveReasoning` sul primo anello della catena, che per ChatGPT può fare `listModels` (`MODEL_CATALOG_TTL_MS = 60_000`, timeout rete 10 s) — resta etichettato come preparazione contesto, anche se il contesto è già pronto.
- **Frase sbagliata durante l'attesa del modello (certo, se `model_status` arriva):** da `beginModelCall` in poi la bozza dice «sto lavorando», che in questa UI è la stessa frase dei tool. L'attesa del primo token non ha una voce dedicata. Il test `connectors/telegram/first-paint-blocking.test.ts` (righe 182–185) si aspetta proprio il passaggio preparing → **lavorando** dopo il recall, non → pensando.

### Opzioni

1. **Basso sforzo, alto impatto percepito.** Su `round` (e/o appena `contextBuilt` è true) impostare sempre `sto pensando`, non solo se `status === null`. Mappare `model_status: waiting_for_model` / `thinking` su «sto pensando», e riservare «sto lavorando» a `tool_start` / tool in corso. Se parte un failover, una riga chiara («riprovo con un altro modello») invece del silenzio sotto «lavorando».
2. **Spostare `beginModelCall` (o un `onProgress` equivalente) prima di `resolveReasoning`**, così un catalog fetch ChatGPT non vive sotto l'etichetta sbagliata.
3. **Non chiamare `listModels` in `resolveReasoning` quando l'anello ChatGPT è già in cooldown** o quando `order()[0]` è già il fallback xAI (vedi §4): oggi `ProviderChain.resolveReasoning` (`chain.ts` 373–382) risolve sul primo anello *libero*, ma se ChatGPT è ancora primo e lento/morto si pagano fino a 10 s etichettati come «preparo il contesto».

---

## 2. Perché la prefix cache legge solo 1.152 token (~10,5%) e crolla dopo `capability_search`

### Come è fatto il prefisso

Ordine *inteso* (stabile prima, volatile dopo), `agent/loop/context.ts` 71–105 e 186–194:

1. `ChatCall.system` — prompt di classe, assemblato all'avvio, byte-identico per tutti i turni della classe (`assemble.ts` 46–52).
2. `ChatCall.tools` — schemi esposti in questo giro (mutabili, vedi sotto).
3. Messaggi: `announcement` → `history` → `memory` (recall) → `runtime` (orologio **con i minuti**, `ambienteSection` in `assemble.ts` 309–381) → eventuale `CAPABILITY_DISCOVERY_GUIDANCE` (`engine.ts` 755–765, inserito *subito prima* dell'owner) → messaggio owner.

Sul filo OpenAI/xAI (`openai-compat.ts` 756–775) il body è:

```ts
messages: [ systemMessage(call), ...compileForOpenAI(call.messages)… ],
tools: call.tools.map(...)  // se ci sono tool
```

`placeCacheBreakpoints` (`agent/context/cache-breakpoints.ts`) marca il system e fino a 3 messaggi di history *prima* dell'orologio. Quei marker `cache_control` vengono emessi **solo** verso Anthropic e OpenRouter (`explicitCache` / `wantsExplicitCache`: hostname `openrouter.ai`, `openai-compat.ts` 82–90). **Su `https://api.x.ai/v1` i breakpoint espliciti non partono.** La cache xAI è implicita, sul prefisso *esatto* dei messaggi.

### Perché fra due turni a 18 s di distanza si cacha solo ~1.152 / 10.892

Tre fatti nel codice, tutti compatibili con quel numero (1.152 è l'ordine di grandezza del solo system prompt stabile, ben sotto il budget prefisso da 4.000 token in `assemble.ts` 473–474):

**A. Il turno successivo non *appende*: ricostruisce i messaggi volatili in testa alla coda.**  
`buildContext` è chiamato di nuovo ogni turno nuovo (`engine.ts` 739–768). L'orologio e il recall **non** entrano nel JSONL di sessione (solo il testo owner/assistant: commento in `assemble.ts` 302–305). Quindi:

- Turno N, prima `chat_call`: `[system] [memory_N] [clock_N] [owner_N]` (o history vecchia + questi).
- Turno N+1: `[system] [history: owner_N + risposta_N] [memory_N+1] [clock_N+1] [owner_N+1]`.

Il primo messaggio dopo `system` **non è lo stesso** (da `memory_N` / `clock_N` diventa `history`). La cache xAI «parte dall'inizio dei messaggi e si ferma al primo byte diverso» ([How Prompt Caching Works](https://docs.x.ai/developers/advanced-api-usage/prompt-caching/how-it-works), [What Breaks Caching](https://docs.x.ai/developers/advanced-api-usage/prompt-caching/multi-turn)). Resta caldo solo lo `system`. Questo è esattamente il difetto che il commento in `openai-compat.ts` 723–732 descriveva per OpenRouter («il nostro primo non-di-sistema è il recall, che cambia a ogni turno… misurato, 0% su due turni consecutivi mentre dentro un turno prendeva il 54%»). Su OpenRouter lo hanno mitigato con `session_id`. **Su xAI quella mitigazione non esiste.**

Il commento in `assemble.ts` 299–307 dice che l'orologio «vive dentro l'**ultimo** messaggio utente, che è nuovo comunque», quindi i minuti sarebbero «gratis». **Non è più vero:** `assembleSemantic` mette l'orologio in un messaggio `origin: 'runtime'` **separato e precedente** all'owner (`context.ts` 311, 186–194). Anche a recall identico, i minuti rompono il prefisso dal blocco runtime in poi; e il recall, stando *prima* dell'orologio ma *dopo* la sola history compatta, basta da solo a far divergere il primo messaggio non-system fra un turno e il successivo quando la history del turno precedente non ricalca la forma wire del turno precedente (che includeva memory+clock+guidance, non salvati).

**B. Muffin non manda `prompt_cache_key` né l'header `x-grok-conv-id`.**  
`resolveConversationId` (`agent/loop/conversation.ts` 29–31) produce già un id stabile (`${session.id}#g${generation}`), e `ChatCall.conversation` viene valorizzato in `round.ts` 598. L'adapter lo serializza come `session_id` **solo se** `stickySession` è vero, e `speaksStickySession` è di nuovo solo `openrouter.ai` (`openai-compat.ts` 113–121, 751–755).  
La documentazione xAI (aggiornata 23 novembre 2026) è esplicita: senza `prompt_cache_key` / `x-grok-conv-id` le richieste vanno su server diversi e la cache per-server è fredda; il system condiviso può comunque fare un hit parziale. Questo spiega un 10,5% stabile (solo system) anche 18 s dopo, mentre *dentro* lo stesso turno — connessione ancora calda, stesso server — si arriva al 95% (`10.624`).

**C. `capability_search` muta gli schemi tool all'inizio della richiesta successiva.**  
`createCapabilityExposure.activatePending` (`agent/capability-exposure.ts` 227–240) fa `exposed.splice(0, exposed.length, ...fixed, ...loadedTools)` al confine del giro, *prima* della nuova `ChatCall` (`round.ts` 551, 604–608). Non è un append in coda ai messaggi: è una mutazione del campo top-level `tools`.

Dentro un turno, dopo i primi tool, il prefisso messaggi è stabile → `cache_read_tokens = 10.624` (~95%). Al giro dopo `capability_search` gli schemi cambiano in testa alla richiesta e la cache torna a **1.152** (8%) — lo stesso pavimento del solo system. Se `tools` non entrasse nel prefisso, aggiungere in *coda* `assistant + tool_result` *alzerebbero* il cache hit, non lo taglierebbero fino al system. Il crollo a 1.152 è la firma che **gli schemi tool stanno nel prefisso, subito dopo (o insieme a) lo system**.

La guidance di discovery (`engine.ts` 755–765) è inserita prima dell'owner apposta per «non toccare il prefisso stabile»; non spiega il crollo a 1.152 (sta troppo in coda). Il filtro in `round.ts` 551–562 che a volte *toglie* quella guidance a metà lista potrebbe rompere un prefisso *dopo* history/memory/clock, ma non fino a 1.152 a meno che history+memory siano vuoti o piccolissimi.

### Opzioni

1. **Alto impatto, sforzo contenuto (xAI).** Mandare `prompt_cache_key` o l'header `x-grok-conv-id` con `resolveConversationId(session)` su `api.x.ai`. È l'equivalente del `session_id` già fatto per OpenRouter. Da solo non aggiusta l'ordine dei messaggi, ma evita il routing su un server freddo.
2. **Alto impatto, sforzo medio (ordine wire).** Far sì che il turno N+1 *appenda* alla conversazione wire del turno N, invece di rimpiazzare memory+clock+guidance con una history compatta di forma diversa. In pratica: history (e i messaggi tool già inviati) restano byte-identici; clock e recall nuovi vanno **in coda**, attaccati all'input owner corrente (come il commento in `assemble.ts` credeva già fosse). I minuti smettono di rompere il prefisso; il recall smette di essere «il primo non-system».
3. **Alto impatto intra-turno, sforzo medio (`capability_search`).** Non mutare `tools` a metà conversazione se si può evitare: pre-caricare di più al primo giro (`preloadCapabilitiesForTask` esiste già, `engine.ts` 479–481), oppure tenere un catalogo schemi stabile (union) e accendere i tool nascosti senza togliere/riordinare quelli già mandati. Qualunque splice in testa a `tools` riazzererà la cache al system.
4. **Medium, più lungo periodo.** Valutare l'API Responses di xAI (`previous_response_id` / reasoning cifrato): su Chat Completions il reasoning di `grok-4.7` non ha uno slot e viene droppato (`compile.ts` riga della tabella «thinking continuity | dropped»), e la doc xAI dice che perdere il reasoning delle turni precedenti taglia la cache a quel turno. Non è la causa del 1.152 al *primo* messaggio del turno nuovo (lì manca proprio il prefisso messaggi), ma pesa sui giri successivi e sulla qualità.

---

## 3. Perché tre `web_search` dello stesso giro LLM sono strettamente sequenziali (2,93 + 2,96 + 2,92 = 8,81 s)

Confermato. In `agent/loop/round.ts` righe 1456–1524 il batch è un `for ... of` con `await runTool(...)` dentro. Non c'è `Promise.all`, né un cammino parallelo per i soli tool `allow` di sola lettura.

`runTool` (`agent/loop/tool-call.ts`) per ogni chiamata, in serie:

1. `snapshot.check(capability, resource, args)` col taint *corrente* (riga 295);
2. esegue l'handler;
3. `snapshot.raiseTaint(outcome.tier, ...)` *subito dopo* il risultato (riga 980).

`web_search` è `effect: 'egress'`, `rerunnable: true`, `hostOnly: true` (`agent/tools/search.ts` 58–70). In un DM owner tipicamente esce `allow`. Il risultato alza il taint (di solito a 3, commento in `search.ts` riga 30). Per *tre* `web_search` già autorizzati nello stesso batch, il taint alzato dal primo non cambia il verdetto dei successivi: pagare 8,81 s invece di ~3 s è puro serialismo.

### Cosa impedisce un `Promise.all` cieco

Il vincolo è reale, ma è sul *batch misto*, non su questo caso:

- Un tool successivo potrebbe dover vedere il taint alzato da uno precedente (`snapshot` è mutabile e condiviso).
- `ask` / `draft` / `deny` / side-effect (write, shell, invio) non sono commutativi: l'ordine e l'approvazione restano seriali.
- I `tool_result` devono tornare nello stesso ordine degli `id` di `tool_use` (vincolo di protocollo, `compile.ts` 20–23).
- `onProgress` (`tool_start` / `tool_end`) può interleavesi, ma la bozza Telegram oggi non mostra i nomi dei tool (ADR-0111): non è un blocco.

### Opzioni

1. **Alto impatto, sforzo contenuto, sicuro.** Parallelizzare solo un sotto-batch in cui *tutte* le chiamate residue sono già `allow`, `rerunnable`, senza side-effect di scrittura (es. `web_search`, `http_get` allowlist, `memory_search` in sola lettura). Decidere **prima** tutto il sotto-batch col taint pre-batch; eseguire in parallelo; poi fare `raiseTaint` in ordine e assemblare i result nello stesso ordine degli id. I tre search da 8,81 s scenderebbero a ~3 s.
2. Non parallelizzare `ask`/`draft`/write/shell, e non lanciare in parallelo un `allow` che dipenda dal taint di un sibling nello stesso batch. Se il batch è misto, si può correre in parallelo solo il prefisso (o il gruppo) di soli read-allow, e tenere seriale il resto.
3. Basso impatto aggiuntivo: un tetto di concorrenza (2–4) per non rafficare lo stesso backend di search.

---

## 4. Perché il turno 2 su `grok-4.7` ha `reasoning_constraint_degraded: true` e 242–517 token di reasoning

### Da dove arrivano i due `capabilitySource` diversi

`reasoning_constraint_degraded` è `reasoningResolution.status !== 'applied'` (`round.ts` 817–818).

La stringa del turno 2 — `reasoning_effective_mode: "adaptive"`, reason *«endpoint has no reasoning capability; provider default remains in control»* — è emessa solo da `resolveReasoningPolicy` quando `capabilities.support === 'unsupported'` (`agent/providers/reasoning.ts` 92–93). Quella capability snapshot, con `source: 'endpoint-defaults'`, è `openRouterReasoningCapabilities` quando `speaksReasoningEffort(baseURL)` è falso (`openai-compat.ts` 123–130, 155–164): **solo `openrouter.ai` parla il dialetto `reasoning`**, `https://api.x.ai/v1` no.

`account-catalog` + `reasoning_effective_effort: "low"` (turno 1) è emesso **solo** da `OpenAIChatGPTProvider.resolveReasoning` (`openai-chatgpt.ts` 130–134), dopo `connection.listModels`. Nessun altro adapter scrive `account-catalog`.

Quindi i due turni non sono stati risolti (e probabilmente non serviti) dallo stesso anello della catena:

- Turno 1: primo anello = ChatGPT, catalogo account, effort `low` applicato.
- Turno 2: `ProviderChain.resolveReasoning` ha preso `order()[0]` già sul fallback xAI (`chain.ts` 373–382) — tipicamente perché ChatGPT è in cooldown dopo un failover — e l'adapter compat ha dichiarato l'endpoint «senza reasoning». Il campo `reasoning_effort` **non viene messo sul body** (`openai-compat.ts` 697–722: parte solo con `reasoningDialect === 'reasoning_effort'` o con `this.reasoningEffort`, entrambi falsi per xAI di default; `configured.ts` 48–56 passa `reasoningDialect` solo se è nel config del provider, e il preset xAI non lo imposta).

### Cosa fa davvero `grok-4.7` se non mandi l'effort

Documentazione xAI (pagina Reasoning, aggiornata 2026): `grok-4.7` / `4.6` / `4.5` accettano `reasoning_effort` = `low` | `medium` | `high` | `xhigh`. **Il default è `high`. Il reasoning non si può spegnere.** I token di reasoning si fatturano come completion e allungano il TTFT.

Perciò `reasoning_constraint_degraded: true` sul turno 2 non significa «il modello non ha ragionato». Significa «Muffin ha *omesso* il vincolo, e xAI è rimasto sul default `high`». I `reasoning_tokens: 322 / 350 / 517 / 242` sono coerenti con un effort alto, non con il `low` applicato da ChatGPT al turno 1. È latenza (e costo) regalata.

`configured.ts` 70–93 rinnova il bearer xAI al primo `chat()`, cioè *dopo* `beginModelCall`: quella parte cade sotto «sto lavorando», non sotto «preparando».

### Opzioni

1. **Alto impatto, sforzo contenuto.** Insegnare all'adapter che `api.x.ai` parla `reasoning_effort` (stesso trattamento di un dialect esplicito, non solo OpenRouter). Mandare `reasoning_effort: 'low'` (o il thinking del profilo) sul body. Su `grok-4.7` questo è il controllo corretto; «omission = adaptive» è falso (il default del provider è `high`, non adaptive).
2. **Allineare `resolveReasoning` all'anello che servirà davvero la `chat()`**, e non risolvere le capability di ChatGPT per poi eseguire su xAI (o viceversa). Se ChatGPT è in cooldown, non usare il suo catalogo per dichiarare lo stato del giro.
3. Non trattare `support: 'unsupported'` su un hostname non-OpenRouter come verità sul modello: per xAI è un buco di dialetto, non un endpoint senza reasoning.

---

## Ottimizzazioni, in ordine di impatto / sforzo

| # | Intervento | Impatto atteso sulle tracce di stasera | Sforzo | Rischio |
| --- | --- | --- | --- | --- |
| 1 | Mandare `reasoning_effort` (profilo, es. `low`) a `api.x.ai` / `grok-4.7` | Taglia i 242–517 token di reasoning sul default `high` e una fetta grande del TTFT 5–11 s | Basso | Basso, se si manda solo i valori documentati (`low`/`medium`/`high`/`xhigh`) |
| 2 | `prompt_cache_key` / `x-grok-conv-id` = `resolveConversationId` | Fa atterrare i turni della stessa sessione sullo stesso server cache xAI | Basso | Basso (campo/header documentati anche su Chat Completions) |
| 3 | Parallelizzare i soli tool `allow` + read-only dello stesso batch | 8,81 s → ~3 s sui tre `web_search` | Basso/medio | Medio se non si decide il policy *prima* e non si tiene l'ordine dei result |
| 4 | Voce della bozza: `round` → «sto pensando»; `waiting_for_model` ≠ «sto lavorando»; failover dichiarato | Non accorcia il wall time, toglie l'impressione che il contesto si stia ricostruendo per secondi | Basso | Basso |
| 5 | Append-only sul filo (clock + recall attaccati all'owner, history/tool invariati) | Porta i `cache_read_tokens` fra un turno e l'altro da ~10% verso il 90%+ (come già avviene *dentro* il turno) | Medio | Medio: va tenuto l'orologio aggiornato senza riscrivere messaggi già mandati |
| 6 | Non mutare l'array `tools` dopo `capability_search` (preload più ampio o catalogo stabile) | Evita il crollo `10.624 → 1.152` al giro successivo | Medio | Medio: più schemi al primo giro costano token; un catalogo union va progettato |
| 7 | Non fare `listModels` ChatGPT (fino a 10 s) sotto l'etichetta «preparando», e non risolverlo se l'anello attivo è già xAI | Toglie secondi falsamente etichettati come preparazione contesto, soprattutto dopo un failover | Basso | Basso |

Le difese (SSRF, GET-only, taint, MINJA, approvazioni, serialità dei write) non vanno toccate dai punti 1–4 e 7. Il punto 3 deve restare fail-closed sui batch misti o `ask`.

**Non è stata aperta alcuna PR.** Questo documento è solo l'analisi.
