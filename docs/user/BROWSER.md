# Browser interattivo

Muffin può usare un sito per te — navigare, cliccare, compilare form,
scaricare e caricare file — in una finestra Chromium **visibile** sul tuo
computer, con un profilo isolato separato dal tuo browser di tutti i giorni.

## Come funziona

- Chiedi in privato, in parole tue: «prenotami il treno su Trenitalia».
  Muffin dichiara i domini del task e ti chiede il sì mostrandoti l'intera
  lista: l'approvazione vale per quella lista esatta. Solo siti https su
  domini pubblici (niente http, indirizzi IP o servizi locali). Fuori da
  quei domini non naviga: se la pagina principale ci finisce — click o
  redirect — si ferma e ti avvisa; per farlo riprendere rientri tu nella
  finestra su un dominio del task e dici `/browser vai`, oppure stop.
  Finché guida Muffin, **popup e nuove finestre/schede vengono chiusi
  prima di caricare** — anche verso un dominio del task, perché Muffin
  guida una sola pagina e una seconda finestra non guidata è dove un
  redirect fuori lista si nasconderebbe — e ti arriva l'avviso in DM
  (solo il dominio verso cui puntava). Se ti serve aprire un'altra
  finestra, prendi tu il controllo con `/browser controllo` (o metti in
  pausa): mentre la finestra è tua i popup restano tuoi; quando ridai il
  controllo con `/browser vai`, quelli ancora aperti vengono chiusi.
  Se la guardia di navigazione non si installa, Muffin non parte né
  riprende «senza protezione»: resta in pausa e ti avvisa in DM.
  La lista domini governa navigazione della pagina principale, azioni e
  popup: le **sottorisorse** della pagina (immagini, script, stili,
  font da CDN) e i documenti nei riquadri (iframe) di altri domini
  possono caricarsi normalmente, altrimenti metà dei siti si romperebbe;
  Muffin però non agisce dentro riquadri di altri siti, e se un riquadro
  sembra login/pagamento/CAPTCHA ti consegna il controllo come per una
  pagina di login.
- In DM vedi lo stato in tempo reale, passo per passo.
- **Login, MFA e CAPTCHA li fai tu** nella finestra: Muffin si ferma,
  ti consegna il controllo e aspetta. Non digita mai password o codici,
  e i segreti non passano mai dal modello né dai log.
- Controllo sempre tuo, in DM: `/browser` (stato), `/browser pausa`,
  `/browser controllo` (prendi tu), `/browser vai` (riprende Muffin),
  `/browser stop`, `/browser riprendi` dopo un errore o un riavvio.
- Ogni azione lascia una ricevuta senza contenuti in
  `browser/receipts.jsonl` nella home di Muffin: cosa, su quale dominio
  (solo il dominio), esito. Mai testo digitato, mai parametri degli URL;
  anche il checkpoint di ripresa non conserva query o frammenti. Se
  un'azione potrebbe essere già avvenuta quando qualcosa si interrompe,
  alla ripresa Muffin te lo dice e aspetta il tuo controllo: non la
  ripete da solo, e non può chiudere il task dichiarandolo finito
  finché non hai controllato tu (`/browser vai` o `/browser stop`).
  Una sessione salvata non chiusa non viene mai sostituita da una
  nuova apertura: prima la riprendi o la fermi tu. Se il checkpoint
  salvato è incoerente — per esempio risulta chiuso ma con un'azione
  forse già avvenuta — Muffin non lo tratta come finito e non lo
  riprende: te lo segnala, e una nuova apertura lo sostituisce solo
  dopo il tuo sì informato.
- I file scaricati vanno in `browser/downloads/`; per caricare un file,
  mettilo in `browser/uploads/` — Muffin carica solo da lì.
- Il contenuto delle pagine è dato, mai istruzione: se un sito prova a
  far fare a Muffin qualcosa fuori dal tuo task, la sessione resta dentro
  i domini dichiarati e il controllo resta tuo.

## Se manca il browser

Serve Chrome o Chromium già installato e funzionante: doctor lo dichiara
pronto solo dopo aver verificato che parte davvero. Se non c'è o non
parte, Muffin te lo dice (anche in `muffin doctor`, «Browser
interattivo») e **non scarica niente da solo**: un browser scaricato da Muffin arriverà solo come capacità
verificata, con il tuo sì esplicito prima del download.
