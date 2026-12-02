# Piano di lavoro condiviso

Un piano solo, per tutti gli agenti (Claude Code, Codex, OpenCode, Cursor) e per
l'owner. Risponde a una domanda: **in quale ordine si fanno le slice dei
workstream grandi, e da cosa dipendono**. Decisione dell'owner del 2026-12-01
([ADR-0116](../decisions/0116-il-filo-e-il-contesto.md), §13).

Prima di questo file, in una sessione nuova: [STATO.md](STATO.md) (dove vedere lo
stato corrente) e [WORKING-METHOD.md](WORKING-METHOD.md) (come si lavora).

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

## Livelli di test

Ogni slice dichiara a che livello si prova (ADR-0116 §12): **L0** unit/CI,
**L1** acceptance con fixture (Bot API e provider finti, home temporanea),
**L2** eval con modello reale su fixture sintetiche, **L3** collaudo live sul
**bot di test** con la sua `MUFFIN_HOME`, **L4** controllo di rilascio sul **bot
serio** con la sua, mai con scenari sintetici. Nessun dato attraversa L3→L4.

## Workstream A — Filo e contesto (ADR-0116)

Una conversazione per agente, filo append-only, riassunto con compattazione,
catena di modelli configurabile, embedder governabile, topic come agenti,
reazioni, livelli di test. Il dettaglio di ogni slice (contenuto, profilo di
verifica, scenario) è nell'ADR.

| Slice | Che cosa | Dipende da | Dimostra (L1) | Stato | Claim |
|---|---|---|---|---|---|
| A13 | Traccia del cambio di menu rispetto all'ultima richiesta **della sessione**, hash per segmento e token attesi nel prefisso (**prima**: è la misura prima/dopo) | — | due turni con menu diverso → la traccia lo dice | proposta | — |
| A11 | Menu tool stabile per sessione: nucleo fisso più unione in coda, mai riordinata né azzerata a fine turno (rottura di cache principale: ~32% di hit nei turni con menu diverso) | A13 | E12 | proposta | — |
| A12 | Cronologia a gradini e annuncio senza contatore | A13 | E13 | proposta | — |
| A14 | Latenza di `memory_search` (p90 12,7 s, massimo 149,6 s): tetto di tempo e degradazione detta | — | oltre il tetto → risposta parziale dichiarata | proposta | — |
| A0 | Livelli di test e istanze: scenari E1…E11 come fixture; etichetta di servizio per istanza | — | un secondo servizio con home diversa parte senza toccare il primo | proposta | — |
| A1 | Esiti e tempo nella storia | A12 | E1, E2 | proposta | — |
| A2 | Filo append-only, annotazione salvata, provider fissato; prova di `prompt_cache_key` su ChatGPT plan (niente più lavoro sulla chiave xAI) (**Slice 2 della cache**, con A11–A13) | A1, A11, A13 | E9, E11 | proposta | — |
| A3 | Digest dei tool richiamabili e nota «dove eravamo» | A2 | E4, E5 | proposta | — |
| A4 | Igiene del recall, governance dell'embedder, correzioni che ritirano i fatti | — | E6, E1 bis | proposta | — |
| A5 | Riassunto e compattazione con flush, `compaction.model` configurabile (default `main`, deciso), recinto e taint | A1, A2, A4 | E7 | proposta | — |
| A6 | Via `/new`, CLI e DM nello stesso filo, topic come agenti, `solo-topic` | A5 | topic con filo e riassunto propri | proposta | — |
| A7 | Connessioni con nome, `fallback add` con endpoint, `auth:'none'`, tetto in tempo | — | modello locale come ripiego di `main` | proposta | — |
| A8 | Strumento `react` e reazioni dell'owner come eventi tipizzati | — | reazione scelta dal modello, stessa chat | proposta | — |
| A9 | Consegne tardive ancorate, contratto dei job, input segmentato | A5 | E3, E8, E10 | proposta | — |
| A10 | xAI su Responses con reasoning cifrato — **subito**; **in lavorazione da un altro agente** (il numero della sua issue o PR va scritto nel claim appena esiste: oggi non c'è su GitHub) | — | tracce prima e dopo | deciso | — |

Ordine: **A10 subito** (già in lavorazione); **A13, A11 e A12 per prime** fra le altre (A14 in parallelo); poi A0 e A1; poi A2 e A4 in parallelo; poi A3, A5, A6; A7 e A8
sono indipendenti. **A5 e A6 non prima di A2 e A4.** L'ADR-0116 stesso è
**proposto**: finché non è accettato, le righe restano `proposta`.

I [probe di carattere](../../evals/character/README.md) misurano il saluto al
primo incontro e con un filo precedente. Il contesto del primo incontro
segue [#1083](https://github.com/muffin-project/muffin-agent/issues/1083).

## Workstream B — Latenza

Spostare il tempo dal «preparando il contesto» al tempo vero (modello, rete,
tool).

| Slice | Che cosa | Dipende da | Stato | Claim |
|---|---|---|---|---|
| B1 | xAI con `reasoning_effort`, tool di sola lettura in parallelo, stato onesto su Telegram | — | su dev | #1050 |
| B2 | Cache del prefisso: sono **A13, A11, A12** e **A2** (menu stabile, finestra a gradini, filo append-only) | A13 | proposta | — |
| B4 | Latenza di `memory_search`: è **A14** | — | proposta | — |
| B3 | Il catalogo ChatGPT non si interroga sotto l'etichetta «preparando» né quando l'anello attivo è xAI | — | proposta | — |

B3 va riverificato su `dev` prima di partire: #1050 potrebbe averlo già
coperto.

## Workstream C — Proattività e salienza (design in revisione)

Muffin decide da sé se parlare, cosa conta e come adattare i riti; i rail
(privacy, quiet hours, budget) sono invarianti, il resto è giudizio del modello.
Il design richiede un emendamento ad ADR-0028. Gli esiti D6, D8 e D9
sono in [proattività e salienza](../design/proactivity-salience-design.md#decisioni-registrate).

| Slice | Che cosa | Dipende da | Stato | Claim |
|---|---|---|---|---|
| C1 | Eval harness con gli scenari di proattività e la baseline della fondazione v3 *prima* del meccanismo | A0 | proposta | — |
| C2 | Segnali tipizzati per evento (routine/singolare, peso, delicato, filo aperto) in **shadow**, con la calibrazione per famiglia | C1; D1 dell'owner | proposta | — |
| C3 | Routine personali che leggono i segnali: anteprima locale del buongiorno su Muffin Test, poi una routine reale | C2, A5; D8 | proposta | — |
| C4 | Considerazione proattiva con diario delle iniziative; emendamento ADR-0028 | C3; applica D6 e D9 | proposta | — |

La routine al risveglio segue il supporto ai trigger a evento ([#1183](https://github.com/muffin-project/muffin-agent/issues/1183)).
| C5 | ADR «la proattività è una considerazione del modello, i rail sono invarianti»; aggiornamento H3/H5 in `docs/product/COGNITIVE-DESIGN.md` | C4 | proposta | — |

## Workstream D — Fondamenta agentiche (Muffin vive nel computer)

Progetti concessi, checkpoint, una corsia `exec`, file v2, processi, artefatti,
coding su un progetto, poi pubblicazione. Supera ADR-0027 e aggiorna ADR-0091
(serve un ADR). L'owner ha deciso il 01/12/2026 (D-1…D-7, nell'ADR «Muffin vive
nel computer», #1064): coding loop proprio con delega dei lavori grossi;
lettura della home senza segreti, scrittura solo nei progetti concessi;
auto-allow dei comandi nei progetti concessi, in sandbox, con checkpoint;
worktree di default; rete per progetto e card per push e PR, con il suo account
GitHub; più CLI esterne dietro adattatori sostituibili, subagent nativi dopo.
Le righe `deciso` non hanno ancora codice su `dev` (F4, F7, F10, F12 non sono
iniziate; F1, F2, F3, F5 hanno una PR aperta).

| Slice | Che cosa | Dipende da | Stato | Claim |
|---|---|---|---|---|
| F0 | ADR «Muffin vive nel computer» con threat model | — | deciso | #1064 |
| F1 | Progetti e grant | F0 | deciso | #1065 |
| F2 | Checkpoint git ombra e annulla | F1 | deciso | #1056 |
| F3 | Corsia `exec` unica e auto-allow nei progetti concessi (#1018) | F1; #1014 | deciso | #1068 |
| F4 | Rete per progetto | F3 | deciso | — |
| F5 | Tool file v2 | F1 | deciso | #1055 |
| F6 | Note, piano, `AGENTS.md` del progetto | F1 | proposta | — |
| F7 | Git host e worktree | F1 | deciso | — |
| F8 | Processi in background | F3 | proposta | — |
| F9 | Artefatti | F1 | proposta | — |
| F10 | Pubblica: push e PR (#665) | F7 | deciso | — |
| F11 | Coding end-to-end con una PR vera (#970) | F10 | proposta | — |
| F12 | Subagent e harness esterno | F11 | deciso | — |
| F13 | Linux / homelab: sandbox e nodo remoto | F3 | proposta | — |

Ordine consigliato dal design: F0 → F1 → F2 → F3 → F5 → F6 → F7 → F9 → F8 → F4
→ F10 → F11 → F12 → F13. F2, F5, F6 e F9 sono indipendenti fra loro dopo F1 e
possono andare in parallelo. Le dipendenze oltre F1 sono l'ordine consigliato,
non vincoli verificati: chi prende una slice le riconferma sul codice.

## Workstream U — Stato dell'attività (ADR-0118)

Sapere sempre cosa sta facendo Muffin: stati chiusi derivati da righe e da
eventi, un solo messaggio di stato, un registro del lavoro staccato con avviso
alla chat di origine, notifiche quiete di default.

| Slice | Che cosa | Dipende da | Stato | Claim |
|---|---|---|---|---|
| U1 | Proiezione di sola lettura (`core/activity`), `/stato`, riga in `muffin status` | — | in lavorazione | — |
| U2 | Presa d'atto con `react` e `ack` per canale | A8 | proposta | — |
| U3 | Registro del lavoro staccato e avviso di fine | F8 | proposta | — |
| U4 | Terminale: «N in sfondo» nel footer | U1, U3 | proposta | — |
| U5 | Telegram: `disable_notification` sui messaggi non finali | — | proposta | — |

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

## Il resto del lavoro

Il piano non elenca tutto. I filoni con un ADR proprio (per esempio il gateway
come ruolo, ADR-0106) si seguono dal loro ADR e da GitHub; ogni issue o PR
fuori da questi workstream segue le regole di `AGENTS.md` e
`docs/development/BRANCHING.md`.
