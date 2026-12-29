# TinyASR come lane vocale locale shadow — ricerca e scheda prova

Data: 2026-12-29. Issue: #1331. Stato: **bloccata**, niente scaricato,
niente cablato nel percorso vocale di produzione. Whisper
(`core/audio/trascrivi.ts`) resta l'unica trascrizione locale consumata e
il fallback.

## Fonti ufficiali verificate

- Codice: <https://github.com/dkaraush/tinyasr> — libreria Rust
  multi-thread, zero dipendenze, C API (`cargo build --release --features
  c-api` → `libtinyasr.a`, header `include/tinyasr.h`), build WebAssembly.
  Nessun pacchetto Python, nessuna CLI ufficiale: integrarlo significa
  compilare e scrivere un binding/wrapper per piattaforma.
- Modelli: <https://huggingface.co/TelegramMessenger/TinyASR> — 38 pack
  INT4 `.tzf.gz` da ~30–38 MiB, 75 lingue, più `tinylid` (identificazione
  lingua, ~4 MiB) e VAD Silero incorporato.
- Benchmark ufficiale: <https://dkaraush.github.io/tinyasr/benchmark.html>

## Italiano

L'italiano sta nel pack `en-es-it-pt`, 30,7 MiB. Numeri **dichiarati dal
vendor**, seconda passata full-context `beam=4`, non riprodotti da noi:

| Dataset | TinyASR WER/CER | Apple Speech WER/CER |
|---|---|---|
| FLEURS | 4,9 / 1,3 | 4,2 / 1,4 |
| Common Voice 17 | 7,5 / 2,3 | 5,4 / 1,6 |

È lettura ad alta voce di frasi preparate, non vocali spontanei: il numero
che conta è quello sui vocali veri dell'owner (scheda sotto).

## Latenza e hardware (dichiarati, discordanti tra le due pagine ufficiali)

- GitHub README: ~48× realtime su Samsung Galaxy Z Fold7, ~155× su Apple
  Silicon M5 Pro (4 thread), ~65× WASM single-thread; ~120 MiB RAM caricato.
- Scheda Hugging Face: ~39× / ~120× / ~60× Chrome; ~46 MB RAM.

Kernel SIMD ARM (`i8mm`, `dotprod`, NEON), x86_64 (AVX-512 VNNI, AVX-VNNI,
AVX2, AVX), WASM SIMD128. Le due pagine non spiegano lo scarto: finché non
misuriamo sulla macchina dell'owner, questi numeri non decidono niente.

## Licenza: le fonti ufficiali non concordano (blocco)

- Scheda Hugging Face (verificata 2026-12-29): codice, modelli quantizzati
  e checkpoint float32 sotto **GPL-3.0-or-later**, con permesso aggiuntivo
  per gli app store. Dati di training principalmente YODAS v3 (CC BY 3.0),
  VAD Silero MIT.
- Repository GitHub a `c2e03f2` (stesso giorno): **Apache-2.0**, modelli in
  `models/` inclusi.

Finché le due fonti non concordano, la ridistribuzione è una decisione
dell'owner e la capability `tinyasr-voice-input` nel catalogo spedito
(`core/capabilities/catalog.ts`) resta `blocked`: zero artefatti, zero URL,
zero checksum inventati, installer che rifiuta, doctor che spiega. Se la
licenza si chiarisce GPL, l'isolamento resta quello già disegnato: plugin
opzionale separato, mai linkato nel core, scaricato solo con consenso
esplicito sulla proposta pinnata.

## Shadow benchmark: il gate dichiarato

`core/audio/shadow-asr.ts` misura senza consumare:

- `runShadow` restituisce solo metriche; il testo shadow non esce dalla
  funzione, quindi non può finire in risposte, storia o memoria per
  costruzione. Un fallimento shadow è un valore di rifiuto, mai
  un'eccezione nel percorso vocale.
- Accuratezza = WER contro la trascrizione di riferimento confermata
  dall'owner. Senza riferimento il campione non conta: niente 0 inventati.
- Gate di default (`DEFAULT_SHADOW_GATE`, unico posto dove vive): almeno
  20 campioni completi, latenza mediana shadow ≤ 0,8× Whisper, WER mediano
  non peggiore di Whisper. Servono entrambe le condizioni.
- Solo un verdetto `beats-primary` più una decisione dell'owner possono
  promuovere TinyASR da shadow a consumato. I numeri del vendor non sono
  mai un input del gate.

## Cosa manca per sbloccare (fette successive)

1. Licenza chiarita dalle fonti ufficiali o decisione owner documentata.
2. Binario per piattaforma compilato e pinnato (URL https + sha256 + byte)
   nel manifest, host dichiarati, smoke reale.
3. Wrapper che chiama la C API fuori dal core (processo separato, come
   `whisper-cli`), con deadline derivata dalla durata del vocale.
4. Cablaggio shadow nel percorso vocale dietro capability abilitata, con
   registrazione campioni senza contenuti (come `voice-last.json`).
5. Benchmark vero con la scheda sotto; verdetto del gate riportato
   all'owner prima di qualsiasi promozione.

## Scheda prova Telegram (per l'owner, quando sbloccato)

Obiettivo: 20+ vocali veri, non frasi dettate apposta.

1. Per una settimana usa i vocali Telegram come fai già: richieste brevi,
   pensieri lunghi, nomi propri, inglese mischiato, ambiente rumoroso.
2. Quando Muffin trascrive male una parola che conta, correggila in chat
   con la frase giusta: quella correzione diventa il riferimento per il
   WER di quel vocale.
3. Non cambiare comportamento per la prova: se detti frasi pulite, il
   benchmark misura un uso che non è il tuo.
4. A fine settimana Muffin riporta: campioni completi, latenza mediana
   TinyASR vs Whisper, WER mediano di entrambi, verdetto del gate in
   parole semplici.
5. Decisione tua, una sola: promuovere, tenere shadow altre due
   settimane, o rimuovere la capability. Senza il tuo sì, Whisper resta
   il motore consumato anche se il gate passa.

Finché la capability è bloccata questa scheda è solo il protocollo
dichiarato: nessun vocale viene trascritto da TinyASR e niente viene
scaricato.
