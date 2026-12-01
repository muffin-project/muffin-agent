# ADR-0110 — Una catena di provider in ordine per ogni corsia

**Stato: proposto il 2026-11-25** su richiesta dell'owner («più account in
ordine di priorità, generale per tutti i casi d'uso, così Muffin funziona
sempre»). Amenda ADR-0099 nel punto «non esistono fallback impliciti»: il
ripiego esiste, ma solo **esplicito**, scritto dall'owner. Amenda ADR-0105 per
la sola voce xAI: una chiave API xAI diventa un profilo come le altre; il login
con l'abbonamento SuperGrok/X Premium resta fuori.

**Amendata da [ADR-0113](0113-login-xai-con-oauth.md) il 2026-11-26:** l'owner
ha deciso per il login xAI con OAuth (`muffin auth login xai`), accanto alla
chiave API; la voce «Login con l'abbonamento» qui sotto resta come contesto.

**Amendata il 2026-12-01 (A10):** l'anello xAI parla la Responses API invece
di Chat Completions e il ragionamento cifrato viaggia anche fra un turno e
l'altro; vedi «Emendamento A10» in fondo.

## Problema

Il 2026-11-25 il piano ChatGPT dell'owner ha esaurito la quota
(`subscription_sharing_usage_limit_exceeded`). Ogni turno è fallito fino al
reset, anche con una chiave OpenRouter già configurata sulla corsia light.
Una corsia aveva una sola connessione; un account fermo fermava Muffin.

## Decisione

- Ogni corsia (`main`, `light`) è una **catena**: la sua connessione e il suo
  modello come anello 1, poi fino a quattro ripieghi in `config.fallbacks.<corsia>`,
  ciascuno `{provider, model}`. Il modello viaggia con l'anello perché uno slug
  vale solo sul suo endpoint.
- Una chiamata va al primo anello non in pausa. Si passa al successivo, **nella
  stessa chiamata**, solo per motivi dell'account o del servizio: quota o piano
  esaurito (`details.quota`, 402), accesso o credenziale (401, `reauthentication`,
  `credentials`), troppe richieste (429), servizio giù (5xx, 408, connessione mai
  stabilita, cioè `details.connection`). Errori della richiesta (400/404/409/422,
  output del modello non leggibile, abort, tetti locali, errori senza codice) si
  rilanciano: un altro provider non renderebbe giusta quella richiesta.
- **Un 403 nudo non è un problema d'account.** Su OpenRouter è un blocco di
  moderazione o di guardrail sull'input (`error.metadata.reasons`,
  `flagged_input`): passarlo a un altro anello aggirerebbe la moderazione, e
  mettere in pausa l'anello fermerebbe l'account per un messaggio. Si rilancia,
  senza pausa. Un 403 conta come accesso solo se l'adapter lo ha già
  classificato (`details.reauthentication`/`credentials`).
- Se anche i ripieghi rifiutano, l'errore mostrato è **quello dell'anello 1**,
  il motivo vero del guasto; il rifiuto del ripiego (es. 404 per uno slug
  sbagliato) resta in `lastFallbackError` e `muffin fallback` lo segnala.
- Fa eccezione un guasto passeggero sull'ultimo anello provato: se è un 5xx, un
  429 o una connessione caduta che l'adapter dichiara ritentabile, esce quello,
  così il backoff del loop e della corsia leggera riprova invece di chiudere il
  turno con "piano esaurito". Le pause di tutti gli anelli restano registrate.
- L'anello caduto va in pausa fino all'orario che il provider dichiara (reset del
  piano, `Retry-After`), al massimo un giorno; altrimenti 15 minuti per quota e
  accesso, 60 secondi per i limiti di frequenza, 30 per i guasti. Allo scadere
  si riprova per primo. Se tutti sono in pausa si provano comunque in ordine.
- Uno stream si sposta di anello solo prima del primo evento: dopo, cambiare
  provider cucirebbe due risposte. I ragionamenti cifrati restano all'anello
  che li ha prodotti: ogni risposta è marcata con l'anello che l'ha servita, e
  verso un altro anello si tolgono sia la continuazione in `providerMetadata`
  sia i blocchi `thinking`/`redacted_thinking` firmati di Anthropic (la firma
  vale solo per l'account che l'ha emessa).
- La forma della richiesta segue l'anello che servirà: `kind` della catena è
  quello del prossimo anello, così le corsie di memoria (judge, extract,
  rerank) chiedono il ragionamento nel dialetto giusto. Un ripiego che non sa
  onorare `thinking`/`reasoning` li riceve omessi; l'anello 1 resta rigoroso.
- La spesa si conta come l'anello che ha risposto (`ChatResult.route`): una
  corsia ChatGPT che ripiega su un endpoint a consumo non resta a $0 e i tetti
  di budget valgono anche per i ripieghi.
- Lo stato (anello attivo, pause, motivo, orario) sta in
  `<home>/provider-chain.json`, senza segreti. `muffin doctor` e `muffin fallback`
  lo leggono e dicono chi risponde e perché. La sonda online di `doctor` prova
  solo l'anello 1: un ripiego che risponde non deve far sembrare sano un
  account fermo. Degradato vuol dire «l'anello 1 è in pausa adesso», letto dal
  file anche dopo un riavvio; una pausa scaduta non lo è più.
- Le pause si tolgono da sole quando l'owner sistema l'account: un nuovo
  segreto (`muffin secret set`, login OpenRouter) o un nuovo login ChatGPT
  azzera le pause degli anelli che usano quel riferimento; `muffin fallback
  reset [--light|--main]` le azzera tutte. Un processo in corsa rilegge il file
  quando cambia (mtime), quindi il reset vale dal messaggio successivo.
- Lo stato si scrive in modo atomico (file temporaneo + rename); su due
  processi vince l'ultimo che scrive, per corsia: è uno stato d'avviso, non un
  registro.
- Il nucleo non nomina provider. Gli anelli si costruiscono dal catalogo
  (`core/config/providers.ts`) con `muffin fallback add <provider> <modello>
  [--light] [--account <id>]`; un secondo account è un altro nome segreto.
  Nessun comando conversazionale scrive la catena: un anello nomina un endpoint
  e un riferimento a un segreto, la stessa fiducia di `provider`.
- xAI entra nel catalogo come API per sviluppatori (`https://api.x.ai/v1`,
  OpenAI-compatibile, chiave da console.x.ai, a consumo), con i prezzi di
  listino in `core/budget/pricing.ts` (docs.x.ai, 2026-11-25).

## Alternative rifiutate

- **Login con l'abbonamento SuperGrok/X Premium.** xAI lo ha annunciato per
  OpenCode e Kilo Code, ma non pubblica un client OAuth né un programma per
  agenti terzi: chi lo fa (OpenCode, Hermes, OpenClaw) riusa il `client_id` del
  Grok CLI, contro un host proxy diverso dall'API pubblica, e xAI decide lato
  server quali account ricevono token (403 segnalati su piani standard). È una
  decisione dell'owner, non un dettaglio: questa ADR non la prende.
- **Un router esterno** (OpenRouter come unico ingresso): non copre l'account
  ChatGPT né un secondo account dello stesso provider.
- **Riprovare lo stesso anello più a lungo**: è quello che falliva.

## Limiti

Il profilo del modello (finestra di contesto, strumenti) resta quello
dell'anello 1 anche quando risponde un ripiego. Un secondo account ChatGPT nella stessa catena non è supportato: il
file ChatGPT ha un profilo attivo per installazione.
Due casi noti falliscono in modo sicuro o per difetto: un passaggio Anthropic → Anthropic a metà di un giro di strumenti con il ragionamento esteso riceve un 400 (il blocco `thinking` dell'altro anello viene tolto; il turno resta un rifiuto con l'errore del principale); e un prompt xAI da 200k token in su viene contato alla tariffa sotto i 200k, cioè meno di quanto xAI fattura.

## Falsificatore

Va rifatta se un errore della richiesta o un blocco di moderazione passa a un
altro anello o lo mette in pausa, se un turno
servito da un ripiego a consumo viene contabilizzato a $0, se lo stato su disco
contiene un segreto, o se una corsia senza ripieghi smette di essere l'adapter
nudo di prima.

## Emendamento A10 (2026-12-01): xAI sulla Responses API, il ragionamento cifrato fra passaggi e fra turni

Fonti lette il 2026-12-01 (docs.x.ai: *Reasoning · Encrypted reasoning content*,
*Best practices guide · Use the Responses API*, *Troubleshooting reasoning*,
*Prompt caching · What breaks caching*; platform.openai.com: *Reasoning models ·
Keeping reasoning items in context*; openrouter.ai: *Limits*, *Free Models
Router*).

- **xAI.** La guida di xAI dice di usare `POST /v1/responses` con i modelli che
  ragionano: Chat Completions è deprecata e non ha un campo per il ragionamento
  cifrato, quindi ogni passaggio di tool e ogni turno ricomincia a pensare.
  L'adapter per `api.x.ai` (`agent/providers/xai-responses.ts`) è senza stato,
  come quello ChatGPT: `store: false` e `include: ["reasoning.encrypted_content"]`
  a ogni richiesta (con `include` esplicito xAI non tiene nemmeno la traccia sul
  server), la cronologia è nostra. Ogni `reasoning` di una risposta si conserva
  **così com'è arrivato**, con tutti i suoi campi, e si rimanda prima della
  risposta o della chiamata a cui apparteneva: un cifrato alterato è un 400
  (`Could not decrypt the provided encrypted_content`), uno perso è un 200
  silenzioso con risultati peggiori. `prompt_cache_key` e `x-grok-conv-id`
  restano come prima; il ragionamento rimandato fa parte del prefisso in cache.
- **Stessa regola dell'anello ChatGPT.** Il ragionamento cifrato appartiene
  all'anello che l'ha prodotto: xAI lo lega al team della chiave e, se arriva da
  un altro, lo ignora senza dirlo. Per questo `forLink` lo toglie quando serve un
  altro anello, ed è lo stesso tag `reasoning.provider` (`xai-responses`) che
  impedisce a OpenRouter di riceverlo come `reasoning_details`.
- **Fra i turni.** Prima il `providerMetadata` viveva solo dentro un turno: la
  storia riletta dal file di sessione era testo. La riga della risposta finale
  porta ora il ragionamento di quella risposta (`SessionMessage.providerMetadata`,
  scritto verbatim, senza redazione) e `assembleSemantic` lo rimette sul
  messaggio dell'assistente. Solo se il testo salvato è quello che la risposta
  ha scritto: dopo un troncamento la risposta è la somma di più risposte e
  nessun ragionamento è suo.
- **Sul filo di xAI.** Ruolo `system` per le istruzioni (primo elemento di
  `input`), `user` per il testo di controllo dell'harness (xAI documenta solo
  `system` e `user`), strumenti piatti senza namespace, `reasoning.effort` dalla
  stessa politica di prima (`low` su grok-4.7, il cui default xAI è `high`).
  L'audio in ingresso non è supportato su questa via e fallisce con un errore
  esplicito invece di sparire.
- **Il ripiego.** La catena di un'installazione che finisce su `openrouter/free`
  (il router dei modelli gratuiti, `:free`) è già giusta: non serve credito per
  i modelli `:free`, ma valgono i tetti di OpenRouter — 20 richieste al minuto e
  50 al giorno, 1000 con almeno 10 crediti acquistati una volta (*Limits*) — e un
  saldo negativo può dare 402 anche sui modelli gratuiti. Nessun codice cambia:
  `muffin fallback add openrouter openrouter/free` lo scrive già.

Falsificatore dell'emendamento: la richiesta successiva di una conversazione xAI
con strumenti non contiene ogni `reasoning` della risposta precedente, intatto e
prima del suo `function_call`; o un turno nuovo non porta il ragionamento
dell'ultima risposta; o un anello diverso riceve ragionamento cifrato non suo.
