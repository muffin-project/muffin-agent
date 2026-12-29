# Muffin Extensions — ecosistema, capability e pubblicazione

> **Stato: DIREZIONE DI DESIGN · owner 2026-08-18.**
> Non è una specifica runtime e non autorizza l'implementazione pre-Day1.
> `docs/project/OPEN-SOURCE-STRATEGY.md` decide perché esiste un ecosistema; questo
> documento decide la sua forma minima per non trasformare il core in un
> catalogo di integrazioni o il catalogo in codice arbitrario implicitamente
> trusted.

## 1. Package e capability sono cose diverse

Una **extension** è l'unità che una persona installa, aggiorna, rimuove e che una
community può pubblicare e mantenere.

Una **capability** è l'unità su cui il kernel decide authority ed effects.

Quindi non vale né:

```text
plugin = una capability
```

né:

```text
plugin installato = tutto il suo codice è autorizzato a tutto
```

Esempio:

```text
Gmail extension
├─ importer.gmail.history
├─ mail.search
├─ mail.read
├─ mail.draft
└─ mail.send
```

L'extension è una. I poteri restano separati. `mail.read` può essere ALLOW mentre
`mail.send` resta ASK; rimuovere la seconda capability non deve disinstallare la
prima.

## 2. Il core resta stretto

Il core possiede le primitive che devono comporre qualunque use case:

- identity/principal;
- evidence e provenance;
- work e durable turns;
- effects e reversibility;
- policy/authority;
- taint/egress;
- secret references;
- sandbox/containment;
- provider, surface ed extension boundaries;
- introspection.

Non possiede per forza Gmail, Spotify, Home Assistant, Notion, GitHub, browser,
Rizzo PII o la prossima piattaforma che diventa popolare.

**Una capability che un owner non installa non deve esistere nella sua
installazione.** Il core non simula una integrazione assente e non porta il suo
peso operativo per principio.

## 3. `Plugin` è una parola UX, non una sola interfaccia runtime

Per chi usa Muffin può essere ragionevole dire «installa il plugin Gmail».
Internamente, lifecycle diversi non vanno schiacciati in un'interfaccia universale.

Contratti possibili:

- **connector** — ingresso/uscita continuo da una surface o piattaforma;
- **importer** — archivio/dump → evidence con provenance;
- **capability/tool provider** — nuove azioni o letture;
- **provider adapter** — fonte di inferenza;
- **privacy transform** — context → context trasformato localmente;
- **renderer** — rappresentazione di output per una surface;
- **skill** — procedura/prompt/protocollo sopra capability già esistenti;
- **MCP/A2A adapter** — standard boundary verso server/agenti esterni.

Possono condividere packaging, manifest, install/update e governance senza
condividere per forza il lifecycle runtime. Un futuro indirizzo mail di Muffin
e l'account Gmail dell'owner richiedono risorse/grant distinti, pur riusando il
contratto di connessione. Un adapter A2A non conferisce accesso a peer,
memoria o tool perché installato; vale la stessa separazione
package/capability/grant. Destinazione e fase sono in
[Vision](../product/VISION.md#a-distinct-identity-connected-relationships) e
[Roadmap](../product/ROADMAP.md#muffin-network-federated-cooperation-consumer-triggered).

## 4. Manifest prima del codice

Muffin deve poter capire **cosa un'estensione dichiara di voler fare prima di
eseguirne il codice**.

La forma esatta non è ancora decisa, ma il manifest pubblico deve poter esprimere
almeno:

```yaml
id: community.gmail
version: 1.4.0
publisher: github:example
contracts:
  - connector
  - importer
  - capability-provider

capabilities:
  - mail.search
  - mail.read
  - mail.draft
  - mail.send

network:
  allow:
    - gmail.googleapis.com

filesystem:
  read: []
  write: []

secrets:
  - gmail_oauth

effects:
  mail.draft: reversible
  mail.send: outward-irreversible

platforms:
  - macos-arm64
  - linux-x64
```

Questo è **authority richiesta**, non authority concessa. L'installazione fa una
seconda operazione: l'owner vede la richiesta e il kernel crea soltanto le grant
consentite dalla policy.

Il manifest non può auto-autorizzarsi.

## 5. Permission diff come primitive di update

Un update che non cambia authority può seguire il normale percorso di update.
Un update che amplia authority è semanticamente una nuova richiesta.

Esempio:

```text
v1.4
network: gmail.googleapis.com
filesystem: none

v1.5
network: gmail.googleapis.com
filesystem.read: ~/Documents
```

La seconda versione non viene silenziosamente promossa perché «è lo stesso
plugin». Muffin mostra il diff e richiede una nuova decisione.

Stessa regola per:

- nuovi secret;
- nuovi host;
- write scope più largo;
- nuove capability;
- effetto che passa da read/draft a outward;
- nuova surface o principal class.

**Version trust non sostituisce permission review.**

## 6. Catalogo pubblico: metadata e curation, non hosting del runtime

Un futuro catalogo Muffin non deve eseguire gli agenti né ospitare i loro dati.
Può essere una registry di metadata che punta ad artefatti pubblicati altrove
(GitHub release, npm, container registry, pacchetto firmato).

Questo mantiene separati:

```text
publisher identity
metadata + manifest
artifact distribution
curation/review
owner authority
runtime execution
```

Il fatto che una extension sia nel catalogo non le concede nessuna authority
nell'installazione dell'owner.

## 7. Livelli di pubblicazione

I nomi finali sono aperti; la semantica no.

### Local / Unlisted

Installata da path/URL/repository dall'owner.

- manifest valido;
- nessuna review Muffin implicita;
- UI mostra chiaramente origine e authority richiesta;
- utile per sviluppo e use case privati.

### Community

Pubblicabile nel catalogo quando almeno:

- namespace/publisher verificabile;
- manifest schema-valid;
- versione immutabile identificabile;
- source/artifact provenance dichiarata;
- test minimi di install/config;
- permission manifest presente;
- maintainer/codeowner dichiarato;
- documentazione e limiti noti;
- scanner automatici senza finding bloccanti conosciuti.

`Community` significa **identità e baseline verificate**, non «sicuro per
qualsiasi installazione».

### Reviewed

Un livello più alto può richiedere:

- review umana indipendente;
- capability contract tests;
- verifica che il processo non eserciti authority non dichiarata nei test di
  containment;
- recovery/auth failure path;
- update/permission-diff test;
- maintenance attiva;
- security contact;
- storico sufficiente nel catalogo.

La review può decadere se il maintainer sparisce o la nuova versione non mantiene
i requisiti.

### First-party

Mantenuta dal progetto Muffin. Non significa «più potente» e non bypassa il
kernel. È una relazione di manutenzione, non una super-capability.

## 8. Community governance

Il catalogo deve poter crescere senza rendere il core team proprietario di ogni
integrazione.

Forma desiderata:

- ogni extension ha uno o più codeowner;
- piccoli fix possono essere comunitari;
- cambi di manifest/authority ricevono review esplicita;
- versioni malevole o abbandonate possono essere yanked dal catalogo senza
  disinstallazione remota automatica dalle macchine degli owner;
- report di sicurezza hanno canale privato;
- review status e maintenance status sono dati pubblici;
- la community può proporre promotion/demotion di qualità con evidenza.

La curation può diventare distribuita nel tempo; l'authority finale resta sempre
locale all'installazione.

## 9. Validation pipeline

Prima della pubblicazione pubblica, il pipeline dovrebbe poter verificare in modo
automatico ciò che è automatizzabile:

1. schema del manifest;
2. namespace/publisher;
3. artifact digest/version immutabile;
4. dipendenze e lock/provenance disponibili;
5. test dichiarati;
6. secret references — mai valori;
7. capability/resource vocabulary valida;
8. sandbox profile derivabile;
9. network/fs/effect requests visualizzabili all'owner;
10. nessun widening silenzioso rispetto alla versione precedente.

Static analysis e scanner non sono prova che il codice sia innocuo. Quando
l'estensione contiene codice eseguibile, il runtime boundary resta necessario.

## 10. MCP non è automaticamente un Muffin extension sicuro

Un MCP server può essere scoperto tramite registry standard, ma il suo processo
locale resta codice terzo. L'eventuale adapter Muffin può importarne metadata e
tool schema, ma deve poi applicare il modello Muffin di authority/containment.

Quindi:

```text
MCP Registry entry
       ↓ discovery metadata
Muffin extension adapter
       ↓ requested authority
owner/kernel decision
       ↓
contained process / declared trusted code
```

Namespace authenticity, schema pinning e review del catalogo risolvono problemi
diversi. Nessuno dei tre sostituisce il sandbox.

## 11. Skill-maker: imparare una routine non significa allargare authority

Un'idea valida del vecchio Muffin resta utile nella nuova forma: se Muffin nota
che l'owner ripete un workflow, può proporre di renderlo riusabile.

La risposta non deve essere necessariamente «genera codice nel core».

Può essere:

```text
routine osservata
→ usa capability già installate
→ crea una skill locale
```

oppure:

```text
routine osservata
→ manca una capability
→ suggerisce una extension community compatibile
→ owner vede authority richiesta
→ installa oppure rifiuta
```

L'apprendimento migliora il *come*; non inventa nuovi permessi.

## 12. Criterio di successo

L'ecosistema fallisce se per aggiungere Gmail dobbiamo modificare il core.

Fallisce anche se «installare Gmail» equivale a dare a un pacchetto comunitario
accesso indistinto alla macchina.

La forma riuscita è:

> **core piccolo, ecosistema largo, authority stretta e leggibile.**

Il catalogo serve a scoprire e mantenere capability. Il kernel continua a
decidere cosa possono realmente fare su ogni Muffin.
## 13. Prima fetta implementata: capability installabili + doctor in parole semplici (#1323)

La prima fetta non è il catalogo pubblico né le extension di terzi: è il
contratto minimo per cui **Muffin installa da solo una capacità dichiarata,
solo dopo un sì esplicito dell'owner a quella proposta esatta**, e `doctor`
smette di assegnare compiti tecnici all'owner.

Modello (`core/capabilities/`):

- **Manifest tipizzato** (`manifest.ts`): id, versione, piattaforma,
  licenza/redistribuzione, artefatti pinnati (URL https senza credenziali,
  query o fragment — nessun token può viaggiare nell'URL hashato nella
  proposta — + sha256 + byte),
  host di rete dichiarati (gli unici contattabili, redirect inclusi),
  budget disco, autorità richiesta da un vocabolario chiuso. Il manifest è
  dato, mai istruzioni: niente shell, niente script di installazione,
  niente codice inventato dal modello. La proposta mostrata all'owner è
  hashata per intero; il consenso vale solo per quell'hash. Un artefatto
  eseguibile o uno smoke `run` **esige** l'autorità `exec-local-binary`
  dichiarata: la validazione rifiuta il manifest che la omette, la
  proposta deriva comunque l'autorità effettiva (mai «nessun permesso
  speciale» mentre si esegue codice scaricato) e l'installer rifiuta un
  manifest costruito a mano che la sottodichiara.
- **Stato nella home** (`store.ts`): `<home>/capabilities/state.json`
  (scrittura atomica con tmp imprevedibile creato in esclusiva),
  ricevute append-only senza contenuti
  (`receipts.jsonl`: id, versione, hash, host, esito — mai URL completi,
  mai testo dell'owner), file sotto `plugins/<id>/<versione>-<hash>/`.
  Sotto la home ogni componente posseduta da Muffin (`capabilities/`,
  `plugins/`, cartella plugin e versione, genitori degli artefatti,
  foglie state/receipts) deve essere directory/file reale, mai symlink:
  controlli componente per componente via `lstat` e aperture
  `O_NOFOLLOW`, così un link pre-piantato non devia letture, scritture,
  ricevute o cancellazioni ricorsive fuori dalla home; una version dir
  symlink viene riparata scollegando il link, senza toccare il target.
- **Installer** (`installer.ts`): senza consenso non scrive niente e non
  scarica niente. Con consenso: download in staging dentro la cartella del
  plugin, tetto di dimensione dichiarato applicato in streaming, verifica
  sha256, smoke (file integri o esecuzione di un artefatto con argomenti
  fissi da manifest, mai shell), rename atomico, flip atomico dello stato.
  Un fallimento lascia la versione precedente intatta; la cartella della
  vecchia versione resta per il rollback. Enable/disable/remove sono
  azioni esplicite con ricevuta; enable è tenuto alla stessa barra
  dell'install (manifest bloccato, piattaforma non supportata, autorità
  non dichiarata o allargata e non consentita — anche con un update in
  attesa —, file rotti: rifiuto), mentre disable
  e remove restano sempre permessi perché riducono l'autorità. Una
  capacità installata ma uscita dal catalogo resta visibile in `list` e
  `status` come «Serve te», non si può accendere, ma disable/remove
  funzionano dal solo stato: mai un plugin acceso senza via d'uscita.
  Un update che allarga l'autorità è una
  nuova proposta e richiede un nuovo sì, con il permesso nuovo nominato in
  parole semplici (§5).
- **Doctor come conversazione** (`doctor.ts`): ogni finding è `ready` /
  `can-fix` / `needs-owner` — «Pronto / Posso sistemarlo io / Serve te» —
  con una frase semplice e, quando Muffin può agire, un'azione tappabile
  (`label` + id breve da `callback_data` + hash della proposta). Il
  dettaglio tecnico resta disponibile per log e `--json`, mai come titolo
  né come rimedio da eseguire a mano. `muffin doctor` chiude con la sezione
  «In parole semplici»; `muffin capability list|status|install|enable|
  disable|remove` è la superficie CLI dello stesso contratto. La
  classificazione usa lo stesso predicato dell'installer
  (`installBlock`): ciò che l'installer rifiuterebbe non è mai `ready`
  né `can-fix`, e enable non viene mai proposto per un manifest
  bloccato o per un'altra piattaforma.

Confini onesti di questa fetta:

- Solo file semplici: archivi (wheel/zip/tar) richiedono una fetta con
  difese di estrazione dedicate (zip-slip, symlink, path traversal) e non
  sono installabili finché non esiste.
- Il catalogo spedito contiene solo `piper-voice`, **bloccata**: motore
  Piper GPL-3.0, licenza della voce italiana da verificare, pacchetto per
  piattaforma non ancora pinnato. Nessuna URL o checksum inventati; doctor
  nomina la decisione dell'owner e l'installer rifiuta. La via manuale in
  `docs/user/INSTALL.md` resta valida.
- L'autorità dichiarata è grossolana (vocabolario chiuso di cinque voci),
  non ancora le grant per-capability del §1: installare non concede
  autorità runtime oltre quella dichiarata e consentita, e il collegamento
  al kernel/policy è una fetta successiva.
- Le azioni tappabili in chat Telegram sono il contratto già pronto
  (`CapabilityAction`), ma la superficie pulsante è una fetta separata:
  oggi il sì passa da `muffin capability install <id> --yes`. Scadenza e
  uso singolo del consenso appartengono a quella fetta chat.
- Niente lock di concorrenza tra install/toggle simultanei e niente
  rollback transazionale oltre staging+rename+flip atomico: due azioni
  concorrenti sulla stessa home restano un residuo dichiarato.
- `exec-local-binary` è autorità larga: il binario consentito gira come
  l'owner, senza sandbox in questa fetta. Le difese symlink chiudono i
  link pre-piantati e le foglie; lo scambio di una directory intermedia
  a metà operazione da parte di un attore stesso-utente resta un TOCTOU
  best-effort, come in `private-fs.ts`.

Fette successive proposte, in ordine: (1) superficie chat tappabile
Telegram sulle azioni doctor, con consenso legato all'hash e scadenza;
(2) estrazione archivi difesa + ambiente Python isolato nella home, poi
manifest Piper reale con artefatti verificati per piattaforma e decisione
licenza dell'owner; (3) doctor completo sul modello finding (classificare
tutti i check esistenti ready/can-fix/needs-owner con auto-riparazioni
consentite, non solo le capability); (4) grant per-capability collegate a
policy/kernel e catalogo oltre il first-party.
