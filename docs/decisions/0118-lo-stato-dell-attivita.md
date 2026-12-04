# ADR-0118 — Lo stato dell'attività: sapere sempre cosa sta facendo Muffin, anche in background

**Stato: proposto il 2026-12-01 (Europe/Rome), da recensire.** Nasce da una
richiesta dell'owner (*«dobbiamo sapere se sta lavorando in background, pensaci
bene»*). Questo ADR **fissa la forma e l'ordine delle slice** (§Slice) e
**comprende la prima slice di codice** (U1, `/stato`). Profilo di verifica
STANDARD (`docs/development/ORCHESTRATION.md`): è presentazione e lettura di righe
già durevoli, nessuna autorità nuova.

Numero: **0118**, il prossimo libero guardando ogni ramo remoto
(`node docs/decisions/prossimo-numero.mjs`, 2026-12-01).

Cosa completa: [ADR-0111](0111-telegram-prima-il-risultato.md) (Telegram prima il
risultato), la `react` e le reazioni dell'owner di
[ADR-0116](0116-il-filo-e-il-contesto.md) (A8), il filo condiviso CLI/Telegram
(A6) e il lavoro in background di ADR-0117 (F8, F12). **Non cambia**
nessuna di queste: ci si appoggia.

## Contesto

Chi usa Muffin deve poter rispondere in un secondo a cinque domande: *ha
ricevuto? sta pensando? sta usando strumenti? aspetta me? sta lavorando in
background, e quando mi avvisa?* Valgono per chiunque installi Muffin, non solo
per l'owner: il default deve essere sensato senza configurare niente, e ogni
scelta di rumore (notifiche, dettaglio) deve avere una manopola.

### Cosa c'è già (letto nel codice a `dev` 851f3f97)

| Domanda | Oggi | Dove |
|---|---|---|
| Ha ricevuto / sta pensando | In DM: bolla `sendMessageDraft` con «sto pensando · N s» e testo provvisorio. In gruppi e topic: `sendChatAction typing` rinnovato ogni 4 s | `connectors/telegram/transcript.ts`, `presence.ts` |
| Sta usando strumenti | Righe degli strumenti nella bolla viva, che non si accumulano nella chat; `work_message` come messaggio durevole | ADR-0111 |
| Aspetta me | Scheda di approvazione persistente con pulsanti | `connectors/telegram/approval.ts` |
| Il messaggio è in coda / in pausa | Una conferma «in coda» o «in pausa», una volta per update | `connectors/telegram/connector.ts` |
| Fermarlo | `/stop`, `/steer`, pulsante Stop sulla bozza | `agent/comandi.ts` |
| Terminale | Spinner «penso…» con una sola porta di scrittura | `cli/status-line.ts` |
| Lavoro durevole | Righe in `turns` (`running`, `waiting`, `continuable`…), `approvals` aperte, `job_fires`; proiezione a 6 stati per un fire | `core/turns/`, `core/autonomy/run-status.ts` |

### Cosa manca (falsificabile)

1. **Nessun modo di chiedere «cosa stai facendo adesso?»**. Le righe esistono ma
   nessun comando le mostra: l'unico lettore è `sys.inspect`, cioè il modello.
   Un turno in `waiting` (barriera `wait`), in `continuable`, un job che gira o
   una domanda aperta da ore sono invisibili all'owner finché non arriva il
   risultato.
2. **Nessun registro del lavoro staccato dal turno.** F8 (processi in
   background) e F12 (harness esterni) creeranno lavoro che vive oltre il turno
   che lo ha avviato. Senza un contratto di stato e di avviso nasce con la
   stessa lacuna.
3. **Ogni messaggio fa suonare il telefono.** Nessun punto del connettore
   Telegram usa `disable_notification`: un messaggio provvisorio o di avanzamento
   suona come la risposta finale.
4. **Nessun segnale di «visto» che non sia testo.** La reazione come presa
   d'atto è A8 (non ancora in `dev`).

## Ricerca (fonti ufficiali, lette il 2026-12-01)

- **Telegram Bot API.**
  [`sendChatAction`](https://core.telegram.org/bots/api#sendchataction): lo stato
  dura *«5 seconds or less»* e i client lo cancellano quando arriva un
  messaggio del bot, quindi va rinnovato (Muffin lo fa ogni 4 s) e riaccesso
  dopo un messaggio durevole. [`sendMessageDraft`](https://core.telegram.org/bots/api#sendmessagedraft):
  anteprima effimera di 30 s, solo chat private, `text` vuoto = «Thinking…»,
  `can_stop` mette un pulsante di stop; per conservarla serve `sendMessage`.
  [`setMessageReaction`](https://core.telegram.org/bots/api#setmessagereaction): una
  sola reazione per messaggio ai bot, la nuova sostituisce la vecchia.
  Limiti ([FAQ](https://core.telegram.org/bots/faq)): circa 1 messaggio al secondo
  per chat e 20 al minuto in un gruppo, oltre i quali 429. Quindi **un solo
  messaggio di stato, riscritto con un pavimento**, mai un messaggio per evento.
- **OpenClaw.** [Typing](https://docs.openclaw.ai/concepts/typing-indicators):
  `typingMode` (`never|message|thinking|instant`) e intervallo di rinnovo, con
  default per chat diretta/gruppo; niente typing per eventi di sfondo;
  Telegram e Discord mostrano typing anche mentre un figlio staccato che deve una
  risposta visibile gira. [Ack reactions](https://docs.openclaw.ai/channels/telegram/messaging):
  `ackReaction` con `ackReactionScope` (default solo menzioni in gruppo) e
  `messages.statusReactions` per reazioni di ciclo di vita.
  [Streaming](https://docs.openclaw.ai/concepts/streaming): `off|partial|block|progress`,
  *progress* è una bozza modificabile di stato (default su Telegram).
  [Background tasks](https://docs2.openclaw.ai/automation/tasks): un *registro*
  (`queued → running → succeeded|failed|timed_out|cancelled|lost`), `/tasks` per
  le ultime cinque, avviso **spinto** alla chat di origine alla fine (`done_only`
  per subagent e ACP, `silent` per automazioni), esecuzione e consegna del
  risultato sono due fatti separati.
- **Hermes.** [Messaging gateway](https://hermes-agent.nousresearch.com/docs/user-guide/messaging):
  `tool_progress` `off|new|all|verbose` per piattaforma, con `accumulate` =
  *«edit one bubble in place»*; `/bg` avvia una sessione isolata e rimanda
  «✅ Background task complete» alla stessa chat; `background_process_notifications`
  `concise|all|result|error|off`. [Telegram](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/telegram):
  `notifications: important` (default) fa suonare solo risposte finali,
  approvazioni e conferme di comando; progresso e bozze escono con
  `disable_notification`.
- **ChatGPT.** La ricerca approfondita e il lavoro lungo continuano nel cloud a
  app chiusa, con notifica a fine o quando serve una risposta
  ([guida](https://www.aiwithecem.com/guides/chatgpt-end-to-end),
  [schema di interazione](https://axpatterns.design/patterns/long-running-tasks):
  dire quanto dura, dire che si può uscire, **una** notifica quando finisce o ha
  bisogno di te, mai una per passo, e uno stato «in attesa di te da 2 ore»).
- **Claude Code, Codex, Grok Build.** Il lavoro lungo diventa un task di
  sfondo con un elenco: `/tasks` in Claude Code (Ctrl+B manda in sfondo, il footer
  dice «1 shell»), `/ps` e `/stop` in Codex (il footer conta i terminali), `/tasks`
  in Grok Build ([guida](https://ponymux.com/guides/stop-dev-servers-claude-code-codex)).
  La riga di stato è un comando configurabile che riceve JSON
  ([Claude Code](https://luongnv.com/claude-howto/09-advanced-features/index.html)).

**Convergenza.** (1) Riconoscere subito e in modo economico, mai con testo. (2)
Mentre lavora, *una* superficie che si riscrive, non una pila. (3) Un elenco
interrogabile del lavoro staccato. (4) Un avviso alla fine, **una sola volta, alla
chat di origine**, che suona solo se serve all'owner. (5) Tutto configurabile per
canale, con un default quieto.

## Decisione

### 1. Un vocabolario chiuso di stati, derivato da fatti

```
ActivityState = received | thinking | tool | waiting_approval | background | done | failed
```

Lo stato si **deriva da eventi del turno e da righe durevoli, mai dal testo del
modello** e mai da una regola sul contenuto. Gli stati vivi (`received`,
`thinking`, `tool`) vengono dai `TurnEvent` che il ciclo già emette; quelli
durevoli (`waiting_approval`, `background`, `done`, `failed`) dalle righe di
`turns`, `approvals` e `job_fires`. La mappa è una funzione pura in
`core/activity/`, con un test per ogni riga, e una superficie non inventa stati
suoi.

| Fatto | Stato |
|---|---|
| ingresso accettato, il turno non è ancora partito (coda, pausa) | `received` |
| `model_status` thinking/waiting/receiving | `thinking` |
| una chiamata a strumento in volo | `tool` |
| `approvals` aperta e non ritirata | `waiting_approval` |
| turno `waiting`/`continuable`/`interrupted`, un job in esecuzione, lavoro staccato | `background` |
| `turn_outcome = answered` e consegna riuscita | `done` |
| `error`, `cap`, `budget`, `aborted`, consegna fallita | `failed` (con la ragione detta) |

### 2. Un renderer per superficie, scelto dalla negoziazione che esiste già

Le superfici dichiarano già cosa sanno fare e con che ritmo
(`Surface.negotiate`: `stream`, `editEveryMs`, `maxEditsPerMinute`). **Nessun
nuovo asse**: il renderer degli stati legge quella risposta.

| Superficie | Mentre lavora | Fine |
|---|---|---|
| Telegram, DM | la bozza che c'è (ADR-0111), con lo stato in chiaro | messaggio nuovo; suona |
| Telegram, gruppo/topic | `typing` rinnovato; reazione di presa d'atto scelta dal modello con `react` (A8) | messaggio nuovo; suona |
| Terminale | spinner di `status-line.ts`, più un contatore «N in sfondo» nel footer (U4) | riga stampata |
| Superficie senza modifica | niente di vivo, solo la conferma iniziale e la fine | messaggio |

### 3. Niente rumore

- **Un solo messaggio di stato per turno**, riscritto, con il pavimento e il tetto
  della negoziazione (`editEveryMs`, `maxEditsPerMinute`); mai uno nuovo per
  evento.
- **Una sola notifica di fine per lavoro**, alla chat e al topic di origine, e
  suona solo se il lavoro lo ha chiesto l'owner a voce (default `done_only`; i
  job di routine restano governati dalla loro policy di consegna esistente,
  `silent` compreso).
- **Telegram: i messaggi non finali escono con `disable_notification`**
  (progresso, provvisori, conferme di coda). Suonano risposta finale, scheda di
  approvazione e avviso di fine lavoro (U5, manopola `notifications:
  important|all`, default `important`, come Hermes).
- Lo stato lungo non invecchia in silenzio: una domanda aperta da più di una
  soglia è detta con l'età («aspetta te da 2 h»), non rimandata.

### 4. Il lavoro staccato è un registro, non un effetto collaterale

Contratto per F8 e F12, **non implementato qui**: ogni lavoro che sopravvive al
turno che lo ha avviato è una riga con stato
`queued → running → succeeded | failed | cancelled | lost`, **origine** (superficie,
chat, topic: serve all'avviso) e **policy di avviso**. L'esecuzione e la
consegna del risultato sono due fatti separati (un lavoro finito con il
messaggio non consegnato è `succeeded` con consegna `failed`, mai un fallimento).
È lo schema di OpenClaw, scelto perché risponde a un fatto di Muffin: un
riavvio del gateway deve poter dire «questo lavoro è andato perso» invece di
tacere. `/stato` e l'avviso di fine leggono **la stessa riga**; non esiste un
secondo contatore. Finché F8 non esiste, `/stato` legge turni, approvazioni e
fire, che sono già righe.

### 5. Il comando: `/stato` e `muffin status`

`/stato` (Telegram e terminale: nasce in `agent/comandi.ts`, quindi un testo
solo) risponde con il lavoro di adesso: per ogni voce stato, cosa, da quanto
tempo, e cosa serve da te. A vuoto dice «niente in corso» e il prossimo job. Legge
righe durevoli di tutti i processi sullo stesso database, quindi **vale anche per
quello che parte dall'altra superficie** (A6) e dopo un riavvio. `/status` è il
rapporto di configurazione di ADR-0114 (modelli, memoria, gateway; sul terminale è
`muffin status`, su Telegram è una slice successiva di quell'ADR): due domande
diverse, due nomi. `muffin status` stampa anche una riga «attività».

### 6. Configurazione e default

Tutto parte senza configurare niente. Le manopole entrano **con la slice che ne ha
bisogno**, nel registro delle impostazioni (ADR-0114), non prima: U5
`notifications`; U2 `ack` (`off` | `reaction`) per canale. Nessun elenco di
parole, nessuna regola sul contenuto: la presa d'atto «visto» è scelta dal
modello (`react`, ADR-0116 §11) o spenta.

### Non cambia

La bozza di ADR-0111, l'approvazione, la coda e la pausa, lo `status-line` del
terminale, la regola che la risposta finale è un messaggio nuovo.

## Slice

| Slice | Che cosa | Dipende da | Dimostra (L1) | Stato |
|---|---|---|---|---|
| **U1** | Proiezione di sola lettura dello stato (`core/activity`), `/stato` e riga in `muffin status` | — | un turno `waiting`, una domanda aperta, un fire in corso → una riga ciascuno; a vuoto «niente in corso»; stesso testo da Telegram e terminale | **in questa PR di codice** |
| **U2** | Presa d'atto: reazione scelta dal modello (`react`) con `ack` per canale (il `typing` si riaccende già dopo un messaggio durevole: `presence.refresh()`) | A8 | messaggio in coda → reazione senza testo; nessun messaggio extra | proposta |
| **U3** | Registro del lavoro staccato e avviso di fine alla chat di origine (stati, origine, policy `done_only`/`all`/`silent`, consegna separata) | F8 | un lavoro finito dopo il riavvio avvisa una volta sola nella chat giusta; `lost` detto | proposta |
| **U4** | Terminale: «N in sfondo» nel footer e `muffin status` con le voci | U1, U3 | footer con un lavoro attivo; sparisce a fine | proposta |
| **U5** | Telegram: `disable_notification` sui messaggi non finali, `notifications: important\|all` | — | un messaggio di progresso esce silenzioso; la risposta finale e la scheda suonano | proposta |

Conflitti controllati sulle PR aperte #1054–#1066 (2026-12-01): U1 tocca
`agent/comandi.ts` (assente da #1055, #1056, #1058, #1059, #1061, #1063), un modulo
nuovo `core/activity/` e due punti di cablaggio in `cli/` (`surface.ts`,
`repl.ts`); #1055/#1056 aggiungono comandi o strumenti file, #1065 tocca i grant
del disco. Nessuna sovrapposizione di righe attesa; se un'altra PR aggiunge un
comando prima, il merge è meccanico (una riga in `COMANDI`).

## Cosa NON è deciso qui

- Il testo esatto degli avvisi (lo scrive il modello dove c'è un turno, una riga
  fissa dove non c'è: stessa regola di `work_message`).
- Le soglie numeriche (età di una domanda «vecchia»): partono da un valore
  sicuro e diventano manopola se un uso reale lo chiede.
- Notifiche push fuori da Telegram (Discord, e-mail): U3 le tratta come
  superfici che dichiarano se sanno avvisare.
