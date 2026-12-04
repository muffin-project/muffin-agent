# Homelab di Muffin: architettura completa, cosa riusare, da dove partire

**Data:** 2026-12-01 (Europe/Rome). **Base:** `muffin-agent` @ `dev` `ec6ed173` (clone fresco in `un clone fresco`).
**Natura:** design e piano, non codice e non PR. I numeri di latenza e consumo sono **obiettivi o stime da misurare**, non misure. I fatti sulle librerie vengono dalle fonti linkate, lette il 2026-12-01.
**Hardware:** i modelli esatti non sono noti (fisso, laptop, MacBook Air, Raspberry Pi, ESP32, casse, microfoni, display). Il design copre le varianti tipiche, e il §7 elenca cosa mi serve sapere.

---

## 0. In una pagina

- **Quello che c'è già in Muffin.** Il repository ha già la grammatica giusta, e il compito è riempirla senza inventarne una nuova. ADR-0050 dice: *una Home autorevole, N Node, N Surface, N Worker*. Il Node è un endpoint di capability, non un secondo agente. Autorità effettiva = `Home ∩ ceiling locale del Node ∩ permesso OS`. Il pendente/speaker è «un Node + Surface specializzato». VISION e ROADMAP nominano già speaker, Watch e pendente con la stessa grammatica.
- **La casa diventa il corpo di Muffin, non un secondo Muffin.** La continuità (memoria, lavoro, autorità) resta in **una** Home. Satelliti, sensori e box di inferenza sono Node, Surface o Worker.
- **Si riusa quasi tutto.** Home Assistant è il bus dei dispositivi, il gestore dei satelliti e l'impianto audio (Assist, ESPHome, Wyoming). openWakeWord/microWakeWord gestiscono «Hey Muffin» sul dispositivo. faster-whisper (o Parakeet via sherpa) fa la trascrizione, Piper la voce italiana e SpeechBrain ECAPA il riconoscimento del parlante. llama.cpp o Ollama servono il modello veloce locale, Mosquitto è il bus MQTT e Tailscale la rete fra gli host. **Si costruisce solo il ponte**: la conversazione voce→Muffin, il verdetto sul parlante, l'ingresso eventi e poche ADR.
- **La voce riconosce, non autentica.** «È probabilmente l'owner» è un segnale con una confidenza, non un'autorità. Con la sola voce Muffin fa ciò che è reversibile. Ciò che è irreversibile (mandare messaggi, comprare, aprire porte, scrivere su un altro computer) lo chiede su Telegram, che è un canale autenticato: stessa regola di ADR-0074, applicata a una surface nuova.
- **Sensori e telecamere sono input non fidati (tier 3).** Il nome di un'entità o un evento MQTT può contenere testo ostile. Il flusso grezzo non arriva al modello: arrivano eventi già aggregati, e decide Muffin (System One) se un evento merita il modello principale. **Non mettiamo soglie scritte a mano**, coerente con quello che hai chiesto il 30/11.
- **Si procede in parallelo senza rompere il treno delle versioni.** La ROADMAP dice che *«the home lab as a project»* è fuori da v0/v1 e che in v2 *«the home lab is the proof scene, not a module»*, con il divieto di *«a package or tool named after a household device or a single vendor»*. Quindi le **fasi 0–1 non toccano `muffin-agent`** (HA collegato via MCP già oggi, con i comandi esistenti). Le modifiche al core entrano come capability **generiche** (surface voce, ingresso di rete autenticato, eventi, Node), ciascuna con la sua ADR.
- **Questa settimana puoi** installare Home Assistant, mettere su la pipeline vocale locale in italiano con un satellite fatto con quello che hai, addestrare «Hey Muffin», misurare la latenza e registrare i campioni della tua voce. Muffin sul Mac legge lo stato di casa in sola lettura via MCP, senza una riga di codice.

---

## 1. Architettura target

### 1.1 Ruoli (prima dei dispositivi)

I ruoli sono stabili, i dispositivi che li ricoprono no (ADR-0050 §10: *«Home placement è configurazione, non identità»*).

| Ruolo | Cosa fa | Requisiti | Chi lo può fare |
|---|---|---|---|
| **R1 Home Muffin** | Gateway Muffin (claim `gateway_lock`, ADR-0106), SQLite, scheduler, memoria, autorità, registro Node, ingresso voce ed eventi | Sempre acceso, affidabile, poco consumo, Linux con systemd (`core/gateway/unit.ts` supporta già systemd), Node ≥ 22, SSD | Pi 5 (8 GB) con SSD/NVMe, mini-PC, o il fisso se è già acceso 24/7 |
| **R2 Hub di casa** | Home Assistant (dispositivi, aree, automazioni, pipeline Assist, satelliti), Mosquitto (MQTT), ESPHome (firmware ESP32) | Sempre acceso, rete locale, mDNS | Stesso host di R1 (consigliato all'inizio) o un altro Pi |
| **R3 Box di inferenza** | STT, verifica del parlante, TTS, LLM locale veloce («system one»), eventualmente Frigate | GPU (NVIDIA ideale) o CPU robusta; può dormire con Wake-on-LAN se accettiamo il fallback | Il fisso |
| **R4 Satelliti voce** | Microfono, wake word **sul dispositivo**, cassa, LED/display, tasto mute fisico | Per stanza, economici | ESP32-S3 (ESPHome), Pi con mic/cassa (Linux-Voice-Assistant), Voice PE |
| **R5 Node personali** | Capability locali: file, shell, schermo, notifiche (il «primo Mac capability Node» della ROADMAP) | Sono i computer che usi | MacBook Air, laptop, fisso |
| **R6 Rete** | Segmentazione LAN/IoT, tailnet fra gli host fidati, accesso remoto senza porte aperte | Router con VLAN o almeno una rete ospiti/IoT | Router + Tailscale |

### 1.2 Mappatura consigliata (da confermare con il §7)

**Raccomandazione di partenza: «Pi cuore, fisso muscoli».**
- **Raspberry Pi** (meglio un Pi 5 8 GB con SSD; un Pi 4 4–8 GB regge HA ma è al limite con Muffin): R1 + R2. Muffin Home nativo (systemd) e HA. Due varianti, decisione D2: HAOS su questo Pi e Muffin altrove, oppure Raspberry Pi OS con HA Container + Mosquitto + Muffin.
- **Fisso**: R3 (inferenza) e anche R5 (Node da lavoro).
- **MacBook Air**: oggi è la Home (launchd). Diventa **Node + Surface** (CLI, file, shell) quando la Home migra (fase 2).
- **Laptop**: Node + Surface, oppure secondo box Linux per esperimenti.
- **ESP32-S3 + moduli mic/cassa/display**: satelliti R4 (uno per stanza). Gli ESP32 senza S3/PSRAM restano sensori e attuatori ESPHome, non satelliti voce.

Se il fisso è **già** acceso 24/7 e gira Linux, l'alternativa «tutto sul fisso» (Proxmox con VM HAOS, LXC Muffin Home e LXC/VM inferenza con GPU) ha la latenza migliore ed è più semplice da gestire, al prezzo del consumo e di un single point of failure. Vedi D1.

### 1.3 Diagramma

```mermaid
flowchart LR
  subgraph Internet
    TG[Telegram]
    LLM[Provider cloud\nChatGPT → xAI → OpenRouter]
    TS[(Tailscale\ncoordinamento)]
  end

  subgraph LAN_fidata["LAN fidata (tailnet)"]
    subgraph CORE["R1+R2 · Pi 5 (sempre acceso)"]
      HOME["Muffin Home\n(gateway, SQLite, scheduler,\npolicy/taint/approvals)"]
      HA["Home Assistant\n(Assist, ESPHome, MCP server)"]
      MQ["Mosquitto (MQTT)"]
      BR["Ponte voce\n(integrazione HA 'muffin')"]
    end
    subgraph INF["R3 · Fisso (GPU)"]
      STT["STT Wyoming\n(faster-whisper / Parakeet)"]
      SPK["Verifica parlante\n(ECAPA, enrollment locale)"]
      TTS["TTS Wyoming\n(Piper it_IT / Kokoro)"]
      S1["LLM locale veloce\n(llama.cpp / Ollama,\nAPI OpenAI-compatibile)"]
      FR["Frigate (opz.)"]
    end
    MAC["MacBook Air\nNode + Surface CLI"]
    LAP["Laptop\nNode"]
  end

  subgraph IOT["VLAN IoT (isolata)"]
    SAT1["Satellite ESP32-S3\nmicroWakeWord 'Hey Muffin'"]
    SAT2["Satellite Pi\nLinux-Voice-Assistant\nopenWakeWord"]
    VPE["Voice PE (opz.)"]
    SENS["Sensori/attuatori\nESPHome · Zigbee · MQTT"]
    CAM["Telecamere (opz.)"]
  end

  SAT1 -- "ESPHome API (cifrata)" --> HA
  SAT2 -- "ESPHome API (cifrata)" --> HA
  VPE --> HA
  SENS --> HA
  SENS --> MQ
  CAM --> FR --> MQ --> HA
  HA -- "Wyoming (LAN, no auth: solo rete fidata)" --> STT
  HA -- Wyoming --> TTS
  STT -. "audio dell'utterance" .-> SPK
  SPK -- "verdetto firmato\n(score, satellite, finestra)" --> HOME
  HA --> BR -- "testo + device_id + satellite_id\n(ingresso autenticato)" --> HOME
  HOME -- "tool MCP (read-only → device control)" --> HA
  HA -- "eventi curati\n(automazioni → muffin/events)" --> HOME
  HOME -- "corsia light / System One" --> S1
  HOME --> LLM
  HOME <--> TG
  HOME <-- "protocollo Node (ADR-0050)" --> MAC
  HOME <-- "protocollo Node" --> LAP
  CORE --- TS
  INF --- TS
  MAC --- TS
```

### 1.4 Pipeline vocale end-to-end

```mermaid
sequenceDiagram
  autonumber
  participant U as l'owner
  participant S as Satellite (stanza)
  participant HA as Home Assistant (Assist)
  participant STT as STT + parlante (fisso)
  participant B as Ponte 'muffin' (integrazione HA)
  participant M as Muffin Home
  participant T as TTS (Piper)
  U->>S: «Hey Muffin, …»
  Note over S: wake word SUL dispositivo<br/>(prima di questo nessun audio lascia la stanza)
  S->>HA: stream audio (dopo il wake)
  HA->>STT: Wyoming transcribe + audio
  par in parallelo sullo stesso audio
    STT->>STT: trascrizione
  and
    STT->>M: verdetto parlante (embedding vs enrollment)
  end
  STT-->>HA: transcript
  HA->>B: ConversationInput(text, device_id, satellite_id, conversation_id)
  B->>M: turno sulla surface voce (principal = owner@voce se verdetto alto, altrimenti ospite)
  M-->>B: risposta in streaming (breve, per l'orecchio)
  B-->>HA: delta (supports_streaming)
  HA->>T: synthesize (streaming)
  T-->>S: audio
  Note over M: irreversibile? → niente esecuzione a voce:<br/>«te lo chiedo su Telegram»
```

Perché questa forma e non un'altra:
- HA ha già satelliti, wake word, timer, annunci, media player e mute, e la sua pipeline Assist ha uno **slot per l'agente di conversazione**. Il punto di aggancio pulito è un'integrazione HA che implementa `ConversationEntity._async_handle_message`. Riceve `text`, `device_id`, `satellite_id`, `conversation_id` e `language`, e può fare streaming (`supports_streaming`), così Assist inizia a parlare prima della fine della risposta ([HA dev docs, conversation entity](https://developers.home-assistant.io/docs/core/entity/conversation/)). Se la risposta finisce con «?», HA tiene aperto l'ascolto (`continue_conversation`).
- Il verdetto sul parlante **non** passa dall'agente di conversazione HA, che riceve solo testo. Lo calcola il servizio che ha l'audio, cioè l'STT sul fisso, e lo manda direttamente alla Home su un canale autenticato. Muffin incrocia verdetto e turno per satellite + finestra temporale (+ `conversation_id` se arriva). Il protocollo Wyoming prevede un oggetto `context` con `device_id`, `satellite_id` e `conversation_id` *«when they know them»*, e `transcript.context` *«for next interaction»* ([Wyoming README](https://github.com/OHF-Voice/wyoming)). **Da verificare nello spike** se HA li passa al servizio STT e se il `context` del transcript arriva all'agente: se sì, la correlazione diventa esatta.
- **Alternativa scartata per ora:** Muffin parla direttamente ai satelliti (API ESPHome, `aioesphomeapi`) saltando HA. Darebbe audio grezzo, barge-in e controllo totale, ma riscrive lavoro che HA fa già bene. Resta la strada per il pendente e per quando HA diventa il collo di bottiglia (D3).

### 1.5 Budget di latenza (obiettivi, da misurare in fase 0)

Obiettivo: **segnale di ascolto immediato, prima parola udibile entro ~1,5 s** per una domanda semplice. Per un lavoro lungo, Muffin dice subito una frase breve («ok, guardo») e poi lavora, come chiede l'identità v3 («quando cerchi, parla mentre cerchi»).

| Fase | Obiettivo | Note |
|---|---|---|
| Wake word sul dispositivo | 100–300 ms dopo «Muffin» | microWakeWord gira in streaming ogni 30 ms su ESP32-S3 ([microWakeWord](https://github.com/OHF-Voice/micro-wake-word)); su Pi openWakeWord: un core di Pi 3 fa girare 15–20 modelli in tempo reale ([openWakeWord](https://github.com/dscripka/openWakeWord)) |
| Fine frase (VAD/endpointing) | 300–700 ms di silenzio | È il costo più grosso e si regola (`vad_sensitivity` in Wyoming) |
| STT | 150–500 ms su GPU per 3–5 s di parlato | faster-whisper `small`/`medium`/`large-v3-turbo` su GPU; su CPU del Pi molto più lento → fallback (vedi D4) |
| Verifica parlante | decine di ms su GPU | In parallelo all'STT, quindi non si somma |
| Muffin, risposta veloce | primo token 150–400 ms con un LLM locale | Corsia veloce (light/System One) per saluti, domande su casa, conferme |
| Muffin, risposta piena | primo token 0,5–2 s+ con il cloud | Più tool e ragionamento. Lo slice latenza #1050 (`reasoning_effort: low`, cache) aiuta |
| TTS primo audio | 100–300 ms (Piper, streaming) | Wyoming supporta `synthesize-start/chunk` per testo in streaming |

### 1.6 Identità del parlante: cosa può fare, cosa no, cosa è permesso a voce

**Tecnica.** Embedding del parlante (SpeechBrain ECAPA-TDNN, Apache-2.0, EER 0,80% su VoxCeleb1-test pulito: [model card](https://huggingface.co/speechbrain/spkrec-ecapa-voxceleb)) confrontato con un **enrollment** tuo (30–60 s per microfono/stanza, frasi diverse, registrato in locale). Soglia **calibrata sui tuoi dati**: tu contro TV, radio, ospiti e registrazioni di te. Alternative: WeSpeaker/pyannote embedding ([pyannote](https://huggingface.co/pyannote/wespeaker-voxceleb-resnet34-LM)), NVIDIA TitaNet ([HF](https://huggingface.co/nvidia/speakerverification_en_titanet_large)), sherpa-onnx (ONNX, va bene su CPU/Pi: [repo](https://github.com/k2-fsa/sherpa-onnx)), Picovoice Eagle (on-device anche su Pi, commerciale, richiede AccessKey: [Eagle](https://github.com/Picovoice/eagle)).

**Limiti, detti chiaramente:**
- L'EER su VoxCeleb **non** è la tua cucina. Microfoni lontani, riverbero, voce stanca o malata e frasi di 1–2 s peggiorano molto. La cifra vera esce solo dalla calibrazione in fase 1.
- **Spoofing.** Una registrazione della tua voce (replay) o un clone TTS possono passare. Senza contromisure anti-spoofing (l'area di [ASVspoof](https://www.asvspoof.org/)) la verifica non è autenticazione. Aggiungerle è possibile ma resta una corsa agli armamenti.
- Il **verificatore di openWakeWord** riduce le attivazioni false da altre voci, ma la sua stessa documentazione dice che *«is not intended to perform the task of speaker verification directly»* ([doc](https://github.com/dscripka/openWakeWord/blob/main/docs/custom_verifier_models.md)). Lo usiamo come filtro, non come identità.
- La verifica dice **chi parla**, non **chi ascolta**. Una risposta detta ad alta voce è un'uscita verso la stanza.

**Regola proposta (da ADR):**

| Chi parla (verdetto) | Principal | Taint del testo | Cosa può fare a voce |
|---|---|---|---|
| Probabilmente l'owner (score sopra la soglia calibrata) | `owner` via surface `voce`, **assurance = probabile** | tier 1 (origine locale, identità non certa) | Conversare, leggere memoria e casa, azioni **reversibili** (luci, musica, timer, promemoria, note). **Irreversibile → ask su Telegram** (ADR-0074, ma il canale della domanda è uno autenticato, non la voce). Mai a voce: aprire o sbloccare porte, disattivare allarmi, pagamenti, segreti, scritture su un altro computer (#972 D3). |
| Incerto | ospite con offerta di riconoscimento | tier 2 | Come ospite. Muffin può dire «non sono sicuro che sia tu, te lo mando su Telegram». |
| Sconosciuto / TV / altre persone | `ospite` (il guest mode è fuori da v0–v2: fino ad allora fa solo comandi casa base di HA, niente memoria) | tier 2 | Controllo delle entità esposte e domande generiche; niente memoria personale né richiami. |

Uscita audio e privacy: un contenuto privato (memoria, messaggi, salute) **non si legge ad alta voce di default**. Muffin propone di mandarlo su Telegram o chiede «sei solo?». Questo va trattato come egress verso la stanza (SECURITY «Egress and locality») e lo decide la policy, non il modello.

### 1.7 Bus dei segnali

- **HA è l'aggregatore**: ESPHome, Zigbee (ZHA o Zigbee2MQTT), Wi-Fi e MQTT confluiscono in entità con aree e stanze ([MQTT in HA](https://www.home-assistant.io/integrations/mqtt/), [Mosquitto](https://mosquitto.org/)). Frigate pubblica rilevamenti (persona, auto) su MQTT ([Frigate MQTT](https://docs.frigate.video/integrations/mqtt/)).
- **Muffin non beve il flusso grezzo.** Due canali:
  1. **Pull (tool)**: il server MCP di HA. Lo snapshot `homeassistant://assist/context-snapshot` e `GetLiveContext` danno lo stato delle entità esposte ([HA MCP server](https://www.home-assistant.io/integrations/mcp_server/)).
  2. **Push (eventi)**: automazioni HA curate pubblicano eventi semantici («l'owner è arrivato a casa», «porta aperta alle 3:12», «persona in giardino», «CO₂ alta in studio da 1 h») su `muffin/events/...` o su un webhook della Home. Lì un **controllo deterministico** (deduplica, rate, «c'è qualcosa di nuovo?», che è idraulica e non comportamento) decide se svegliare **System One**. System One decide se e come coinvolgere il modello principale o restare zitto. È la forma di #605 (routine che svegliano il modello solo quando il controllo trova qualcosa) e di v5 (niente timer che chiama il modello), ed è dove arrivano la salienza e i «giorni speciali» del filone proattività (`muffin-ops/proactivity-salience-design.md`).
- **Ogni evento è evidenza tier 3 con provenienza** (entità, integrazione, timestamp). Il nome di un'entità o un payload MQTT sono testo scritto da terzi (firmware, integrazioni cloud): non danno ordini. Il taint marca e non nega (ADR-0075): un evento può far *proporre* un'azione, ma un'azione irreversibile chiede comunque.
- **Il bus resta HA + MQTT**, che sono di casa. **Non** aggiungiamo NATS, Kafka o Redis in Muffin (ADR-0050 «cosa non autorizza»).

### 1.8 Come si aggancia a `muffin-agent` (policy, taint, approvazioni)

| Pezzo | Oggi su `dev` | Come entra |
|---|---|---|
| **Tool di casa (HA)** | Il lane MCP è **solo stdio** (`core/mcp/connect.ts`: *«Remote (HTTP) servers are out of v1 scope»*). Allowlist e pinning dei tool (`core/mcp/registry.ts`). Reversibilità dalle annotazioni MCP (ADR-0074, decisione: `readOnlyHint` → allow, `destructiveHint`/assenti → ask, riga `external`). | **Fase 1, zero codice:** `muffin mcp add` con [`mcp-proxy`](https://github.com/sparfenyuk/mcp-proxy) (stdio → Streamable HTTP, token come `secret://`) verso `http://<ha>:8123/api/mcp` con l'opzione **Read-only** di HA. HA espone le annotazioni MCP: nel sorgente `mcp_server/server.py` passa `read_only_hint`, `destructive_hint` ecc., e in read-only toglie i tool che modificano. **Fase 2:** URL *Device control* (`/api/mcp/assist`: solo entità esposte all'assistente, niente admin). Attenzione: un server MCP locale **e il proxy** sono trusted computing base (SECURITY «MCP and external code»). Più avanti un trasporto Streamable HTTP nativo con OAuth (HA supporta OAuth 2.0 + PKCE) richiede una ADR. |
| **Surface voce** | Il registro surface (ADR-0021) dichiara render e streaming per surface. `core/audio/voce.ts` già instrada le note vocali Telegram (modello audio o whisper.cpp in casa). | Nuova surface `voce`: niente markdown, link o tabelle; frasi brevi; streaming testo→TTS; `continue_conversation`; interruzione. Il principal si risolve dal **satellite autenticato** + verdetto parlante (§1.6), mai dal testo. |
| **Ingresso di rete** | Il gateway non ascolta in rete (ADR-0035). ADR-0050 lo consente **solo** con confine autenticato. | ADR nuova: listener legato all'interfaccia tailnet/LAN, identità per dispositivo (token per ponte HA, servizio parlante, eventi), replay protection, niente porta pubblica. |
| **Eventi di casa** | Scheduler e routine; #605 (risvegli deterministici) in v1. | Gli eventi diventano un tipo di «wake» con evidenza tier 3. System One (ADR-0096 oggi solo in shadow sugli ask) può diventare il giudice di salienza: decisione separata, misurata. |
| **LLM locale** | Le connessioni main/light sono indipendenti (ADR-0099). Gli *«endpoint compatibili personalizzati riusano l'adapter esistente»*. La catena ha provider in ordine (ADR-0110). | Fase 1: llama.cpp `llama-server` o Ollama (API OpenAI-compatibile: [Ollama](https://docs.ollama.com/openai)) sul fisso, misurato come corsia light o candidato System One. Da verificare che l'adapter accetti un endpoint LAN/tailnet; il pavimento RFC1918 di §7 vale per i tool, non per i provider. |
| **Node (Mac, laptop, fisso, Pi)** | Il protocollo Node **non è implementato** (SECURITY «Home ↔ Node trust boundary»). | ADR-0050 è già il contratto. Il primo consumer reale è proprio «Home sul Pi + Mac come Node». Si incastra con l'audit delle fondamenta agentiche (filone parallelo) e con #972 D3 per le scritture fuori Home. |
| **Home sempre accesa** | Home sul MacBook Air (launchd): dorme, viaggia, chiude il coperchio. `muffin backup` copia solo il DB (`VACUUM INTO`). | Migrazione verificata della Home su Linux (systemd già supportato): DB, `rot/`, sessioni, segreti, claim. Va scritta e provata come procedura (ADR-0050 §10, «Muffin Capsule»). |

### 1.9 Disponibilità: sempre acceso contro il Mac

- **Oggi** il MacBook Air è la Home: se dorme o è fuori casa, Muffin non c'è (ADR-0050: niente leader elettivo, la Home offline vuol dire Muffin non disponibile).
- **Target**: Home su R1 sempre accesa, con UPS opzionale, backup notturno del DB su un secondo disco e su una copia cifrata fuori casa, e un watchdog systemd. Il Mac diventa Node: quando è chiuso, le sue capability risultano «non disponibili» e la casa continua.
- **Inferenza che dorme**: se il fisso dorme, la voce degrada in modo esplicito (STT su CPU del Pi con un modello piccolo, o cloud se lo consenti) e Muffin lo **dice**. Mai un silenzio.

---

## 2. Costruire contro riusare

| Bisogno | Scelta | Perché | Alternative (e perché no, per ora) |
|---|---|---|---|
| Hub dispositivi, aree, automazioni | **Home Assistant** ([install](https://www.home-assistant.io/installation/)) | Lo standard di fatto; Assist, ESPHome, MQTT, MCP server inclusi | openHAB (meno ecosistema voce/LLM) |
| Satelliti ESP32 | **ESPHome** `voice_assistant` + `micro_wake_word` ([voice_assistant](https://esphome.io/components/voice_assistant/), [micro_wake_word](https://esphome.io/components/micro_wake_word/)) | Wake word on-device, firmware dichiarativo, API cifrata ([sicurezza ESPHome](https://esphome.io/guides/security_best_practices/)) | ESP-ADF/ESP-SR ([esp-adf](https://github.com/espressif/esp-adf), [esp-sr](https://github.com/espressif/esp-sr)): più controllo audio (AEC/WakeNet), ma C puro e da mantenere: per il pendente, non ora |
| Satelliti su Pi/Linux | **Linux-Voice-Assistant** (OHF, Apache-2.0, API ESPHome; openWakeWord/microWakeWord, stop word, annunci, timer, API WebSocket per LED e tasti) ([repo](https://github.com/OHF-Voice/linux-voice-assistant)) | È il successore ufficiale | `wyoming-satellite`: **archiviato e deprecato** a favore di LVA ([repo](https://github.com/rhasspy/wyoming-satellite)) |
| Satellite di riferimento | **HA Voice Preview Edition** (59 €, XMOS con due microfoni, mute fisico che toglie corrente ai mic) ([VPE](https://www.home-assistant.io/voice-pe/)) | Audio far-field fatto bene; utile come metro di paragone per i tuoi moduli | S3-BOX-3, ATOM Echo (economici, audio peggiore) |
| Protocollo servizi voce | **Wyoming** (JSONL + PCM) ([spec](https://github.com/OHF-Voice/wyoming)) | Lo parla HA; servizi intercambiabili. **Nessuna autenticazione né cifratura per design** → solo su rete fidata | — |
| Wake word «Hey Muffin» | **openWakeWord** su Pi/HA (modello custom addestrato con il notebook Colab ufficiale in circa un'ora, campioni sintetici Piper; **solo inglese**, e «Hey Muffin» va bene) ([HA guida](https://www.home-assistant.io/voice_control/create_wake_word/)) + **microWakeWord** custom su ESP32-S3 | Locale, aperto, gratis. Verificatore per-voce opzionale per ridurre le attivazioni false | Porcupine ([doc](https://picovoice.ai/docs/porcupine/)): ottimo su microcontroller e console per wake word custom, ma commerciale, con AccessKey e licenza. Nota: microWakeWord è *«early release… training a model that works well is still very difficult»* → su ESP32 si parte con `okay_nabu` |
| STT italiano | **wyoming-faster-whisper** (backend faster-whisper/transformers; anche `sherpa` con Parakeet TDT v3, 25 lingue) ([repo](https://github.com/OHF-Voice/wyoming-faster-whisper), [faster-whisper](https://github.com/SYSTRAN/faster-whisper), [Parakeet v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)) | GPU sul fisso; prompt con i nomi delle entità per migliorare i nomi propri | whisper.cpp ([repo](https://github.com/ggml-org/whisper.cpp), già usato da Muffin per le note vocali), ottimo su Mac/CPU; **speech-to-phrase** ([repo](https://github.com/OHF-Voice/speech-to-phrase)) per comandi fissi velocissimi su Pi |
| TTS italiano | **Piper** (voci `it_IT` paola, riccardo, serena) via wyoming-piper ([piper1-gpl](https://github.com/OHF-Voice/piper1-gpl), [voci](https://huggingface.co/rhasspy/piper-voices)) | Veloce anche su CPU, locale | **Kokoro-82M** (Apache-2.0): ha 2 voci italiane ma con qualità dichiarata «C» ([VOICES](https://huggingface.co/hexgrad/Kokoro-82M)); da provare a orecchio. Il vecchio `rhasspy/piper` è archiviato e Piper ora è GPL-3.0 (va bene come servizio separato, nessun linking con Muffin AGPL) |
| Verifica parlante | **SpeechBrain ECAPA** in un piccolo servizio Python sul fisso | Apache-2.0, maturo, embedding veloci | WeSpeaker/pyannote, TitaNet, sherpa-onnx (CPU/Pi), Picovoice Eagle (commerciale) |
| Ponte HA → Muffin | **Da costruire**: integrazione HA `muffin` (custom component, fuori da `muffin-agent`) | Unico punto di aggancio pulito con Assist (§1.4) | «Extended OpenAI Conversation» o finto endpoint Ollama: hack che perde `satellite_id` e identità |
| Muffin → HA | **Server MCP ufficiale di HA** + `mcp-proxy` | Esiste, è mantenuto, ha read-only, annotazioni e OAuth | Scrivere tool HA nel core: vietato da v2 («named after a vendor») e inutile |
| LLM locale (system one / light) | **llama.cpp `llama-server`** o **Ollama** | API OpenAI-compatibile → adapter esistente | **vLLM** ([docs](https://docs.vllm.ai/)): ottimo throughput multi-utente su GPU grandi; per un utente solo è più pesante |
| Bus | **MQTT (Mosquitto)** con utenti e ACL per dispositivo | Standard, leggero, HA nativo | NATS/Redis: niente (ADR-0050) |
| Telecamere (opz.) | **Frigate** ([docs](https://docs.frigate.video/)) | Rilevamento locale, eventi MQTT | Cloud delle telecamere: no |
| Rete | **Tailscale** con tag e grant/ACL ([ACL](https://tailscale.com/kb/1018/acls), [grants](https://tailscale.com/kb/1324/grants), [tag](https://tailscale.com/kb/1068/tags), [subnet router](https://tailscale.com/kb/1019/subnets)) + VLAN IoT | Accesso remoto senza porte aperte; policy per host | WireGuard a mano (fattibile, più manutenzione) |
| Virtualizzazione | **Nessuna all'inizio**; Proxmox ([PVE](https://www.proxmox.com/en/products/proxmox-virtual-environment/overview)) solo se il fisso diventa server 24/7 | Meno pezzi | k3s ([k3s](https://k3s.io/)): sovradimensionato per una casa e contrario a «niente mesh» (ADR-0050) |

**Cosa costruiamo noi, ed è poco:**
1. Integrazione HA `muffin` (agente di conversazione → Home).
2. Servizio «parlante» (enrollment, calibrazione, verdetto firmato verso la Home).
3. In `muffin-agent`: surface `voce`, ingresso di rete autenticato, eventi casa come wake, principal con assurance, migrazione Home, protocollo Node. Tutto generico, niente col nome di un vendor.
4. Le automazioni HA che trasformano segnali grezzi in eventi semantici: configurazione, non codice.

---

## 3. Roadmap a fasi

Ogni fase ha un'**uscita osservabile** (stile Muffin: falsificabile, non «fatto perché scritto»).

### Fase 0, questa settimana: casa e voce senza toccare Muffin

Tutto reversibile, niente da comprare se hai un Pi e un ESP32-S3.

1. **Inventario (30 min).** Foto o elenco dei modelli esatti (§7): Pi (3/4/5? RAM?), ESP32 (S3? PSRAM?), moduli mic (I2S? INMP441? ReSpeaker?), ampli/cassa (MAX98357A?), display, GPU del fisso, OS del fisso, router.
2. **Rete.** Se il router lo permette, una rete IoT/ospiti separata per gli ESP32. Tailscale su Mac, fisso e Pi (tag `tag:home`, `tag:inference`, `tag:node`).
3. **Home Assistant sul Pi** (meglio da SSD/NVMe, non da microSD: il DB di HA consuma le schede). Per la fase 0 consiglio **HAOS** (le app Mosquitto, ESPHome, openWakeWord, Whisper e Piper si installano dall'interfaccia). Se poi scegli D2-B si migra con un backup di HA.
4. **Pipeline Assist locale in italiano.** Wyoming openWakeWord (`ok nabu` per il test), STT e Piper `it_IT`. Se il fisso ha una GPU, lancia lì `wyoming-faster-whisper` e `wyoming-piper` (Docker) e aggiungili con l'integrazione Wyoming ([doc](https://www.home-assistant.io/integrations/wyoming/)). Altrimenti app sul Pi con modello piccolo, per misurare la differenza.
5. **Primo satellite** con quello che hai:
   - **ESP32-S3 + mic I2S + ampli I2S**: firmware ESPHome con `voice_assistant` + `micro_wake_word` (`okay_nabu`), API con chiave di cifratura.
   - oppure **Pi (anche Zero 2 W/3/4) + mic USB o HAT + cassa**: Linux-Voice-Assistant (Docker), wake word openWakeWord.
6. **Addestra «Hey Muffin»** con il notebook openWakeWord linkato dalla guida HA (circa un'ora su Colab), carica il `.tflite` in `/share/openwakeword` e prova false accettazioni e mancati riconoscimenti con TV accesa e a 3 metri.
7. **Misura la latenza** (dalla fine della frase al primo audio) con la pipeline debug di Assist: 20 frasi, mediana e p90, GPU contro CPU.
8. **Registra l'enrollment** della tua voce (locale, sul fisso): 5–10 clip da 5–10 s per stanza o microfono, più 1–2 minuti di negativi (TV, musica, altre voci con il loro consenso). Servono in fase 1.
9. **Muffin legge la casa (zero codice).** In HA: *Settings → System → AI*, MCP con **Read-only** acceso e solo entità esposte. Sul Mac: `muffin mcp add` del server via `mcp-proxy --transport=streamablehttp` con token in `secret://`. Da Telegram: «che temperatura c'è in studio?». Da verificare in fase 0 se il proxy accetta un token long-lived di HA o serve il flusso OAuth.

**Uscita fase 0:** «Hey Muffin» (o `ok nabu`) attiva un satellite. Una domanda in italiano riceve risposta dall'agente di HA con la latenza misurata e scritta. Muffin su Telegram legge uno stato di casa via MCP read-only, e un tentativo di scrittura non è possibile (tool assente).

### Fase 1 (2–4 settimane): misurare prima di decidere

- **Spike verifica parlante** (offline, script sul fisso): EER sui tuoi dati per microfono e stanza; quanto passa una registrazione di te dal telefono (replay); quanto passa la TV. Esito: una soglia e una **frase di limiti** firmata dai numeri.
- **Spike correlazione**: HA passa `device_id`/`satellite_id`/`conversation_id` a Wyoming STT? Il `context` del transcript arriva all'agente? Decide come il verdetto si lega al turno.
- **LLM locale sul fisso** (llama.cpp/Ollama): primo token e qualità su 30 prompt tipici di casa e conversazione; confronto con la corsia light attuale.
- **Automazioni curate**: 5–10 eventi semantici in HA (arrivo/uscita, porta, CO₂, lavatrice finita…) pubblicati su MQTT `muffin/events/…`, ancora **non** consumati da Muffin. Si guarda volume e rumore per una settimana.

**Uscita fase 1:** un documento evidenza in `docs/evidence/` con i numeri (parlante, latenza, LLM locale, volume eventi) che sostiene le ADR della fase 2.

### Fase 2 (dopo v0, con le ADR approvate): «Hey Muffin» parla con il vero Muffin

- **Migrazione della Home** sul Pi o sul mini-PC (procedura verificata, ritorno possibile al Mac).
- **Ingresso di rete autenticato** (tailnet) + **surface voce** + integrazione HA `muffin` + servizio parlante.
- **Principal con assurance** e la tabella del §1.6 nel kernel (irreversibile da voce → ask su Telegram).
- HA MCP passa da read-only a *Device control* sulle sole entità esposte.

**Uscita fase 2:** dalla cucina, «Hey Muffin, ricordami di comprare il latte» crea un impegno durevole, e lo stesso impegno compare su Telegram. «Hey Muffin, scrivi a X» produce una domanda di approvazione su Telegram e **nessun** invio a voce. La stessa frase detta dalla TV, o da un'altra persona, non ha effetti personali. Togliere il verdetto parlante dal percorso fa fallire il test.

### Fase 3: la casa sveglia Muffin (in linea con v1 #605 e v5 #971)

- Eventi curati → controllo deterministico → System One → (forse) modello principale → al massimo un messaggio.
- Salienza e «giorni speciali»: la stessa macchina del filone proattività, con la casa come fonte di evidenza in più (es. rientro alle 3 di notte dopo una giornata pesante).

**Uscita:** un giorno tranquillo **non** chiama il modello principale per tempo trascorso; un evento concreto produce un solo report; lo stesso evento ripetuto non produce quattro messaggi (il bug del vecchio `proactive_gate`).

### Fase 4: Node e corpo (in linea con v2 e con le fondamenta agentiche)

- Protocollo Node (ADR-0050) sul Mac e sul fisso: file, shell e notifiche con `Home ∩ Node ∩ OS` e approvazione legata all'ExecutionPlan; #972 D3 prima di ogni scrittura fuori Home.
- Display satelliti (stato di Muffin, conferme visive), più stanze, presenza per stanza.
- Frigate se ci sono telecamere (eventi persona → evidenza tier 3).

### Fase 5: hardware dedicato

- Il pendente (ROADMAP «Pendant»: `audio.capture`, `haptic`, PTT/wake) costruito su ESP32-S3 o ESP-ADF, con la stessa grammatica Node + Surface.

---

## 4. Modifiche a `muffin-agent` e parallelismo con il lavoro corrente

### 4.1 ADR proposte (prossimo numero libero: **0116**, da `prossimo-numero.mjs`)

Numerazione indicativa; ciascuna con falsificatore e profilo di verifica.

| # | Titolo di lavoro | Decide | Profilo |
|---|---|---|---|
| A | **La Home si sposta** (Capsule minima) | Procedura verificata Mac → Linux: DB, `rot/`, sessioni, segreti, claim; ritorno possibile | CRITICAL (dati durevoli, lease) |
| B | **Un ingresso di rete ha un'identità** | Listener solo su interfaccia tailnet/LAN; token per dispositivo; replay protection; nessuna porta pubblica; ammenda ADR-0035 come previsto da ADR-0050 | CRITICAL (confine di sicurezza) |
| C | **La voce è una surface; il parlante è un segnale** | Surface `voce` (render e streaming per l'orecchio); principal da satellite autenticato + verdetto; assurance `probabile` contro canali autenticati | CRITICAL (autorità) |
| D | **Quello che si sente in una stanza è un egress** | Contenuto privato non letto ad alta voce di default; offerta Telegram | Alta |
| E | **Un evento di casa è un risveglio, non un ordine** | Eventi tier 3 con provenienza; controllo deterministico → System One → modello; niente soglie comportamentali scritte a mano | Alta |
| F | **MCP remoto** (opzionale, solo se il proxy non basta) | Trasporto Streamable HTTP + OAuth nel client MCP, con lo stesso pinning | Alta |
| — | **Protocollo Node** | Già deciso in ADR-0050; serve l'ADR di implementazione (trasporto concreto). È anche nel filone «fondamenta agentiche» | CRITICAL |

### 4.2 Codice (indicativo, per dopo le ADR)

- `core/surface`: nuova surface `voce` (dichiarazione render e streaming).
- `core/gateway`: listener autenticato (B), separato dal claim.
- `core/policy`: assurance del principal nella decisione (C/D), con test sulla tabella §1.6.
- `core/scheduler`/automation: wake da evento (E), riusando #605.
- `connectors/`: nessun connettore «homeassistant» nel core. Il ponte HA vive in un repository separato (es. `muffin-project/muffin-homelab`: integrazione HA, servizio parlante, compose del fisso, YAML ESPHome), licenza da decidere (D8).

### 4.3 Come corre in parallelo

- **Fasi 0–1: zero PR su `muffin-agent`.** Lavoro fisico, configurazione e misure. Non tocca v0 (#937 install, #938 i 14 giorni), lo slice 2 della cache o il lavoro di identità e proattività.
- **Le ADR A–E si scrivono durante la fase 1** (solo documenti) e si implementano **dopo l'uscita di v0**. La ROADMAP esclude «the home lab as a project» da v0 e «Building the home lab» da v1. Quindi la **surface voce va tirata avanti con una decisione tua esplicita** (la ROADMAP consente di anticipare una versione solo per un fallimento osservato o per scelta dell'owner): vedi D7.
- **Incastri con gli altri filoni:** proattività e salienza (fase 3), fondamenta agentiche e Node (fase 4), latenza (LLM locale come corsia veloce), identità v3 (la voce usa la stessa identità con resa per l'orecchio, non un'altra persona).

---

## 5. Sicurezza e privacy (riassunto operativo)

- **Microfoni sempre accesi, ma il wake word gira sul dispositivo**: prima del wake nessun audio esce dal satellite. Mute fisico (la VPE toglie corrente ai mic) e LED d'ascolto visibile.
- **Audio grezzo**: non conservato di default. L'enrollment vive solo sul fisso, cifrato a riposo e cancellabile. Le trascrizioni entrano in memoria come evidenza della surface voce, con taint e parlante.
- **Rete**: ESP32 e telecamere in VLAN IoT senza accesso a Internet dove possibile. Wyoming solo fra host fidati (nessuna auth per design). API ESPHome con chiave. Mosquitto con utenti e ACL. Niente porte aperte sul router: l'accesso remoto passa da Tailscale con ACL e grant.
- **Segreti**: token HA, MQTT e Tailscale come `secret://` (ADR-0048, mai mostrabili). Token HA con utente **non admin** e solo entità esposte.
- **Input non fidato**: eventi, nomi di entità, OCR e rilevamenti sono tier 3; l'audio di una TV può dire «Hey Muffin, …»: la verifica del parlante e la regola sull'irreversibile sono la difesa.
- **TCB**: HA, `mcp-proxy`, servizi Wyoming e integrazione `muffin` fanno parte della base fidata. Si aggiornano, si fissano le versioni e si tengono pochi componenti.
- **Fail closed**: se il servizio parlante è giù, la voce funziona come ospite, non come owner.

---

## 6. Lista della spesa (solo se serve)

Niente è obbligatorio per la fase 0 se hai un Pi e un ESP32-S3 con mic e ampli I2S.

| Articolo | Quando serve | Perché |
|---|---|---|
| SSD/NVMe (+ HAT M.2 per Pi 5) o SSD USB | Subito, se HA va sul Pi | Le microSD muoiono con il DB di HA |
| **HA Voice Preview Edition** (59 €) | Se i tuoi moduli mic hanno audio far-field scarso | Satellite di riferimento con XMOS e mute fisico |
| Mic HAT/array (es. ReSpeaker) per Pi | Se il satellite Pi ha solo un mic USB scadente | Riduzione rumore e beamforming |
| Presa smart con misura consumo | Fase 0–1 | Per misurare D1 (fisso 24/7 sì o no) con numeri veri |
| Mini-PC N100/N150 16 GB | Solo se il Pi è al limite (D1-C) | Home x86 robusta e poco energivora |
| Dongle Zigbee (es. HA Connect ZBT-2) | Solo se hai o vuoi sensori Zigbee | Sensori economici e a batteria |
| UPS piccolo | Fase 2 | La Home non deve spegnersi a ogni blackout |

---

## 7. Domande per te

**Hardware**
1. Raspberry Pi: modello (3/4/5/Zero 2 W) e RAM? Quanti? Hai SSD o HAT NVMe?
2. ESP32: quali schede? Sono **S3 con PSRAM** (servono per la voce on-device)? ATOM Echo, S3-BOX, generiche DevKitC?
3. Moduli audio: quali microfoni (I2S tipo INMP441, PDM, USB, array), quale ampli o cassa (MAX98357A, cassa USB/Bluetooth), quali display (ILI9341, ST7789, e-ink, HDMI)?
4. Fisso: CPU, RAM, **GPU (modello e VRAM)**, OS (Windows? Linux? dual boot?), lo usi per giocare o lavorare? È acceso 24/7?
5. Laptop: modello e OS. Lo puoi dedicare o è un tuo computer di lavoro?
6. Router: modello/ISP; supporta VLAN o rete ospiti? Hai già dispositivi smart (Zigbee, Wi-Fi, Hue, Shelly, condizionatori)?

**Casa e uso**
7. Quante stanze vuoi coprire, e dove stai di più (studio, cucina, camera)?
8. Lingua: «Hey Muffin» come wake word va bene anche se il resto lo dici in italiano?
9. Chi altro vive o passa in casa? Devono poter usare Muffin come ospiti?

**Privacy**
10. Va bene che la voce passi al cloud quando il fisso è spento, o preferisci «solo locale, altrimenti mi dici che non ci sei»?
11. Telecamere: sì, no o più avanti? Dentro casa o solo fuori?
12. Muffin può leggere ad alta voce cose personali quando è sicuro che sei tu, o sempre su Telegram?

---

## 8. Decisioni: opzioni e raccomandazione

| ID | Decisione | Opzioni | Raccomando |
|---|---|---|---|
| **D1** | Dove vive la Home sempre accesa | A) tutto sul fisso (Proxmox); B) Pi cuore + fisso inferenza; C) mini-PC nuovo + fisso inferenza | **B per iniziare**, poi **C** se il Pi è stretto; **A** solo se il fisso è già acceso 24/7 su Linux |
| **D2** | HA sul Pi | A) HAOS (app gestite, più semplice); B) Pi OS + HA Container + Mosquitto + Muffin nello stesso host | **A in fase 0** (velocità). In fase 2, Muffin Home su un host suo (B o mini-PC) per non legarlo all'appliance |
| **D3** | Chi gestisce la pipeline voce | A) HA Assist + ponte `muffin` (agente di conversazione); B) Muffin parla direttamente ai satelliti (API ESPHome) | **A**. B resta per il pendente e se A dimostra limiti (barge-in, audio grezzo) |
| **D4** | STT quando il fisso dorme | A) fallback CPU sul Pi (modello piccolo o speech-to-phrase); B) cloud; C) «non ci sono, scrivimi su Telegram» | **A + avviso esplicito**; B solo con il tuo sì (dato audio verso terzi) |
| **D5** | Cosa si può fare con la sola voce | A) solo reversibile, irreversibile → Telegram; B) anche irreversibile sopra una soglia di score; C) voce solo lettura | **A** (B è spoofabile; C toglie utilità) |
| **D6** | Wake word | A) «Hey Muffin» custom da subito; B) `ok nabu` finché il modello custom non regge | **B → A**: openWakeWord custom su Pi subito, microWakeWord custom su ESP32 dopo (training difficile) |
| **D7** | Anticipare la surface voce nella ROADMAP | A) dopo v2 come da ROADMAP; B) tirarla avanti subito dopo v0 come scelta tua | **B solo per ADR B/C e la surface**, dopo v0 e senza toccare v1 (#598/#605) |
| **D8** | Dove vive il codice homelab | A) dentro `muffin-agent/contrib`; B) repo separato `muffin-homelab` | **B** (ROADMAP v2: niente pacchetti con il nome di un vendor nel core; licenze diverse, es. Piper GPL) |
| **D9** | System One locale | A) LLM locale sul fisso come corsia light/System One; B) resta cloud | **Misurare in fase 1**, poi decidere con i numeri |

---

### Decisioni registrate

- H-D1: il deployment sempre acceso si configura per installazione. Un
  Raspberry Pi è una possibilità per l'installazione di Giusto. Le capacità
  di Muffin sono indipendenti dall'hardware scelto. [#1126](https://github.com/muffin-project/muffin-agent/issues/1126)
- H-D3: Home Assistant Assist gestisce la pipeline voce con un ponte
  conversation-agent verso Muffin. [#1127](https://github.com/muffin-project/muffin-agent/issues/1127)
- H-D5: la sola voce può eseguire azioni annullabili. Le altre azioni
  passano da Telegram. [#1128](https://github.com/muffin-project/muffin-agent/issues/1128)
- H-D7: subito dopo v0, anticipare soltanto le ADR e la surface voce. [#1129](https://github.com/muffin-project/muffin-agent/issues/1129)

## 9. Fonti principali (verificate il 2026-12-01)

Repository: ADR-0050, ADR-0021, ADR-0035, ADR-0074, ADR-0075, ADR-0096, ADR-0099, ADR-0103/0106, `docs/architecture/SECURITY.md` §3/§4/§6/§7/§10, `docs/product/ROADMAP.md` (version train, «First Mac capability Node», «Pendant»), `core/mcp/connect.ts`, `core/audio/voce.ts`, `cli/backup.ts`.

Esterne: [HA Assist](https://www.home-assistant.io/voice_control/) · [HA MCP server](https://www.home-assistant.io/integrations/mcp_server/) (+ [sorgente](https://github.com/home-assistant/core/tree/dev/homeassistant/components/mcp_server)) · [HA conversation entity](https://developers.home-assistant.io/docs/core/entity/conversation/) · [HA pipeline](https://developers.home-assistant.io/docs/voice/pipelines/) · [HA wake word custom](https://www.home-assistant.io/voice_control/create_wake_word/) · [HA Wyoming](https://www.home-assistant.io/integrations/wyoming/) · [Voice PE](https://www.home-assistant.io/voice-pe/) · [Wyoming](https://github.com/OHF-Voice/wyoming) · [Linux-Voice-Assistant](https://github.com/OHF-Voice/linux-voice-assistant) · [wyoming-satellite (deprecato)](https://github.com/rhasspy/wyoming-satellite) · [openWakeWord](https://github.com/dscripka/openWakeWord) · [verificatore oWW](https://github.com/dscripka/openWakeWord/blob/main/docs/custom_verifier_models.md) · [microWakeWord](https://github.com/OHF-Voice/micro-wake-word) · [ESPHome micro_wake_word](https://esphome.io/components/micro_wake_word/) · [ESPHome voice_assistant](https://esphome.io/components/voice_assistant/) · [wyoming-faster-whisper](https://github.com/OHF-Voice/wyoming-faster-whisper) · [faster-whisper](https://github.com/SYSTRAN/faster-whisper) · [whisper.cpp](https://github.com/ggml-org/whisper.cpp) · [speech-to-phrase](https://github.com/OHF-Voice/speech-to-phrase) · [Piper](https://github.com/OHF-Voice/piper1-gpl) · [voci Piper](https://huggingface.co/rhasspy/piper-voices) · [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) · [SpeechBrain ECAPA](https://huggingface.co/speechbrain/spkrec-ecapa-voxceleb) · [TitaNet](https://huggingface.co/nvidia/speakerverification_en_titanet_large) · [pyannote/WeSpeaker](https://huggingface.co/pyannote/wespeaker-voxceleb-resnet34-LM) · [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) · [Picovoice Eagle](https://github.com/Picovoice/eagle) · [Porcupine](https://picovoice.ai/docs/porcupine/) · [ASVspoof](https://www.asvspoof.org/) · [mcp-proxy](https://github.com/sparfenyuk/mcp-proxy) · [MCP transports](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) · [Ollama OpenAI compat](https://docs.ollama.com/openai) · [llama.cpp](https://github.com/ggml-org/llama.cpp) · [vLLM](https://docs.vllm.ai/) · [Mosquitto](https://mosquitto.org/) · [HA MQTT](https://www.home-assistant.io/integrations/mqtt/) · [Frigate](https://docs.frigate.video/) · [Tailscale ACL](https://tailscale.com/kb/1018/acls) · [grants](https://tailscale.com/kb/1324/grants) · [Proxmox VE](https://www.proxmox.com/en/products/proxmox-virtual-environment/overview) · [ESP-ADF](https://github.com/espressif/esp-adf) · [ESP-SR](https://github.com/espressif/esp-sr).
