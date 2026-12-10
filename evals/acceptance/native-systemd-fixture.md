# Verifica A0 del manager systemd utente

La fixture usa il comando Muffin compilato, due Home temporanee, un provider
finto su loopback e solo unità di prova. `local-two` avvia due processi figli
effimeri e verifica sul socket di controllo che A risponda ancora dopo lo
stop di B. Questa modalità funziona fuori dal runner Actions.

```sh
npm ci
npm run build
node --import tsx evals/acceptance/native-systemd-fixture.ts local-two
```

## Percorso Actions

Il job ordinario `accettazione-shard` usa runner GitHub-hosted Ubuntu 26.04.
Il preflight di #1251 è su `dev` dal commit `2dcc4f03`. Dopo la review del
tree di prova, eseguire la fixture in un solo shard, dopo `npm ci` e
`npm run build`, su un runner fresco della PR. Usare il tree esatto del
candidato per ogni scenario. [#1251](https://github.com/muffin-project/muffin-agent/pull/1251)
Le modalità native eseguono il preflight a ogni invocazione. Richiedono il
manager già attivo e attestato per lo stesso UID. Un prerequisito assente
termina con `BLOCKED` e codice 2 prima delle operazioni della fixture. Il job
deve propagare quel codice.

Nel run del merge group 48629369783, il job `accettazione-shard (1/3)` ha
emesso `ATTESTED` per il manager di quel runner. La ricevuta copre il
preflight. [Log del job 149449099930](https://github.com/muffin-project/muffin-agent/actions/runs/48629369783/job/149449099930)

Le modalità `native-two` e `native-home-binding` richiedono ancora due prove
distinte con un manager attestato sul runner di ciascuna esecuzione.

```sh
node --import tsx evals/acceptance/native-systemd-fixture.ts native-two
# In una composizione di review che includa anche l'head di #1246
node --import tsx evals/acceptance/native-systemd-fixture.ts native-home-binding
```

- `native-two` avvia due unità transitorie con nomi temporanei. Verifica che
  i due PID rispondano sulle rispettive Home e coincidano con i `MainPID`
  delle unità. Dopo `muffin gateway stop` su B attende che la sua unità venga
  scaricata e verifica che A risponda ancora con lo stesso PID. I nomi delle
  unità provengono dalla fixture. L'identità per istanza dell'installer resta
  da verificare separatamente.
- `native-home-binding` richiede il candidato di
  [#1246](https://github.com/muffin-project/muffin-agent/pull/1246). Scrive la
  unità stock in uno slot runtime accertato vuoto usando
  `muffin gateway install --write`. Il `gateway start` su B deve rifiutare,
  lasciare il marcatore identico byte per byte, inviare zero richieste di
  avvio e lasciare il `MainPID` a zero. Lo stesso comando su A deve inviare
  esattamente una richiesta al vero `systemctl` e produrre un gateway pronto
  con Home e PID attestati. La fixture verifica anche i byte della unità.

La fixture verifica i percorsi delle unità prima di fermarle, rimuove i file
che ha creato e verifica lo scaricamento delle unità transitorie. Il launcher
di prova termina dopo 90 secondi con l'uscita che impedisce il riavvio stock.
Le unità transitorie hanno anche un limite di runtime di 90 secondi. Il job
usa il manager già presente, senza privilegi aggiuntivi o attivazione al login.

## Contratto riusabile per #1195

Lo stesso shard può eseguire la sola attestazione subito prima del driver
applicativo dell'owner, sul tree di review di
[#1195](https://github.com/muffin-project/muffin-agent/pull/1195).

```sh
node --import tsx evals/acceptance/native-systemd-fixture.ts native-attest
```

L'owner mantiene il driver e le sue verifiche. Il driver delimita Home,
gateway e worker a una singola richiesta di prova. Osserva gateway e worker
isolati attraverso la sostituzione del gateway, trattiene il prossimo avvio
e interrompe solo il worker di quella richiesta nel caso previsto. La ricevuta
di successo deve seguire un gateway pronto con nuovo PID e SHA atteso,
confermare l'integrità dei dati e registrare una sola risposta simulata. Il
cleanup copre i processi, le unità e le directory di quel tentativo.
