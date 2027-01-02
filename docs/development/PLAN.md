# Piano di lavoro condiviso

Un piano solo, per tutti gli agenti (Claude Code, Codex, OpenCode, Cursor) e per
l'owner. Risponde a una domanda: **in quale ordine si fanno le slice dei
workstream grandi, e da cosa dipendono**. Decisione dell'owner del 2026-12-01
([ADR-0116](../decisions/0116-il-filo-e-il-contesto.md), §13).

Prima di questo file, in una sessione nuova: [STATO.md](STATO.md) (dove vedere lo
stato corrente) e [WORKING-METHOD.md](WORKING-METHOD.md) (come si lavora).

## Direzione ratificata dall'owner (2026-12-29)

Muffin è un'entità compagna continua per il suo owner, non un harness né un
assistente di produttività. Criterio unico: l'owner lo usa ogni giorno; gate:
14 giorni di uso vero. Stato prima della cronologia (ogni turno parte da una
realtà compilata, mai da N turni verbatim); ogni dato porta fonte
(detto/letto/osservato/intuito/derivato), provenienza, confidenza calcolata,
scadenza, sensibilità e visibilità per stanza; fatti e stato strutturati,
significato e istruzioni in testo nelle parole dell'owner. Giudizio misurato
(routine come impegni con gate di deviazione), dissenso strutturale
anti-sycophancy, autonomia dentro confini per area, controllo come
leggibilità e reversibilità. Harness sottile, modelli intercambiabili,
standard aperti (MCP, SKILL.md), locale a lane quando l'hardware c'è.

Latenza quotidiana (#1325, segnale live 2026-12-29: «hey muffin» ~20 s):
niente corsia rapida né classificatori di saluti — giudizio e percorso al
modello, deterministico solo autorità/privacy/sicurezza. La latenza si
taglia nell'harness sottile per ogni turno uguale: contesto piccolo
compilato bene, history verbatim con budget token totale, tool discovery
differita/menu minimo, ack/streaming immediati, foreground fairness (job
e routine non bloccano la DM in silenzio: ack subito, partenza alla
liberazione della lane), meter di fase e `/debug` owner-private in parole
semplici (modello, lane, tempi per fase, doctor/plugin, dettaglio a
richiesta). Prove prodotto/L3 solo con modelli free veri OpenRouter, mai
spesa inferenza. Prima di nuova breadth: 14 giorni di uso vero.

Ordine delle slice sotto questa direzione: (1) stato owner/sé e contesto
dinamico; (2) stanze/pubblico e gate privacy pre-contesto, main+side
Telegram; (3) routine con giudizio, ancore risveglio/sera/sonno,
consolidamento, brief mattutino vero L3; (4) intervention judge nei gruppi;
(5) voce; (6) mani quotidiane (mail/calendario in scrittura, browser minimo,
subagenti delegati); (7) lab di auto-miglioramento con metriche. Discord WIP,
homelab/voce hardware e fondamenta F oltre il necessario quotidiano sono
congelati. I workstream sotto restano la mappa storica e di dettaglio; in
caso di conflitto di priorità vince questa sezione.

## Cosa è e cosa non è

Una fonte, un posto ([docs/README.md](../README.md)):

| Domanda | Dove sta la risposta |
|---|---|
| Cosa include e cosa chiude ogni **versione** | `docs/product/ROADMAP.md` e la milestone GitHub (la composizione è lì, non qui) |
| **Chi sta lavorando** a una slice, adesso | il **claim** su GitHub: issue o PR aperta; `scripts/agent/repo-state.mjs` li riassume |
| In **che ordine** si fanno le slice dei workstream, cosa devono dimostrare, da cosa dipendono | **questo file** |
| Perché una scelta è stata fatta | l'ADR della slice |

Questo file **non** è un cruscotto di stato né una cronaca. La colonna *Stato*
usa un vocabolario chiuso e cambia **solo con un merge** (quindi è un fatto in
Git), mai con un «sto lavorando». Il lavoro in corso si osserva dal claim. Se
questo file e Git/GitHub divergono, vince Git/GitHub e la riga si corregge.

## Come lo seguono gli agenti

1. **Prima di scegliere un lavoro**, leggi questo file e osserva Git/GitHub
   (`scripts/agent/repo-state.mjs`). Una slice con un claim aperto non si
   ripete.
2. **Un claim per slice**, nella forma di `docs/development/BRANCHING.md`: un
   branch `slice/<claim>` e una PR, oppure un commento di presa in carico
   sull'issue della slice. Il numero va nella colonna *Claim* della riga **nella
   stessa PR** (o in quella che chiude la slice).
3. **Una PR che chiude una slice aggiorna la sua riga** (stato `su dev`, prova
   che dimostra l'uscita). Una PR che cambia ordine, portata o dipendenze di una
   slice **cambia questo file e dice perché**: niente piani paralleli (file di
   passaggio, note di sessione, documenti fuori dal repository) che facciano
   autorità.
4. **Le slice disgiunte vanno in parallelo.** Le dipendenze sono nella colonna
   *Dipende da*. Quando due slice toccano gli stessi file, la seconda parte
   dopo la prima, e la riga lo dice.
5. **Il numero di un ADR si prende guardando ogni ramo remoto**
   (`node docs/decisions/prossimo-numero.mjs`), non l'elenco dei file di `dev`.
6. Una decisione dell'owner non è stata presa perché è scritta qui: lo stato
   `proposta` vuol dire che **serve la sua decisione**.

## Stato

Vocabolario chiuso: **proposta** (nessuna decisione ancora: serve l'owner o
l'ADR), **deciso** (ADR accettato, nessun codice su `dev`), **su dev** (integrato).
Il collaudo L3 si registra nelle issue delle slice. Il
[collaudo del batch su Muffin Test](https://github.com/muffin-project/muffin-agent/issues/1156)
è separato dall'integrazione.

## Livelli di test

Ogni slice dichiara a che livello si prova (ADR-0116 §12): **L0** unit/CI,
**L1** acceptance con fixture (Bot API e provider finti, home temporanea),
**L2** eval con modello reale su fixture sintetiche, **L3** collaudo live sul
**bot di test** con la sua `MUFFIN_HOME`, **L4** controllo di rilascio sul **bot
serio** con la sua, mai con scenari sintetici. Nessun dato attraversa L3→L4.

Per [#852](https://github.com/muffin-project/muffin-agent/issues/852) due
prove L1 confrontano la risposta con gli effetti. In
`1100-patch-move-rollback.accept.ts` la stessa risposta accompagna sia il
rollback sia lo spostamento riuscito. In `telegram-work-messages.accept.ts`
la ripresa dopo il riavvio collega la lettura della fonte, la domanda e la
scrittura alla stessa traccia e alla ricevuta Telegram. Con provider simulato
queste prove verificano l’esecuzione di azioni prescritte. La scelta autonoma
del modello resta da misurare a L2.

## Workstream A — Filo e contesto (ADR-0116)

Una conversazione per agente, filo append-only, riassunto con compattazione,
catena di modelli configurabile, embedder governabile, topic come agenti,
reazioni, livelli di test. Il dettaglio di ogni slice (contenuto, profilo di
verifica, scenario) è nell'ADR.

Per [#469](https://github.com/muffin-project/muffin-agent/issues/469) il caso
L1 di B14 in `b-telegram-journey.accept.ts` controlla il menu a ogni chiamata.
Dopo altre selezioni e una ricerca senza risultati, `send_file` resta
disponibile. La prova verifica scrittura, rilettura e un solo allegato con
gli stessi byte nella chat iniziale. La scelta spontanea del modello e la
consegna sul bot installato richiedono ancora una prova separata.

| Slice | Che cosa | Dipende da | Dimostra (L1) | Stato | Claim |
|---|---|---|---|---|---|
| A13 | Cambio di menu rispetto all'ultima richiesta della sessione (#1058), impronte di strumenti, sistema e cronologia e stima dei token del prefisso comune | — | `agent/session-tool-menu.test.ts`: quattro turni distinguono menu stabile e ampliato; `agent/context/prefix-trace.test.ts`: la stima si ferma alla prima differenza | su dev | #1084 |
| A11 | Menu tool stabile per sessione: nucleo fisso più unione in coda, mai riordinata né azzerata a fine turno (rottura di cache principale: ~32% di hit nei turni con menu diverso) | A13 (traccia del menu) | E12 | su dev | #1058 |
| A12 | Cronologia a gradini e annuncio senza contatore | A13 (traccia del menu) | E13 | su dev | #1059 |
| A14 | Budget di 3 s sulle fasi asincrone di `memory_search` e ripiego FTS dichiarato | — | oltre il tetto → risposta parziale dichiarata | su dev | #1061 |
| A0 | Livelli di test e istanze. Su Linux il secondo servizio ha un nome persistente per Home. Restano gli scenari E1…E11 e la verifica su un gestore reale (PR companion #1262/#1258/#1255 chiuse 2026-12-29: evidenza di PR già mergiate, verifica reale mai avvenuta) | — | `legacy-and-second-gateway-install.accept.ts` verifica l'isolamento tra Home, il recupero e il rifiuto di associazioni ambigue con systemd simulato | proposta | #1259 |
| A1 | Esiti e tempo nella storia: separatori di data, esiti datati (inclusi i Work in pausa), taglio a confine di turno ed estratti vocali locali confinati alla cronologia privata associata | A12 | E1, E2 | proposta | #1074 |
| A1, vocali | Verifica del destinatario per audio anche nei video, trascrizioni locali e risposte dopo `/new`. Esclusione della trascrizione dal richiamo automatico tramite embedder e dal giudizio facoltativo | A1, estratti privati | C8, cambio di destinazione dopo il riavvio e rotazione durante la risposta | su dev | #1275 |
| A2 | Filo append-only, annotazione salvata, provider fissato; prova di `prompt_cache_key` su ChatGPT plan (niente più lavoro sulla chiave xAI) (**Slice 2 della cache**, con A11–A13) | A1, A11, A13 | E9, E11 | proposta | — |
| A3 | Digest dei tool richiamabili e nota «dove eravamo» | A2 | E4, E5 | proposta | — |
| A4 | Igiene del recall, governance dell'embedder, correzioni che ritirano i fatti | — | E6, E1 bis | proposta | #1077 |
| A5 | Riassunto e compattazione con flush, recinto e taint. `auxiliary.compaction` risolve già `main` con i suoi ripieghi. Il riassunto automatico resta da attivare | A1, A2, A4 | `a5-compaction.accept.ts` distingue il taglio della cronologia dalla ripresa del Work con fonte e correzione. Resta E7 | proposta | #1078 |
| A6 | Via `/new`, CLI e DM nello stesso filo, topic come agenti, `solo-topic` | A5 | topic con filo e riassunto propri | proposta | — |
| A7 | `auth:'none'` (#1071) e `fallback add local <modello> --url <endpoint>` (#1147) integrati. Restano connessioni con nome, opzioni generali per l'endpoint e un tetto in tempo per la catena | — | modello locale come ripiego di `main` | proposta | #1107 |
| A8 | Strumento `react` per il messaggio d'origine nel DM dell'owner associato. Restano gli eventi tipizzati in ingresso, le altre stanze e la chiusura con la sola reazione | — | emoji scelta dal modello nel DM d'origine, una chiamata anche con un update duplicato | proposta | #1080 |
| A9 | Consegne tardive ancorate, contratto dei job, input segmentato | A5 | E3, E8, E10 | proposta | — |
| A10 | xAI su Responses con reasoning cifrato | — | tracce prima e dopo | su dev | #1063 |
| A15 | Catena ripieghi senza muri (#1342, bug L3 2027-01-02): rifiuto link-scoped di un anello di mezzo (404 modello, reasoning non onorabile su ripiego) registrato e saltato verso l'anello dopo, 400/403 nudi restano stop; 403 xAI classificato credenziale non disponibile nel suo adapter (403 router/moderazione mai classificato); codici in-band ChatGPT rate/server/timeout/auth mappati a status/details, 401 = reauth; stream rotto pre-evento = outage failover; preflight reasoning su ripiego non preempta la catena; `lastError` persistito per `/debug`. Restano reconnect in chat e `/model` conciso/`/debug` catena, slice sorelle #1342 | A10 | `agent/providers/chain.test.ts` caso esatto 3 anelli chat+stream, 400/403 stop, preflight, lastError; `xai-responses.test.ts` 403; `openai-chatgpt.test.ts` in-band | proposta | #1342 |

Il piano parte da A10, poi la traccia A13 e le modifiche A11 e A12 (A14 in
parallelo). Seguono A0 e A1, A2 e A4 in parallelo, quindi A3, A5 e A6. A7 e
A8 sono indipendenti. **A5 e A6 seguono A2 e A4.** L'ADR-0116 resta
**proposto** per il disegno complessivo. La tabella indica le parti integrate.

Il reset del menu alla compattazione segue #1118. Per il recall, la prova di
#1119 verifica sul gateway che il budget chiuda la richiesta HTTP lenta
all'embedder, mantenga il ripiego testuale e scarti un vettore arrivato dopo
la scadenza. Il collaudo su Muffin Test resta L3. La configurabilità di tempi
e cooldown segue #1145. Il limite della catena di ripieghi segue #1116.

Il contesto del primo incontro (#1057) e i
[probe di carattere](../../evals/character/README.md) per il saluto al primo
incontro e con un filo precedente (#1189) sono su `dev`. Il collaudo segue
[#1083](https://github.com/muffin-project/muffin-agent/issues/1083).

## Workstream B — Latenza

Spostare il tempo dal «preparando il contesto» al tempo vero (modello, rete,
tool).

| Slice | Che cosa | Dipende da | Stato | Claim |
|---|---|---|---|---|
| B1 | xAI con `reasoning_effort`, tool di sola lettura in parallelo, stato onesto su Telegram | — | su dev | #1050 |
| B2 | Cache del prefisso: sono **A13, A11, A12** e **A2** (menu stabile, finestra a gradini, filo append-only) | A13 | proposta | — |
| B4 | Latenza di `memory_search`: è **A14** | — | su dev | #1061 |
| B3 | Il catalogo ChatGPT non si interroga sotto l'etichetta «preparando» né quando l'anello attivo è xAI | — | su dev | #1088 |

La prova sintetica copre anello xAI sano, passaggio al fallback configurato,
cache fredda e calda, ragionamento adattivo e richiesta esplicita del catalogo.
Resta da verificare il giro sul bot di test (L3).

## Workstream C — Proattività e salienza (design in revisione)

Muffin decide da sé se parlare, cosa conta e come adattare i riti; i rail
(privacy, quiet hours, budget) sono invarianti, il resto è giudizio del modello.
Il design richiede un emendamento ad ADR-0028. Gli esiti D6, D8 e D9
sono in [proattività e salienza](../design/proactivity-salience-design.md#decisioni-registrate).

| Slice | Che cosa | Dipende da | Stato | Claim |
|---|---|---|---|---|
| C1 | Eval harness con gli scenari di proattività e la baseline della fondazione v3 *prima* del meccanismo. PR #1294 chiusa 2026-12-29: superficie senza uso quotidiano dimostrato, baseline #1089 ancora aperta | A0 | proposta | — |
| C2 | Segnali tipizzati per evento (routine/singolare, peso, delicato, filo aperto) in **shadow**, con la calibrazione per famiglia | C1; D1 dell'owner | proposta | #1090 |
| C3 | Routine personali che leggono i segnali: anteprima locale del buongiorno su Muffin Test, poi una routine reale | C2, A5; D8 | proposta | #1091 |
| C4 | Considerazione proattiva con diario delle iniziative; emendamento ADR-0028 | C3; applica D6 e D9 | proposta | — |
| C5 | ADR «la proattività è una considerazione del modello, i rail sono invarianti»; aggiornamento H3/H5 in `docs/product/COGNITIVE-DESIGN.md` | C4 | proposta | — |

Il calcolo dei segnali per le routine private e le fixture di salienza di
#1060 sono su `dev`. Restano la baseline complessiva di C1 (#1089) e la
calibrazione per famiglia di C2 (#1157). La routine al risveglio segue il
supporto ai trigger a evento ([#1183](https://github.com/muffin-project/muffin-agent/issues/1183)).
Il seguito D4 [#1160](https://github.com/muffin-project/muffin-agent/issues/1160)
usa la data di creazione e le parole verificate del turno di origine per le
routine private. La fixture L1 `evals/salience/routine-creation.test.ts` controlla
il contesto ricevuto dal modello, la separazione tra destinatari e il ripiego
per le righe senza testo verificabile.

Per [#1091](https://github.com/muffin-project/muffin-agent/issues/1091) il
[recupero delle routine giornaliere](../evidence/routine-local-day-2026-12-12.md)
copre il vincolo esplicito di una consegna per giorno locale (#1267). La prova
L1 usa gateway compilato, provider e Bot API simulati e controlla gli orari
di Roma, Nuuk e Lord Howe al cambio dell'ora. Verifica anche il riavvio
dopo un errore di scrittura subito dopo `wait` e la scadenza a mezzanotte
fra due tentativi Telegram o durante l'attesa del lock SQLite, prima di
aprire il Work o di inviare la risposta su terminale, Telegram e Discord.
La verifica include la revoca del canale mentre SQLite attende e due
processi che riprendono lo stesso invio Telegram. Dopo il riavvio controlla
anche il cambio del destinatario e la ricevuta di un messaggio parziale.
Il vincolo sull'account vale per la singola risposta. Ogni nuova occorrenza
risolve di nuovo l'alias del canale.
La prova con due istanze sulla stessa Home copre anche il rifiuto tardivo
di Discord e due tentativi che scadono insieme a mezzanotte.
Per Telegram la registrazione finale rilegge le parti del messaggio.
La conferma dell'intero testo prevale sul risultato parziale già letto
dall'altra istanza.
L'anteprima e la prova su una routine reale di C3 restano da fare.

## Workstream D — Fondamenta agentiche (Muffin vive nel computer)

Per #740 ([ADR-0120](../decisions/0120-ordinary-work-approval.md)) la prova locale in `agent/delega.test.ts` riprende lo stesso Work
interattivo con una concessione di lettura, verifica la richiesta di conferma
per un nuovo effetto e riprova la lettura dopo la revoca. La regola per le
approvazioni dei job (#1231) vale anche in presenza di una modalità storica.
L1 in `interactive-work-740.accept.ts` verifica sul gateway compilato che il
consenso dell’owner dopo il riavvio valga una volta e che la CLI e Telegram
lascino aperta la domanda successiva. La rimozione di `/new` resta in A6.
Per #1013 il gateway ricontrolla la risposta registrata anche se il
segnale di ripresa si perde. La stessa prova interrompe il gateway fra le
due scritture e verifica una sola esecuzione dopo il riavvio, senza un
secondo tocco. La scansione prosegue oltre le prime 50 attese. Un tocco
anticipato, una conferma Telegram in ritardo o un nuovo tentativo dopo un
429 lasciano visibili i pulsanti della domanda successiva sullo stesso
messaggio.
Per due domande contemporanee (#745, #741), ogni azione conserva i propri
pulsanti anche se il gateway riparte prima della decisione o perde un edit.
Le domande in sequenza continuano a usare lo stesso messaggio
([ADR-0121](../decisions/0121-concurrent-telegram-approvals.md)).

Progetti concessi, checkpoint, una corsia `exec`, file v2, processi, artefatti,
coding su un progetto, poi pubblicazione. L'ADR-0117 supera ADR-0027 e aggiorna
ADR-0091. L'owner ha deciso il 01/12/2026 (D-1…D-7, #1064): coding loop proprio
con delega dei lavori grossi;
lettura della home senza segreti, scrittura solo nei progetti concessi;
auto-allow dei comandi nei progetti concessi, in sandbox, con checkpoint;
worktree di default; rete per progetto e card per push e PR, con il suo account
GitHub; più CLI esterne dietro adattatori sostituibili, subagent nativi dopo.

| Slice | Che cosa | Dipende da | Stato | Claim |
|---|---|---|---|---|
| F0 | ADR «Muffin vive nel computer» con threat model | — | su dev | #1064 |
| F1 | Progetti e grant, diagnosi delle concessioni indisponibili (#1188) | F0 | su dev | #1065 |
| F2 | Checkpoint git ombra, `muffin undo` e `/annulla` | F1 | su dev | #1056 |
| F2 follow-up | [Costo dei checkpoint su workspace sintetici](../evidence/checkpoint-cost-1122.md) | F2 | misurato su Cloud, L3 aperto | [#1122](https://github.com/muffin-project/muffin-agent/issues/1122) |
| F3 | Harness coding minimale: `coding_run` sandboxed con grant sessione workspace / grant progetto, catalogo coding sempre visibile, checkpoint shadow-git unico per radice esatta, repo registrati, clone solo remoto https, worktree per task dalla base rilevata da origin/HEAD, configurabile per progetto (`muffin progetto base`), override del task vincente, indeterminabile rifiutata. Sostituisce #1068 (chiusa con rimando). Delegate fuori slice | F1, F2; #1014 | deciso | #1339 |
| F4 | Rete per progetto. Congelata 2026-12-29: PR #1148 chiusa (gamba positiva mai funzionata, rimuoveva un lucchetto globale); riaprire solo dopo spike sul proxy | F3 | proposta | — |
| F5 | Tool file v2 | F1 | su dev | #1055 |
| F6 | Contesto isolato e nota esplicita alla ripresa di un Work di progetto dal terminale. Gli appunti condivisi tra Work richiedono una decisione su lettura, identità e concessione. La lettura automatica di `AGENTS.md` richiede un'apertura vincolata alla directory concessa. La modalità piano dipende dal passaggio autorizzato da sola lettura a esecuzione (F3) | F1 | proposta | #1101 |
| F7 | Git host e worktree. I Work conversazionali selezionano un checkout già concesso e rifiutano i depositi Git bare riconoscibili. La creazione per Work resta aperta. L'esecuzione sullo scratch richiede il confine F3. [Evidenza](../evidence/f7-worktree-boundary-2026-12-04.md) | F1, F3 per esecuzione | deciso | #1102 |
| F8 | Processi in background | F3 | proposta | — |
| F9 | Il proprietario può registrare o rileggere una ricevuta di un Work privato terminato dal terminale, indicando Work e sessione. Può confrontare il file corrente con la ricevuta e leggerne una coda limitata quando corrisponde alla versione registrata. Restano aperti la creazione guidata dal modello, i Work su progetto, l’acquisizione da MCP, l’esportazione e la consegna. PR #1290 chiusa 2026-12-29: nessun produttore MCP reale, retention da decidere prima. | F1 | proposta | #1104 |
| F10 | Pubblica: push e PR (#665). Congelata 2026-12-29: PR #1150 chiusa (dipende da F7 inesistente); design e test restano sul branch | F7 | proposta | — |
| F11 | Coding end-to-end con una PR vera (#970) | F10 | proposta | — |
| F12 | Subagent e harness esterno (#1171). Congelata 2026-12-29: PR #1153 chiusa (wrap di CLI complete mai provato live); delega futura su interfacce stabili con spike L3 | F11 | proposta | — |
| F13 | Linux / homelab: sandbox e nodo remoto | F3 | proposta | — |
| F2, seguito | [Copertura dei repository Git annidati](../architecture/MUFFIN-HOME.md#h-effect-recovery--undo). La verifica con fixture sintetica controlla il gitlink, l'omissione e il ripristino dei soli percorsi dichiarati. L3 resta da verificare | F2 | aperto | #1121 |

Ordine consigliato dal design: F0 → F1 → F2 → F3 → F5 → F6 → F7 → F9 → F8 → F4
→ F10 → F11 → F12 → F13. F2, F5, F6 e F9 sono indipendenti fra loro dopo F1 e
possono andare in parallelo. Le dipendenze oltre F1 sono l'ordine consigliato,
non vincoli verificati: chi prende una slice le riconferma sul codice.

La lettura GitHub di #665 ha un grant di repository e una credenziale dedicati.
La pubblicazione resta nella slice F10. La prova di autorizzazione reale resta
aperta dopo l'accettazione con fixture.

Per il collegamento da Telegram, la scheda usa un contratto unico per stato,
consenso esterno, verifica e scollegamento. Il primo adapter riusa il grant
GitHub in sola lettura. Il menu può renderizzare lo stato e inviare le azioni
tipizzate. Il completamento nel browser richiede una GitHub App autorizzata e
la verifica della sua installazione sul repository scelto.

Per #968, la [vista dei connettori](../user/CONNECTIONS.md) distingue la
configurazione locale dalla verifica esplicita di accesso per servizio.
La vista privata e la CLI usano la stessa proiezione senza identificatori
personali. [Confronto e prove](../evidence/service-connections-2026-12-22.md).
Il pulsante [Verifica accesso](../evidence/telegram-connection-checks-2026-12-22.md)
sulla scheda confermata permette al proprietario di controllare GitHub,
Gmail o Calendar una volta. Funziona solo nella conversazione privata e
sulla selezione corrente. L'esito riguarda quel controllo.
Resta da provare il riscontro di un errore durante il lavoro e la ripresa
dopo il rinnovo del consenso, anche con un servizio reale autorizzato.

## Workstream U — Stato dell'attività (ADR-0118)

Sapere sempre cosa sta facendo Muffin: stati chiusi derivati da righe e da
eventi, un solo messaggio di stato, un registro del lavoro staccato con avviso
alla chat di origine, notifiche quiete di default.

| Slice | Che cosa | Dipende da | Stato | Claim |
|---|---|---|---|---|
| U1 | Proiezione di sola lettura (`core/activity`), `/stato`, riga in `muffin status` | — | su dev | #1072 |
| U1, dettaglio | Riepilogo in chat e apertura del singolo Work per ID nella superficie autorizzata | U1 | deciso | #1110 |
| U1, scorciatoia | Durante un turno Telegram attivo, `/stato` legge il riepilogo senza bloccare `/stop` | U1 | in verifica | #1265 |
| U2 | Presa d'atto con `react` e `ack` per canale | A8 | proposta | — |
| U3 | Registro del lavoro staccato e notifica di fine alla chat di origine | — | su dev | #1142 |
| U4 | Contatore «N in corso · M aspetta te» al prompt successivo, dalla proiezione di U1 | U1 | su dev | #1143 |
| U5 | Coda e preamboli Telegram silenziosi con `notifications: important\|all` (default `important`) | — | su dev | #1141 |

Per #1110 resta separata la prova L3 su installazione e client reali, da
eseguire dopo la review e la CI del candidato. Copre domanda naturale, apertura
del singolo Work e aggiornamento dello stato su terminale e Telegram.

Per completare il percorso del lavoro staccato restano i produttori F8/F12
e la lettura del registro nelle viste di attività (#1112, #1113).

## Inferenza locale e modelli ausiliari

Il [tracker dell'inferenza locale](https://github.com/muffin-project/muffin-agent/issues/1179)
segue `auth:'none'` (#1071), rilevamento e fallback locale (#1147), modelli
ausiliari per compito (#1067) e giudice System One locale (#1149), tutti
integrati. Il giudice locale è facoltativo e supporta il tipo `score` del
contratto. Restano il confronto con il giudice ospitato (#1158) e la
calibrazione di `score` (#1162). La [guida all'inferenza locale](../user/LOCAL-INFERENCE.md)
descrive la configurazione.

## Workstream E — Homelab e voce

Satelliti vocali, bridge Home Assistant, hardware: **vive in un repository
separato**. Qui restano solo le ADR di `muffin-agent` che servono (la Home che si
sposta, l'identità di un ingresso di rete, la voce come surface, ciò che si dice
ad alta voce come egress, un evento di casa come risveglio). Le fasi 0–1 non
toccano `muffin-agent`; le ADR si scrivono durante la fase 1 e si implementano
**dopo v0**. La prima fetta subito dopo v0 comprende le ADR e la surface
voce, secondo [H-D7](https://github.com/muffin-project/muffin-agent/issues/1129).
Le scelte di deployment, integrazione e autorizzazione della voce sono in
[architettura homelab](../design/homelab-architecture.md#decisioni-registrate).

## Aggiornamenti dalle superfici

1. [#664](https://github.com/muffin-project/muffin-agent/issues/664) (congelato 2026-12-29 in attesa di decisione owner su #1195: update da DM non provato live, terminale già su dev) porta lo
   stesso updater su terminale, Telegram privato e Discord privato. Una
   richiesta esplicita del proprietario autenticato usa il canale configurato
   o indicato nella richiesta. Registra un solo aggiornamento in corso e
   conserva l'esito durante il riavvio del gateway. I gruppi e gli altri
   utenti restano fuori da questa autorità. Il deployment Docker segue il
   contratto di [#765](https://github.com/muffin-project/muffin-agent/issues/765).
   Dopo S1, il [fixture S2 di identità e ripristino](../evidence/docker-s2-image-activation-2026-12-04.md)
   è ripetibile offline. Attivazione e rollback su Docker restano `NOT_RUN`.
2. [#602](https://github.com/muffin-project/muffin-agent/issues/602) usa il
   percorso degli eventi di [#605](https://github.com/muffin-project/muffin-agent/issues/605).
   Dopo il primo avvio verificato della nuova versione, Muffin invia un breve
   messaggio su cosa cambia nell'uso quotidiano. Se non c'è una destinazione
   privata raggiungibile, l'esito rimane disponibile alla prossima apertura.
   Riavvio sullo stesso SHA, aggiornamento fallito e rollback hanno esiti
   distinti. I test su Muffin Test verificano una sola notifica per passaggio
   di versione e le regole del canale di destinazione.

## Lettura della posta

Per [#871](https://github.com/muffin-project/muffin-agent/issues/871), la
prima fetta locale legge un campione dei metadati Gmail da una sola casella
selezionata. Il consenso è manuale. La [guida Gmail](../user/GMAIL.md)
descrive il contratto. Ricerca e lettura dei thread restano aperte; il
trasporto MCP remoto segue [#673](https://github.com/muffin-project/muffin-agent/issues/673).

## Risultati MCP

Per #968, la [verifica dei server locali](../evidence/mcp-discovery-2026-12-22.md)
copre anche l'avvio e la lettura delle definizioni. Un server indisponibile
rilascia il trasporto senza registrare strumenti parziali. Se un cursore si
ripete, la verifica si ferma anche quando la prima pagina coincide con le
definizioni già approvate. Dalla CLI
`muffin mcp list --verify NAME` controlla il solo programma scelto. L'audit
di tutti i programmi resta disponibile omettendo il nome.

La prima slice di [#725](https://github.com/muffin-project/muffin-agent/issues/725)
conserva i tipi restituiti dal server stdio e mostra al modello testo limitato
e indicatori per i contenuti ricchi, nello stesso recinto di provenienza. La
prova usa un server locale sintetico. Il collegamento ai Work Artifact segue
la slice F9 ([#1104](https://github.com/muffin-project/muffin-agent/issues/1104)).

## Workstream S — Stato owner/sé e contesto dinamico (direzione 2026-12-29)

Ogni turno owner parte da una realtà compilata, non solo dalla cronologia:
asserzioni di stato strette per dimensione (`state_assertions`, migrazione
v15) con `source_kind` detto/letto/osservato/intuito/derivato, provenienza
obbligatoria, confidenza calcolata e mai renderizzata come numero, revisione
pesata per autorità (una fonte debole non ritira una forte: conflitto
visibile), proiezione pura con audience fail-closed e compilatore con budget
nella sezione semantica `state` tra memoria e runtime. Il tier peggiore
proiettato alza il soffitto di taint del turno — anche per le voci omesse
per budget dal blocco renderizzato: conservativo, mai sotto il tier di
ciò che la proiezione ha considerato. `availability` è derivata in
proiezione, mai scritta; il circadiano scrive la finestra di sonno stimata
come `intuited`, marcata ipotesi. Produttori: estrazione dimensionata e
`memory_propose` dimensionato attraverso l'unico writer semantico, più il
produttore circadiano deterministico nel consolidamento.

| Slice | Che cosa | Dipende da | Dimostra (L1) | Stato | Claim |
|---|---|---|---|---|---|
| S1 | Stato owner/sé + dynamic context, fette 0–4: schema/store/proiezione, compilatore e iniezione nel turno, writer detto + gate autorità + correzione, intuito circadiano e propose dimensionato | — | `evals/acceptance/scenarios/c-state.accept.ts`: (a) impegno detto in sessione A modula un turno fresco con query non correlata, (b) intuito marcato ipotesi, (e) conflitto debole-vs-forte visibile e non sovrascritto; (c) correzione con storia in `core/memory/state-ingest.test.ts`; feature map dimensioni×stanze in `core/state/state.test.ts` | su dev | #1304 |

Stato onesto: L1 come sopra; (d) finestra verbatim ridotta e budget totale
sono la fetta 5, non in questa PR — la finestra resta 40 messaggi finché lo
stato non porta la continuità in uso reale. L3 **NOT_RUN**: servono merge su
`dev`, installazione sul bot di test e tre giorni d'uso (brief mattutino che
usa lo stato reale, deviazione da routine motivata dallo stato registrata).
La riga passa a `su dev` solo col merge, come ogni altra riga di questo piano.

| Slice | Che cosa | Dipende da | Dimostra (L1) | Stato | Claim |
|---|---|---|---|---|---|
| S2 | Room/audience risolta una volta all'ingresso (superficie+thread+audience+modalità+ceiling+replyBudget, snapshot sul record), gate privacy pre-contesto per sezione, main+side Telegram veri (sessione `owner:telegram:<chat>#<thread>`, admission thread provato, `/new` per stanza), condivisione esplicita owner-only per-tenant revocabile (`state_share`), budget anti-muro soft/hard misurato su counters/receipt senza troncamento; fette 2a–2e, 2f (creazione side da Muffin) fuori | S1 | `agent/loop/room-leakage.test.ts`: canary stato/pinned/overlay/history presenti in main+side, assenti da transcript provider gruppo/topic/direct-non-verificato/routine-altri, routine→side con stato, share/revoke e muro misurato non tagliato; matrice dimensioni×stanze in `core/state/share.test.ts` (inner/company mai in gruppo anche forzati, place senza detail, availability grossolana solo se condivisa); risoluzione/snapshot/budget in `core/surface/room.test.ts`; producer in `agent/tools/state-share.test.ts` | proposta | #1308 |

Stato onesto S2: L1 come sopra. L3 **NOT_RUN**: servono merge su `dev`,
installazione sul bot di test e uso vero main+side/gruppo (topic creato
dall'owner nel client; la creazione da Muffin è la fetta 2f separabile, non
in questa PR). Residui dichiarati: membri gruppo sconosciuti = pubblico
(nessuna lista membri), nuovo membro eredita history/recall di gruppo
precedenti, Discord congelato, voce slice 5, judge gruppi slice 4.
Residuo `state_share`: il nome detto dall'owner e il tenant risolto
(`target_tenant`) non sono legati da nessuna fonte autorevole — il binding
lega le parole dell'owner a dimensione/azione/nome, ma la risoluzione
nome→tenant resta del modello, e un gruppo omonimo o un id sbagliato non
vengono intercettati dal codice. La mitigazione in S2 è la card di
approvazione, che mostra nome e id tenant insieme a dimensione e azione:
è l'owner a verificare l'id prima di approvare. Un registro dei gruppi
noti (nome→tenant da ingress verificato) è fuori scope S2 e resta lavoro
futuro dichiarato, non un meccanismo presente. La riga
passa a `su dev` solo col merge.

| Slice | Che cosa | Dipende da | Dimostra (L1) | Stato | Claim |
|---|---|---|---|---|---|
| S3 | Routine con giudizio + ancore + brief mattutino: `deviation_policy` tipizzata su jobs (default `never`, solo owner), candidato deterministico da stato compilato/fatti carichi detti (intuito solo adapt, mai skip), deliberazione nel turno con dichiarazione strutturata applicata dal codice, ledger `routine_deviations` con motivo+id segnali, feedback owner accepted/false-alarm/should-have-told (tool + CLI), metriche wakes/giorno·accepted%·falsi allarmi·costo/giorno (`muffin observe --metrics`), ancore risveglio/sera/sonno stimato deterministiche idempotenti sul tick esistente (sonno → consolidamento `sleep_anchor`), brief come famiglia routine con fonti pre-raccolte e degradazione dichiarata, consegna solo owner-private | S1, S2 | `evals/salience/routine-deviation.test.ts`: mattina dopo rottura → skip senza messaggio + riga ledger, adapt senza canary, controlli never/giorno ordinario/gruppo/adapt-non-salta, brief con fonti e degradazione, brief a gruppo senza fonti; `core/scheduler/routine-judgment.test.ts`: detector, ledger/feedback/metriche, ancore idempotenti/missed, wiring tick+pausa | proposta | #1311 |

Stato onesto S3: L1 come sopra; falsificazione wiring verificata (gate
spento → scenario rottura rosso, routine gira non modificata). L3
**NOT_RUN**: servono merge su `dev`, installazione sul bot di test e uso
vero (brief mattutino reale, deviazione motivata dallo stato registrata,
feedback owner). Residui dichiarati: il brief resta agganciato al cron
owner (fallback), l'ancora risveglio registra ma non fa partire il brief
in anticipo; sera è l'ancora più debole (quiet-start −2h senza ora
owner); nessuna calibrazione soglie finché i verdetti veri non esistono;
consolidamento notturno = passaggio bounded esistente, niente dreaming
generativo. La riga passa a `su dev` solo col merge.

| Slice | Che cosa | Dipende da | Dimostra (L1) | Stato | Claim |
|---|---|---|---|---|---|
| S4 | Judge di intervento gruppi su soli indirizzati (4a–4c, ADR-0122): verdetto speak/silence/move-private dichiarato dal modello nel turno e applicato da rail deterministici (comando/reply mai silenzio, silenzio solo menzione incidentale/già risposta, cooldown + tetti), registro verdetti senza contenuto, move-private a DM owner fissa e riverificata, journaled/idempotente con citazione fenced tier-2 e deviazione leggera senza annuncio in gruppo, denominatore indirizzati/ignorati aggregato, metriche + feedback owner (`group_feedback`, `muffin observe --metrics/--group-feedback`); 4d spontaneo non indirizzato fuori scope, opt-in/shadow separata | S2 | `core/surface/group-intervention.test.ts` + `agent/group-intervention-settle.test.ts`: rail, silenzio registrato senza corpo, move con canary assente dal gruppo e citazione fenced in DM, replay idempotente, destinazione rifiutata terminale, drain post-crash, feedback compatibile/immutabile, metriche dai registri; acceptance F8 in `evals/acceptance/scenarios/f-gruppi.accept.ts` sul gateway vero | proposta | #1315 |

Stato onesto S4: L1 come sopra. L3 **NOT_RUN**: servono merge su
`dev`, installazione sul bot di test e uso vero in gruppo (menzione
incidentale taciuta, tema privato spostato senza annuncio, feedback
owner sui verdetti). Residui dichiarati: soglie cooldown/tetti da
calibrare sui verdetti veri; un messaggio di approvazione già aperto
in stanza resta visibile anche con verdetto silence; 4d non decisa.
La riga passa a `su dev` solo col merge.

| Slice | Che cosa | Dipende da | Dimostra (L1) | Stato | Claim |
|---|---|---|---|---|---|
| S5 | Voce in uscita async su Telegram: sintesi locale Piper (`core/audio/sintetizza.ts`, speculare a `trascrivi.ts`: prerequisiti dichiarati, niente installato/scaricato, testo su stdin) → Ogg/Opus via ffmpeg → `sendVoiceWithReceipt`; policy deterministica (`core/audio/voce-uscita.ts`) solo stanza owner-private con binding owner vivo, solo specchio vocale o richiesta esplicita, tetto 600 caratteri parlati, testo sempre consegnato accanto, `record_voice` durante la sintesi, fallback testo+motivo+rimedio, config `audio.tts` (assente = spenta dichiarata in doctor, smoke di sintesi quando pronta), stats uscita senza contenuto (`voice-out-last.json`); modality room dal fatto «ha parlato» (kind voice non inoltrato), non dal blocco audio: il vocale trascritto in locale leggeva `text`. Fuori: cloud TTS, clonazione, voce in gruppo, realtime/streaming, routine vocali | S2, C3 | `connectors/telegram/voice-out.test.ts`: vocale DM owner trascritto in locale → testo + bolla `sendVoice` con receipt, replay senza seconda bolla, richiesta esplicita parla, vocale in gruppo e DM non owner solo testo (canary gate), sintesi fallita → testo+motivo+rimedio, `audio.tts` assente specchio silenzioso/richiesta avvisata, oltre tetto solo testo registrato; `core/audio/sintetizza.test.ts` + `voce-uscita.test.ts`: rimedi, stdin mai argv, gate stanza; doctor spenta/mancante/pronta con smoke | proposta | #1319 |

Stato onesto S5: L1 come sopra. L3 **NOT_RUN**: servono merge su `dev`,
installazione sul bot di test con Piper e voce italiana veri sulla
macchina dell'owner, e uso vero — su 10 scambi vocali in DM, se le bolle
non vengono ascoltate almeno metà delle volte o il tempo vocale→bolla è
percepibilmente peggiore del testo, lo specchio si spegne e resta la sola
richiesta esplicita; se la voce Piper italiana è inaccettabile
all'ascolto, la manopola è il provider dichiarato, non il realtime.
Residui dichiarati: un crash fra testo consegnato e bolla perde la bolla
(mai la risposta); un vocale che continua un turno precedente eredita la
room di quel turno e non fa scattare lo specchio; la richiesta esplicita
si legge sul testo composto del turno (solo dentro owner-private può
allargare la modalità, mai il pubblico). La riga passa a `su dev` solo
col merge.

| S6 | Proattività da ancora (System1/2, research 2026-12-29): sensori deterministici esistenti (ancore risveglio/sera, impegni datati, candidato stato S3), niente polling LLM; rail unici da `decideProactive` (tier/lineage/budget/quiet — risveglio osservato batte solo quiet e solo dentro la finestra ancora 4h (`anchor_at` preservato tra retry defer; retry wake oltre finestra = silenzio `stale`, `ownerAwake` scade con la finestra)) + owner-private, mai una copia; segnali filtrati uno a uno (tainted in testa non blocca il pulito dietro), dedup segnale condiviso e cooldown una speak-first/giorno tra ancore; defer budget/quiet/privacy ritentabile sul tick ancora, scade con la sua data locale e, per wake, con la finestra ancora; giudizio SHARE/SILENZIO del modello nel turno con costi asimmetrici nel contratto e ragioni accoppiate; risveglio+brief armato = claim+pull atomici, ack solo dopo pull riuscito e mai per brief silent, candidato skip-strength o cooldown dell’altra ancora (niente pull, silenzio registrato); sera/non armato = claim+job+attach atomici, rivalidazione unica (`agent/initiative-gate.ts`) a fire/resume/consegna su staleness/expiry/quiet/budget/tier/lineage/privacy/cooldown, cancel in silenzio se l'evidenza cade; ogni finale non-SHARE (ask/error/budget/thrown/cancelled) e ogni resume rifiutato di una preparazione è silenzio registrato nel diario `initiative_decisions`, mai detail consegnato; nella race `claimed` il perdente non consegna e non marca la delivery (la chiude il finale del vincitore, per prepare/brief/owner), settle winner-only, replay consegna vuoto; unificazione dichiarazione routine/gruppi/iniziativa (`core/decision-declaration.ts`) e finestra feedback unica; promozione shadow System One misurata per capability: campione/coverage (ok e decisi dalle righe della capability, globale = minimo)/giorni distinti minimi dichiarati, consumo senza esito blocca, costo atteso sotto la soglia fissa «chiedi sempre», un falso-sicuro = rimuovi subito, verdetto nel report, mai auto-consumo | S3 | `core/scheduler/initiative.test.ts` (rail via gate, dichiarazione accoppiata, finali non-SHARE, defer ritentabile, fault-injection claim/job/attach e claim/pull, dedup/cooldown) + `agent/initiative-run.test.ts` (filtro tainted/lineage, defer retry/expiry, wake retry stale oltre finestra, ack silent/skip/pull-fail, cooldown brief e preparazione, sensore thrown) + `agent/turn-lane-initiative-refused.test.ts` (resume rifiutato: silenzio registrato, mai detail; claimed: perdente senza consegna né mark, diario aperto) + `agent/initiative-gate.test.ts` (matrice rivalidazione, settle a consegna, wiring scheduler: cancel pre-fire senza modello, thrown senza delivery, share una volta; mutazione gate rimossa = rosso verificato) + `core/judgment/report.test.ts` (campione/coverage/capability/senza-esito/falso-sicuro immediato/no-saving) | proposta | #1329 |

Stato onesto S6: L1 come sopra. L3 **NOT_RUN**: servono merge su `dev`,
installazione sul bot di test e uso vero (brief anticipato al risveglio
reale, sera con/senza segnale, feedback owner sui verdetti). Ordine
System1/2 residuo dichiarato, non in questa PR: unificazione
ledger/confidenza/sensibilità/label oltre dichiarazione+feedback;
attesa misurata gruppi oltre la riga di contratto (prematurità da
feedback); routing tier/effort per compito e tool deferred;
calibrazione recettività p_accept per contesto dai ledger — soglie
dinamiche solo dopo calibrazione, altrimenti resta la fissa.
Calibrazione System 1 dai ledger storici locali (audit Mac 2026-12-29,
sola lettura): `~/.muffin/muffin.db` attivo (lane main openrouter/free,
cooldown auth grok/chatgpt) e DB muffin.ai `~/dev/Muffin` con
proactive/group/agreement/voice ledger — prima export aggregato senza
testi (conteggi/date/esiti per contesto), import a strati con
provenienza `muffin.ai:<tabella>:<id>` e audience per record, ambiguo =
privato owner mai gruppo, segreti mai importati. Gateway test sul Mac:
giorni di test vecchio/nuovo con latenza reale e eval dai fallimenti
veri prima di promuovere soglie o dichiarare L3. La riga passa a
`su dev` solo col merge.

Import S1 + shadow prep (slice/import-audience-gate, su dev con #1338): audience
per-record su episodi/fatti/chunk (NULL legacy deriva da tenant, ambiguo =
privato-owner, derivati = più restrittiva, import solo restringe), gate
pre-contesto/pre-ranking in recall (FTS in SQL, partizioni vettoriali per
audience, grafo/pinned/vicinato/successor), canary cross-audience stesso
tenant in `core/memory/audience-leak.test.ts`. Materiale di gruppo
visibile nella DM privata owner (decisione owner 2026-12-30, ogni
gruppo, tutti i canali inclusi recent-events/deviation); materiale
direct di altri resta fuori dalla stanza owner e nessun gruppo vede
privato o altri gruppi. Nessun contenuto importato: censimento S0 e slice contenuto
restano fuori. Ledger shadow System 1 congelato coi costi ratificati
(proattivo 5:2 p*≈0,71, gruppo 10:2 p*≈0,83, baseline 0,5) in
`core/scheduler/system1-shadow.ts`: registra candidati anche soppressi,
niente testi/id canale, nessun lettore nel percorso live, orologio 14
giorni NON partito (manca il producer di score su uso vero).

### Corsia commodity/breadth (priorità owner 2026-12-29)

Uno slot commodity alla volta accanto alle slice entità, WIP totale max 3,
criterio uso quotidiano. C1: README/installer/update onesti sul canale —
default `dev` (canale attivo pre-alpha), `main` solo promozione owner, mai
installare la linea sbagliata in silenzio (su dev, PR #1310). C2:
`/riavvia`/`/aggiorna` solo DM owner, deterministici pre-modello,
anteprima canale+SHA, conferma legata allo SHA con scadenza, esecuzione
fuori dal gateway (#1312, L3 NOT_RUN). C3: voce in ingresso affidabile
(#1316) — provisioning modello solo con consenso registrato
(`surface enable --download-voice-model`) o dichiarazione onesta a
enable/doctor, smoke di trascrizione vera in doctor, timing per stadio
senza contenuto con ultimo vocale in doctor, sonda catalogo autenticata e
`audio.mode` auto|local|direct, deadline da durata dichiarata e ack onesto
se l'elaborazione è lunga; L3 NOT_RUN (vocali veri sulla macchina
dell'owner). C4: browser read-only statico (#1320) — lettore pubblico
senza login/cookie/JavaScript: tetto grezzo HTML 2M caratteri separato
dal tetto di output 50k (articolo oltre il vecchio taglio recuperato
dall'estrazione locale), charset dichiarato/meta/BOM rispettato, sniff
HTML solo su content-type generico, esito dichiarato
estratto/grezzo/guscio-sospetto (guscio JS = «non letto», mai riassunto),
nessun testo del server fuori dal fence, fallback sulle risposte DNS già
validate; L3 NOT_RUN (link vero mandato su Telegram + guscio JS onesto,
dopo merge su `dev` e installazione sul bot di test). Browser headless
solo se la misura sui link veri mostra gusci dominanti, con disegno
egress proprio. C5: connettori guidati da DM (#1327) — `/connetti` alias di
`/connettori`, catalogo in parole semplici con permessi/autorità dichiarati,
avvio guidato con link ufficiali e passo manuale residuo dichiarato (niente
segreti in chat, nessuna GitHub App/client Google registrato ancora),
scollegamento locale a ticket monouso con conferma e ricevuta, canary
gruppo/non-owner; L3 NOT_RUN. Poi MCP remoto read, spike subagente. Browser interattivo generale
(#1336, scelta owner prima di C9 connettori): Chromium dedicato visibile
con profilo isolato via CDP senza nuove dipendenze, domini del task
dichiarati all'apertura (approvazione owner legata all'intera lista
normalizzata via approvalScope, https/domini pubblici soltanto, matching
egress riusato), navigazione/click/form/download/upload con check host
corrente pre-azione, guard di navigazione CDP e popup fuori lista
chiusi, stato tempo reale e stop/pausa/controllo da DM owner
(`/browser`, vai da fuori lista richiede rientro owner o stop),
login/MFA/CAPTCHA sempre owner con handoff deterministico (OTP, toggle
password e frame sensibili inclusi), segreti mai nel modello/ricevute
(host soltanto, checkpoint senza query, atomico e validato, azioni
possibly-done mai ripetute senza conferma owner), contenuto web fence
tier-3 download inclusi, ricevute azioni e checkpoint con ripresa che
rispetta lo stato salvato.
Chromium assente: capability `interactive-browser` bloccata nel catalogo
+ finding doctor needs-owner, niente download silenzioso. L3 NOT_RUN
(serve Chromium vero sulla macchina owner + bot test).

| Slice | Che cosa | Dipende da | Dimostra (L1) | Stato | Claim |
|---|---|---|---|---|---|
| C6 | Capability plugin auto-installate + doctor in parole semplici (#1323, fetta 1): manifest tipizzato pinnato (URL https + sha256 + byte, host dichiarati, autorità dichiarata, licenza), consenso esplicito legato all'hash della proposta (senza sì: nessun download, nessuna scrittura), install atomico in `<home>/capabilities/` con staging, tetto dimensione, checksum, smoke, ricevute senza contenuti, enable/disable/remove/update (autorità allargata = nuovo sì), CLI `muffin capability`, finding doctor ready/can-fix/needs-owner con azione tappabile e sezione «In parole semplici». Catalogo spedito: solo `piper-voice` bloccata su decisione licenza (motore GPL-3.0, voce da verificare) e pacchetto piattaforma non pinnato — nessuna URL/checksum inventati. Fuori: estrazione archivi/wheel, superficie pulsante Telegram, classificazione di tutti i check doctor, grant per-capability nel kernel (dettaglio e fette successive in `docs/architecture/EXTENSIONS.md` §13) | S5 | `core/capabilities/capabilities.test.ts`: no consenso → nulla, consenso altra proposta rifiutato, checksum errato → rifiuto senza file, install/smoke reale su fixture, toggle/remove, update con autorità allargata e smoke fallito con rollback, doctor ready/can-fix/needs-owner senza gergo, autorità exec esigita per artefatti eseguibili/smoke run (proposta mai sottostimata, installer rifiuta il sottodichiarato), symlink pre-piantati su remove/install/version-dir/receipts/state-tmp rifiutati o riparati senza seguire il link, doctor/enable/list mai ready per manifest bloccato/invalido/piattaforma/autorità che l'installer rifiuterebbe (list coerente con status «Serve te»), installata fuori catalogo visibile in list/status needs-owner con enable rifiutato e disable/remove dal solo stato, enable rifiuta autorità allargata non consentita, URL artefatto con query/fragment rifiutato; `cli/capability.test.ts`: CLI install senza/con `--yes`, Piper bloccata, percorso CLI completo fuori catalogo (list/status/enable/disable/remove), wiring doctor findings (rimuovere il wiring → rosso) | proposta | #1323 |

Stato onesto C6: L1 come sopra, fixture locali e fetcher iniettato — nessun
download vero, nessun Piper vero. L3 **NOT_RUN**: servono merge su `dev`,
decisione licenza dell'owner, manifest Piper con artefatti verificati per
piattaforma (fetta archivi/ambiente Python) e uso vero. La riga passa a
`su dev` solo col merge.

| C7 | TinyASR lane vocale locale shadow (#1331, fetta 1): entry `tinyasr-voice-input` bloccata nel catalogo spedito (fonti ufficiali discordanti sulla licenza: GPL-3.0-or-later sulla scheda modelli Hugging Face, Apache-2.0 nel repository GitHub a `c2e03f2`, verificate 2026-12-29; nessun artefatto/URL/checksum inventato, autorità solo locale), core shadow benchmark `core/audio/shadow-asr.ts` (WER vs riferimento owner, gate dichiarato unico: ≥20 campioni completi, latenza mediana ≤0,8× Whisper, WER mediano non peggiore; testo shadow mai restituito/consumato, fallimento shadow = rifiuto senza eccezione), ricerca + scheda prova Telegram in `docs/evidence/tinyasr-shadow-2026-12-29.md`. Whisper resta consumato e fallback. Fuori: binario per piattaforma pinnato, wrapper C API, cablaggio shadow in produzione, promozione senza verdetto gate + decisione owner | C6 | `core/audio/shadow-asr.test.ts`: WER sostituzione/inserzione/cancellazione e null senza riferimento, gate insufficiente/veloce-ma-peggiore/accurato-ma-lento/campioni senza riferimento esclusi, `runShadow` metriche-solo (testo shadow assente dal risultato) e fallimento senza throw, entry catalogo bloccata senza artefatti/host/autorità outward | proposta | #1331 |

Stato onesto C7: L1 come sopra, runner shadow iniettato nei test — nessun
TinyASR vero eseguito, nessun download, nessun cablaggio nel percorso
vocale. L3 **NOT_RUN**: servono merge su `dev`, licenza chiarita o decisione
owner, artefatti verificati per piattaforma e benchmark sui vocali veri
dell'owner con la scheda prova. La riga passa a `su dev` solo col merge.

| C8 | Stato tempo reale `/riavvia`/`/aggiorna` (#1333, sopra C2): un solo messaggio nella DM owner editato in tempo reale (controllo/scarico/installo/riavvio/pronto/fallito con motivo+rimedio, tempo trascorso, versione prima→dopo se nota, nessuna percentuale inventata; `verifico` è editato e osservabile sulla ripresa al boot, mentre sul percorso updater la verifica è dentro il verdetto di riavvio e si passa da riavvio a pronto/fallito), edit serializzati da lock con ownership e throttle persistito condiviso fra processi (un edit lento non sovrascrive mai il finale, un caller stale consegna il finale e non lo resuscita), stato privato in home (`system-command-status.json`, 0600, chat id mai renderizzato/loggato, tipi validati, motivi sanitizzati inclusi Bearer/ghp/sk/password/token/auth) che sopravvive al riavvio: `begin` scrive stato+inflight sincroni prima della rete e rifiuta un secondo comando live senza spawn, l'updater/`gateway restart` staccati scrivono le fasi reali (step updater, esito verifica) e consegnano solo se il binding owner sigillato coincide ancora, il gateway vivo edita, il nuovo gateway riprende lo stesso messaggio e chiude pronto — per un update solo se la build in esecuzione è esattamente il target (versione ignota/diversa non chiude, anche da timeout/fallito), per un riavvio il boot stesso è l'evidenza — timeout onesto a scadenza (riavvio 5m, update 20m) che non rilascia l'inflight mentre il producer può essere vivo, fallback dichiarato con un solo messaggio finale se l'edit è impossibile, gate DM owner e nessun percorso dal modello invariati | C2 | `cli/system-status.test.ts` (23): sequenza edit un solo messaggio, throttle/bypass e concorrenza watcher, edit lento vs finale, caller stale, begin race/inflight sincrono/rifiuto, persistenza+ripresa, gate versione resume update vs riavvio, timeout con inflight trattenuto e correzione a pronto, fallback edit/send, sanitizzazione estesa, stato corrotto senza throw, lock stale/ownership, binding sigillato detached via HTTP locale; `cli/system-status-wiring.test.ts` (4): surface begin prima dello spawn e secondo comando bloccato senza spawn, boot helper resume/watch solo gateway, producer `cmdUpdate` fasi fetch→scarico/release+npm-ci→installo/flip/riavvio→pronto e step fallito→fallito con rimedio; `agent/comandi.test.ts`, `connectors/telegram/comandi-telegram.test.ts` (canary), `cli/gateway.test.ts` producer restart senza supervisore | proposta | #1333 |

Stato onesto C8: L1 come sopra, API Telegram finta e restart simulato —
nessun edit vero su Telegram, nessun update/riavvio vero della macchina
dell'owner. L3 **NOT_RUN**: servono merge su `dev`, installazione sul bot
di test e `/riavvia` + `/aggiorna` veri dalla DM owner osservando lo
stesso messaggio dall'inizio a pronto, più un caso fallito/timeout vero.
Residui dichiarati: se muoiono sia il gateway sia il processo staccato,
nessun processo vivo può editare il timeout finché qualcosa non riparte
(la ripresa al boot chiude allora); in una finestra REPL senza gateway le
fasi intermedie non vengono editate finché il gateway non torna o il
processo staccato non chiude l'esito. La riga passa a `su dev` solo col
merge.
| C9 | Calendar in un tap, contratto one-tap per gli altri: scheda Calendar scollegata con pulsante **Collega Google Calendar** a ticket monouso (binding DM owner, scadenza 5 minuti come verifica/scollegamento), cosa legge e host esatti dichiarati sulla scheda (`www.googleapis.com`, `oauth2.googleapis.com`), niente passi numerati né link console; tap → `connectCalendarOAuth` esistente, schermata Google nel browser dell'host, messaggio «Ho aperto la schermata Google sul computer di Muffin: dì sì lì», timeout/annullo/rifiuto = testo + **Riprova**, mai terminale; consenso → egress allargato ai soli host dichiarati come effetto del tap (dopo il consenso: annullo/rifiuto non allarga niente, scope allargato rifiutato senza salvare e host aggiunti ripresi), selezione automatica calendario primario (`primary`) + fuso, verifica immediata, ricevuta in chat (cosa legge, da quando, host, scollegare, link revoca); errori con rimedio tappabile dalla tassonomia OAuth; percorso terminale solo recovery operatore fuori da scheda e guide owner; token statico legacy `google_calendar_read_token` rimosso (sessione OAuth unica credenziale); scollegamento dichiara che gli host restano consentiti finché l'owner non li toglie. **Prerequisito fuori codice, non ancora esistente**: client OAuth desktop di Muffin registrato + verifica Google per lo scope sensitive — `shippedCalendarClient` è `null` dichiarato, nessun client_id inventato, nessuna schermata simulata: senza client (spedito o dell'owner già salvato sull'host) la scheda dichiara il blocco in una riga e non offre il pulsante. Riempire quella costante quando registrato/verificato è l'intero cambiamento | C5 | `core/calendar/oauth.test.ts`: consenso simulato → selezione primario+fuso+sessione, scope allargato/rifiuto/annullo → niente salvato e hook egress mai raggiunto, client assente → bloccato senza browser; `core/connections/calendar-connect.test.ts`: tap → host esatti dopo consenso, verifica, ricevuta, annullo senza egress, rollback scope, doppio tap un flusso, tassonomia errori senza terminale; `connectors/telegram/connection-connect.test.ts`: canary gruppo/thread/altra chat/scadenza, doppio tap, Riprova legata, scheda pulsante/bloccata con host; `core/rot/egress-writer.test.ts`: widen owner-tap sigillato e rollback esatto senza toccare wildcard | proposta | #1327 |

Stato onesto C9: L1 come sopra, consenso Google simulato nei test — nessuna
schermata Google vera aperta, nessun client registrato, nessuna verifica
Google avviata. L3 **NOT_RUN**: servono merge su `dev`, client desktop di
Muffin registrato (o client dell'owner sull'host di test), installazione
sul bot di test e tap vero dell'owner con schermata Google e ricevuta
viste in chat; è quello il test del criterio, non i fixture. Fuori scope:
Gmail/GitHub one-tap (decisioni e registrazioni proprie, riusano il
contratto), broker callback ospitato per schermata sul telefono, scrittura
su calendario. La riga passa a `su dev` solo col merge.
| C10 | Reconnect auth in chat (#1342, sopra C9): scheda login ChatGPT/xAI in `/connetti` (righe lista + `/connetti chatgpt`/`/connetti xai`) con pulsante **Ricollega** a ticket monouso opaco (provider solo nel ticket, binding DM owner, scadenza 5 minuti, un solo consenso per Home fra Calendar/ChatGPT/xAI) solo quando il login è `needs-login`; stati onesti senza pulsante per login utilizzabile, rinnovabile da solo, limite piano ChatGPT (ricollegare non lo sblocca) e store illeggibile; catalogo servizi (`github|gmail|calendar|mcp`) non esteso. Tap → schermata provider nel browser dell'host (ChatGPT `signIn` loopback esistente, xAI `beginLocalXaiOAuth`+exchange+save, mai il percorso terminale), host esatti dichiarati sulla scheda (`auth.openai.com`/`api.openai.com`, `auth.x.ai`/`api.x.ai`), `stillAuthorized` riverificato prima di exchange e di ogni salvataggio, impronta non segreta dello stato preparato, pause catena tolte solo per la ref esatta (`secret://chatgpt`/`secret://xai_oauth`), verifica immediata sul catalogo modelli senza inferenza, ricevuta in chat (host, quando, verifica, pause tolte; mai email/token/URL — l'URL authorize ChatGPT non porta `id_token_hint`/`login_hint`/email/token in nessun sign-in (l'opener lo passa come argv, leggibile in `ps`; identità provata dal subject validato) e un checkpoint pending il cui binding cade/abortisce viene ritirato sotto lock, mai promosso dopo), errori tipizzati in parole semplici con **Riprova** stesso provider o ritorno alla scheda; rimedio errore provider in chat privata (`/connetti chatgpt`/`/connetti xai`), mai terminale | C9 | `core/connections/auth-reconnect.test.ts` (25): classificazione stati e pulsante solo needs-login, ricevute senza segreti, stillAuthorized prima exchange/save, errori tipizzati, verifica fallita onesta, impronta, un consenso/Home, gate controller; `connectors/telegram/connection-connect.test.ts`: callback opaco, Riprova stesso provider, canary gruppo/thread/altra chat, scheda/righe lista, parsing `/connetti chatgpt|xai`; `core/config/chatgpt-oauth.test.ts`: stillAuthorized → niente exchange/salvataggio, errore browser tipizzato senza URL; `core/config/xai-oauth.test.ts`: signal chiude il loopback tipizzato; `agent/loop/provider-error-reply.test.ts` + `agent/providers/xai-login.test.ts`: rimedio chat privata senza terminale | proposta | #1342 |

Stato onesto C10: L1 come sopra, consenso provider simulato nei test —
nessuna schermata ChatGPT/xAI vera aperta, nessun login vero ricollegato.
L3 **NOT_RUN**: servono merge su `dev`, installazione sul bot di test,
login ChatGPT e xAI in stato needs-login sull'host di test e tap vero
dell'owner dalla DM con schermata provider e ricevuta viste in chat,
più canary gruppo/thread. La riga passa a `su dev` solo col merge.
| C11 | `/model` conciso e `/debug` che conosce la catena (#1342): uno snapshot strutturato unico (`core/config/chain-describe.ts`: anelli, prossimo, tutti i cooldown con motivo/scadenza/dichiarato, ultimo servito, ultimo errore e ultimo rifiuto di ripiego, stato connessione presente/mancante/auth-none/login da rifare/limite del piano, mai segreti/email/path/URL) letto da config fresca + home, regola del prossimo anello pura e condivisa col runtime (`chainTryOrder`, usata da `order()` senza cambio di semantica); `/model` mostra per lane il modello del prossimo anello col provider e annota solo principale in pausa, credenziale, limite del piano o tutti in pausa, ripieghi in una riga, embed solo se off, niente prezzi/MTok/quota/router/catalogo, suffisso «prossimo turno» solo se la selezione modelli/provider cambia davvero (confronto config prima/dopo, non euristica su argv); stato catena persistito sanitizzato in lettura (cooldown/errori malformati scartati, `kind` solo nomi-classe, remedy solo nomi-segreto validi), prossimo/ultimo-servito per indice anche con anelli identici, ChatGPT né usable né renewable = login da rifare (access scaduto rinnovabile resta presente) e needs-login/plan-limited/missing coerenti in missing/degraded/remedy tra doctor, fallback e `/model`; `/debug` semplice al massimo una riga degradata (pausa/allPaused non nascondono la credenziale rotta del prossimo anello) e nomina il modello del prossimo anello, `/debug dettaglio` sezione lane main/light con anelli/cooldown/ultimo errore | C2; #1325 | `core/config/chain-describe.test.ts` (snapshot, regola condivisa, canary segreti/email/URL, stati connessione ChatGPT/xAI/auth-none, describeChain da snapshot, stato malformato, anelli identici, canary remedy/kind), `cli/model.test.ts` (stato conciso, principale in pausa → modello del ripiego, ripieghi una riga, credenziale mancante), `agent/comandi.test.ts` (suffisso solo cambio config reale, mai in lettura/ri-selezione/embed), `agent/loop/turn-timing.test.ts` (una riga degradata, sezione catena nel dettaglio), regressioni fallback/doctor/chain | proposta | #1342 |

Stato onesto C11: L1 come sopra, fixture locali e stato catena sintetico —
nessuna inferenza vera, nessun provider chiamato. L3 **NOT_RUN**: servono
merge su `dev`, installazione sul bot di test e `/model`, `/debug` e
`/debug dettaglio` veri dalla DM owner, idealmente con un principale in
pausa vero, osservando che il modello nominato è quello che serve il turno
dopo. La riga passa a `su dev` solo col merge.

## Il resto del lavoro

Per gli inviti Telegram, F4 verifica l’uscita dal gruppo e l’avviso privato.
La prova sul connettore copre il cambio di pairing durante la verifica della
presenza e prima del ripiego di invio. Per un membro con restrizioni conta
la presenza effettiva indicata da Telegram.

[#872](https://github.com/muffin-project/muffin-agent/issues/872) parte dalla
lettura dell’agenda di oggi su un calendario scelto dall’owner. Il percorso
Desktop aggiunge consenso Google con il client dell’owner e rinnovo della
sessione. La [guida](../user/CALENDAR.md) descrive la prova sintetica e il
prerequisito di un browser sullo stesso host. La creazione resta una slice
separata, con consenso legato al singolo evento e rilettura.

Il piano non elenca tutto. I filoni con un ADR proprio (per esempio il gateway
come ruolo, ADR-0106) si seguono dal loro ADR e da GitHub; ogni issue o PR
fuori da questi workstream segue le regole di `AGENTS.md` e
`docs/development/BRANCHING.md`.
