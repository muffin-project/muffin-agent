# ADR-0119 — Un modello ausiliario per compito, `auto` dalla configurazione dell'utente

**Stato: proposto il 2026-12-01** su richiesta dell'owner («Muffin è open source
e lo usano tutti: ogni scelta deve avere una governance a basso attrito, con
default che vengono da ciò che l'utente ha già configurato»). Estende
[ADR-0110](0110-catena-di-provider-in-ordine.md) (le catene per corsia) senza
cambiarlo, ed è la base su cui [ADR-0116](0116-il-filo-e-il-contesto.md)
decisione 13 (`compaction.model`) può appoggiarsi invece di inventare una
seconda manopola.

## Problema

Il 2026-12-01 la mediana del rerank di `memory_search` sulla corsia light
`openrouter/free` era 22–27 s (max 252 s): una rotta gratuita è una coda
condivisa. Muffin aveva **un solo** modello per ogni lavoro laterale (rerank,
estrazione, giudice, compattazione), e scegliere «il più veloce» nel codice
vorrebbe dire nominare un modello — giusto per chi ha un piano, sbagliato per
chi ha solo rotte gratuite o una chiave che non è nel nostro catalogo.

## Cosa fanno gli altri (fonti lette il 2026-12-01)

- **Hermes** — `auxiliary.<task>.{provider, model, base_url, api_key, timeout}`
  per compito; `provider: auto` parte dal modello principale e poi dai ripieghi
  configurati, e non indovina mai un provider non configurato
  (<https://hermes-agent.nousresearch.com/docs/user-guide/configuration>).
- **OpenClaw** — `agents.defaults.utilityModel`, `{primary, fallbacks}`; se non
  è impostato usa il modello piccolo dichiarato dal provider primario; un
  override esplicito senza `fallbacks` non eredita la catena
  (<https://docs.openclaw.ai/concepts/models>).
- **LiteLLM** — router con gruppi e fallback per gruppo, `timeout`,
  `cooldown_time` e routing per latenza: un deployment lento esce dalla
  rotazione per un po' e poi viene riprovato
  (<https://docs.litellm.ai/docs/routing>).
- **Claude Code** — gli alias `sonnet`/`opus`/`haiku` si risolvono per
  provider (il compito leggero usa l'alias piccolo) e si ridefiniscono con
  `ANTHROPIC_DEFAULT_HAIKU_MODEL`
  (<https://code.claude.com/docs/en/model-config>).
- **Codex** — `review_model` e la compattazione sono chiavi per compito; non
  impostate valgono «il modello della sessione», con config a livelli
  (<https://developers.openai.com/codex/config-reference>).

Il filo comune: una chiave **per compito**, un default **derivato** da ciò che
l'utente ha già (mai un nome di modello scritto nel codice), un override che non
si porta dietro il resto, e — dove la latenza conta — una pausa per la rotta
lenta.

## Decisione

1. `config.auxiliary.<compito>` con `rerank`, `compaction`, `extraction`,
   `judge`. Ogni voce è `auto` (anche se assente), `main`, `light`, `off`, oppure
   `{ model, provider?, fallbacks?, budgetMs? }`. Se assente: `compaction` è
   `main`, gli altri `auto`. Una parola sbagliata o un
   compito sconosciuto è un errore di configurazione che elenca le scelte.
2. **`auto`** (il default di `rerank`, `extraction`, `judge`), in ordine:
   a. il **modello piccolo/veloce del provider principale** dell'utente, se ne
      ha uno: una tabella per provider del catalogo (`FAST_MODEL_ALIASES`),
      sovrascrivibile con `auxiliary.fastModels.<provider>` (`null` = nessuno).
      Il modello gira sulla connessione main che l'utente ha già. Un provider
      senza voce (xAI: la sua pagina modelli elenca solo grok-4.7) non offre
      nulla, e non si indovina; per un router (OpenRouter) la voce dipende dal
      fornitore del modello main (`anthropic/…` → Haiku, `openrouter/free` →
      nessuna);
   b. la catena light dell'utente;
   c. la catena main dell'utente;
   senza doppioni e con le **rotte gratuite in fondo**: veloce prima, gratuito
   come ripiego. Non nomina nessun provider che l'utente non abbia configurato.
   Chi ha solo rotte gratuite le usa, e `muffin doctor` lo dice. La tabella
   invecchia (OpenAI ha ritirato gpt-5.4-mini da Codex il 2026-08-31, sostituito
   da gpt-6-luna «quando disponibile»): per questo è sovrascrivibile, e una rotta
   il cui modello è rifiutato (404) va in pausa invece di costare un giro a vuoto
   a ogni ricerca.
   **`compaction` è `main` con la sua catena** (ADR-0116, decisione 13: la
   compattazione riassume tutto il filo, la sua qualità è la qualità della
   conversazione), salvo `auxiliary.compaction` esplicito.
3. **Un override esplicito è stretto**: il suo modello (sulla connessione light
   se `provider` manca) e i suoi `fallbacks`, nient'altro.
4. **Guardia di latenza**: il rerank gira sotto il budget di recall (3 s di
   default, `budgetMs` per l'utente; #1061). Una rotta che lo supera va in pausa
   5 minuti — in memoria di processo — e la ricerca successiva usa la rotta dopo,
   o, se sono tutte in pausa, l'ordine del testo, dichiarato in `strategies`.
   Una rotta che fallisce per colpa sua (quota, accesso, troppe richieste,
   servizio giù: la classificazione e i tempi di ADR-0110) va in pausa per quei
   tempi, invece di far pagare un giro a vuoto a ogni ricerca (misurato il
   2026-12-01: una chiave con il tetto giornaliero delle rotte gratuite
   esaurito rispondeva 429 in ~1 s a ogni chiamata). Dopo la pausa una chiamata
   la riprova.
5. **`muffin doctor`** stampa una riga per compito: dove si risolve, quali rotte
   sono gratuite, quali non hanno la credenziale (con il comando per darla). Un
   compito esplicito che non può girare è un `fail`; un `auto` senza rotte
   utilizzabili un `warn`, perché il prodotto degrada.
6. **Cablaggio in questo passo**: il rerank usa `auxiliary.rerank`. Estrazione e
   giudice leggono ancora la corsia light come prima (girano fuori turno: non
   c'è un budget da difendere). `compaction` è già nello schema e nel doctor,
   così A5 di ADR-0116 legge `resolveAuxiliary(config, 'compaction')` invece di
   un campo suo; fino ad allora non ha effetto.

## Alternative rifiutate

- **Un nome di modello veloce nel codice** (un «haiku di default»): vale per un
  provider e rompe per gli altri; è esattamente il comportamento cablato che
  l'owner vuole evitare.
- **`auto` = il solo modello principale** (come Hermes): sicuro, ma paga un
  modello grande per un lavoro che il modello piccolo dello stesso provider fa.
- **Light prima del modello piccolo del provider**: rispetta la scelta
  dell'utente, ma la light può essere una coda condivisa gratuita (22–27 s).
- **Un budget fisso e basta**: il budget da solo paga 3 s a ogni ricerca per
  una rotta che non risponderà mai. La pausa per rotta è ciò che evita il
  secondo e il terzo pagamento.

## Limiti

- La pausa è per processo: un riavvio la dimentica e la prima ricerca misura di
  nuovo.
- «Gratuita» è riconosciuta dal nome (`:free`, `openrouter/free`): un'altra rotta
  gratuita con un nome diverso conta come veloce finché non supera il budget,
  e a quel punto la guardia la mette in pausa comunque.
- `budgetMs` governa l'intero budget di recall (ricerca vettoriale e rerank
  insieme), non solo il rerank.

## Falsificatore

Va rifatta se `auto` sceglie un provider che l'utente non ha configurato, se una
rotta in pausa viene richiamata prima dello scadere, se un compito `off` esegue
una chiamata al modello, o se un override esplicito eredita ripieghi non scritti
dall'utente.
