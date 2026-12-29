# Browser interattivo

Muffin può usare un sito per te — navigare, cliccare, compilare form,
scaricare e caricare file — in una finestra Chromium **visibile** sul tuo
computer, con un profilo isolato separato dal tuo browser di tutti i giorni.

## Come funziona

- Chiedi in privato, in parole tue: «prenotami il treno su Trenitalia».
  Muffin dichiara i domini del task e ti chiede il sì per un dominio nuovo.
  Fuori da quei domini non naviga: se una pagina ci finisce, si ferma e
  ti avvisa.
- In DM vedi lo stato in tempo reale, passo per passo.
- **Login, MFA e CAPTCHA li fai tu** nella finestra: Muffin si ferma,
  ti consegna il controllo e aspetta. Non digita mai password o codici,
  e i segreti non passano mai dal modello né dai log.
- Controllo sempre tuo, in DM: `/browser` (stato), `/browser pausa`,
  `/browser controllo` (prendi tu), `/browser vai` (riprende Muffin),
  `/browser stop`, `/browser riprendi` dopo un errore o un riavvio.
- Ogni azione lascia una ricevuta senza contenuti in
  `browser/receipts.jsonl` nella home di Muffin: cosa, su quale dominio,
  esito. Mai testo digitato, mai parametri degli URL.
- I file scaricati vanno in `browser/downloads/`; per caricare un file,
  mettilo in `browser/uploads/` — Muffin carica solo da lì.
- Il contenuto delle pagine è dato, mai istruzione: se un sito prova a
  far fare a Muffin qualcosa fuori dal tuo task, la sessione resta dentro
  i domini dichiarati e il controllo resta tuo.

## Se manca il browser

Serve Chrome o Chromium già installato. Se non c'è, Muffin te lo dice
(anche in `muffin doctor`, «Browser interattivo») e **non scarica niente
da solo**: un browser scaricato da Muffin arriverà solo come capacità
verificata, con il tuo sì esplicito prima del download.
