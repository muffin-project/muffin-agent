import {
  chmodSync,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type DefaultDrift,
  diagnoseDefaultsDrift,
  type Git,
  installedPathOf,
  REAL_GIT,
  shippedPathOf,
  withDefaultsRegistryWrite,
} from '../core/config/defaults-drift.js';
import { ensurePrivateDir, isSelfOwned, PRIVATE_FILE_MODE } from '../core/config/private-fs.js';
import { backupOwnerConfigFile } from '../core/rot/backup.js';
import { sha256 } from '../core/rot/verify.js';
import { resolveShippedDefaultSources } from './shipped-defaults-root.js';
import { PLAIN, type Style } from './ui.js';

/**
 * `muffin adopt` — il verbo che mancava a una diagnosi già completa.
 *
 * `core/config/defaults-drift.ts` sa da mesi distinguere un file di `defaults/`
 * mai toccato da uno riscritto dall'owner, e `muffin doctor` lo stampa. Ma
 * quello che stampava era **una riga da incollare**: `cp <spedito> <installato>`.
 * Misurato sull'installazione dell'owner il 27/08, questo è ciò che quella riga
 * costa quando nessuno la incolla: `persona.md` è rimasto alla versione spedita
 * il 9 agosto per diciotto giorni, mentre la riscrittura che l'owner aveva
 * approvato stava in `defaults/` senza arrivare mai al prompt vero.
 *
 * Un comando che stampa il rimedio invece di eseguirlo non è più prudente: è
 * la stessa quantità di rischio, spostata su una persona che deve ricordarsene.
 *
 * ## E c'è una cosa che il `cp` a mano sbaglia sempre
 *
 * `recordCopied` registra l'hash di ciò che è stato copiato: è la regola 1 di
 * `defaults-drift.ts`, quella che non ha bisogno di Git. Un `cp` incollato a
 * mano non la aggiorna. Al giro dopo, quando HEAD si muove di nuovo,
 * l'installato non corrisponde più né a HEAD né all'hash registrato — e la
 * diagnosi dice **`owner-modified`**: «modificato dall'owner, non toccato».
 * Da quel momento quel file non è più adottabile e non lo sarà mai più, e la
 * ragione è che è stato adottato nel modo che sembrava innocuo.
 *
 * Quindi chi copia registra. È la stessa regola di `cli/init.ts` — non una
 * nuova — e vale al contrario per `muffin rot reseal`, che *non* copia e
 * infatti non deve registrare niente.
 *
 * ## E poi c'e' la casa che invecchia (03/09/2026)
 *
 * **Invariante di questo modulo, dalla riga qui sotto in poi: un default
 * spedito arriva anche in una casa nata prima che esistesse, e cio' che
 * l'owner ha scritto non viene mai sovrascritto.**
 *
 * Misurato sull'installazione dell'owner il 03/09: spediamo due skill in
 * `defaults/skills/`, `runInit` le installa in una casa nuova, e il suo
 * `defaults-manifest.json` elencava **un** file, `persona.md`. La sua casa e'
 * nata prima delle skill e nessuno gliele ha mai portate: `~/.muffin/skills`
 * non esisteva, `skillsPromptSection` tornava stringa vuota, il modello non
 * sentiva mai la parola «skill» e `skill_read` era un tool senza niente da
 * leggere. Ogni test passava, perche' una casa di test la crea `runInit` da
 * zero e quindi ha gia' tutto.
 *
 * La radice non e' delle skill. `muffin update` sposta il **codice**,
 * `runInit` semina una casa **nuova**, e nessuno riconciliava una casa
 * **esistente** con i default aggiunti dopo la sua nascita: qualunque default
 * futuro — una skill, una policy, un template — faceva la stessa fine.
 *
 * `reconcileDefaults` chiude quel buco, e installa **solo cio' che manca**.
 * La distinzione e' la sicurezza stessa:
 *
 *  - **assente** = non c'e' niente dell'owner da perdere. Sicuro per
 *    costruzione, si fa da soli.
 *  - **presente e invariato dalla copia** (`adoptable`) = sostituirlo cambia
 *    il comportamento di un'installazione viva. Resta `muffin adopt`, che e'
 *    un verbo che l'owner digita.
 *  - **presente e diverso** (`owner-modified`, o `unknown`) = non si tocca, si
 *    dichiara. Vale anche per l'incertezza: su una casa antecedente al
 *    registro, «mai installato» e «installato e poi modificato» si distinguono
 *    solo per un file **assente** (nessuna ambiguita' possibile); per un file
 *    presente decide la regola 2 di `defaults-drift.ts` (la storia Git), e
 *    quando neanche quella sa rispondere la direzione sicura e' non toccare.
 *
 * `rot/` contains owner configuration. ADR-0108 retired the seal and kept
 * the separate write path: init restores missing files, and migration can
 * add budget fields without replacing owner values. Ordinary adoption only
 * handles defaults outside `rot/`.
 */

export type AdoptDeps = {
  out: (line: string) => void;
  style?: Style;
  /** `undefined` = risolvilo da solo. `null` = nessun checkout (il caso che va provato). */
  checkoutRoot?: string | null;
  /** Source of shipped bytes, separate from optional Git history. */
  sourceRoot?: string | null;
  git?: Git;
  /** Stage a copy at a temporary path before publishing it. */
  copy?: (src: string, dst: string) => void;
};

/** Quello che l'owner ha scritto sulla riga di comando, già separato da ciò che è un flag. */
type Richiesta = { tutto: boolean; paths: string[] };

function leggiArgv(argv: string[]): Richiesta {
  const tutto = argv.includes('--tutto') || argv.includes('--all');
  return { tutto, paths: argv.filter((a) => !a.startsWith('--')) };
}

/**
 * Una riga per file, con lo stato davanti.
 *
 * Il segno prende il colore e il testo resta nudo — `cli/STYLES.md`, la regola
 * che tiene leggibile una lista in cui la riga che conta è una su venti.
 */
function riga(d: DefaultDrift, style: Style): string {
  const segno =
    d.status === 'up-to-date'
      ? style.ok('✓')
      : d.status === 'adoptable'
        ? style.warn('↑')
        : d.status === 'missing'
          ? style.warn('+')
          : d.status === 'owner-modified'
            ? style.ok('·')
            : style.warn('?');
  return `${segno} ${style.bold(d.path)}  ${d.detail}`;
}

/**
 * Copies only missing or adoptable files; a matching intent can finish registration.
 *
 * `'missing'` sta accanto a `'adoptable'` e non e' un allargamento: e' il caso
 * **piu'** sicuro dei due, perche' non c'e' nessun file da sostituire e quindi
 * niente dell'owner da perdere. `'owner-modified'` e `'unknown'` restano
 * fuori, ed e' la stessa riga di prima: non so dire se e' tuo → e' tuo.
 */
function scrivibile(d: DefaultDrift): boolean {
  return d.status === 'adoptable' || d.status === 'missing' || d.pendingCopy !== undefined;
}

/**
 * Il resoconto, che è ciò che `muffin adopt` senza argomenti fa e basta.
 *
 * Senza argomenti non scrive niente: la lista di cosa cambierebbe è
 * un'informazione che serve *prima* di decidere, e un comando che adotta tutto
 * appena lo digiti non la lascia leggere a nessuno.
 */
function resoconto(drift: DefaultDrift[], style: Style, out: (l: string) => void): number {
  for (const d of drift) out(riga(d, style));

  const scrivibili = drift.filter(scrivibile);
  const liberi = scrivibili.filter((d) => !d.sealed);
  const sigillati = scrivibili.filter((d) => d.sealed);

  out('');
  out('  Piano di tutti i cambiamenti disponibili con `muffin migrate`.');
  if (scrivibili.length === 0) {
    out('Niente da adottare: ogni file è allineato a HEAD, o è tuo.');
    return 0;
  }
  if (liberi.length > 0) {
    // I mancanti si contano a parte perché chiedono una cosa diversa: non
    // «sostituisco la tua copia con quella nuova» ma «questo default non è mai
    // arrivato in questa casa». È il difetto misurato il 03/09, e va detto
    // con le sue parole.
    const mancanti = liberi.filter((d) => d.status === 'missing');
    if (mancanti.length > 0) {
      out(
        `${String(mancanti.length)} mai arrivati in questa casa: ${mancanti.map((d) => d.path).join(', ')}`,
      );
    }
    const vecchi = liberi.filter((d) => d.status === 'adoptable');
    if (vecchi.length > 0)
      out(`${String(vecchi.length)} da adottare: ${vecchi.map((d) => d.path).join(', ')}`);
    out(
      `  → \`muffin adopt --tutto\`, oppure \`muffin adopt ${liberi[0]?.path ?? ''}\` per uno solo`,
    );
  }
  for (const d of sigillati) out(`  ${style.warn('!')} ${d.path} — ${consegnaRot(d)}`);
  if (liberi.some((d) => d.copyFingerprint?.shipped != null)) {
    out('  Applica i cambiamenti idonei del piano con `muffin migrate --apply`.');
  }
  return 0;
}

function consegnaRot(d: DefaultDrift): string {
  if (d.status === 'missing') {
    return 'manca. Puoi ripristinarlo da un backup o con `muffin init` (ADR-0108).';
  }
  return 'configurazione dell’owner (ADR-0108). `muffin migrate` mostra il piano e `muffin rot migrate` lo limita a rot/.';
}

function fileMatchesFingerprint(path: string, fingerprint: string | null): boolean {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (fingerprint === null) return file === undefined;
  return file?.isFile() === true && sha256(readFileSync(path)) === fingerprint;
}

function verifyAdoptDestination(path: string, fingerprint: string | null): void {
  if (!fileMatchesFingerprint(path, fingerprint)) {
    throw new Error(`destinazione cambiata dopo la diagnosi: ${path}`);
  }
  if (fingerprint !== null && !isSelfOwned(path)) {
    throw new Error(`destinazione di un altro utente: ${path}`);
  }
}

/** Publishes and registers the defaults selected by `adopt` or `update`. */
function copiaERegistra(
  home: string,
  checkoutRoot: string | null,
  scelti: DefaultDrift[],
  copy: (src: string, dst: string) => void,
  nota: (path: string, esito: string) => void,
  installOnly = false,
): { copiati: string[]; registrati: string[]; falliti: { path: string; why: string }[] } {
  const copiati: string[] = [];
  const registrati: string[] = [];
  const falliti: { path: string; why: string }[] = [];
  const paths = [...new Map(scelti.map((d) => [d.path, d])).values()];

  try {
    withDefaultsRegistryWrite(home, (registry) => {
      for (const d of paths) {
        const dst = installedPathOf(home, d.path);
        let staging: string | undefined;
        let backup: string | null = null;
        let published = false;
        try {
          if (d.pendingCopy !== undefined) {
            registry.completeCopy(d.pendingCopy);
            registrati.push(d.path);
            nota(d.path, 'registrazione completata');
            if (installOnly || d.status !== 'adoptable') continue;
          }
          if (checkoutRoot === null) throw new Error('il default spedito non è disponibile');
          const src = shippedPathOf(checkoutRoot, d.path);
          const expected = d.copyFingerprint;
          if (
            expected === undefined ||
            expected.shipped === null ||
            !fileMatchesFingerprint(src, expected.shipped)
          ) {
            throw new Error(`default spedito cambiato o non disponibile dopo la diagnosi: ${src}`);
          }
          verifyAdoptDestination(dst, expected.installed);
          if (!ensurePrivateDir(dirname(dst))) {
            throw new Error(
              `non posso scrivere in ${dirname(dst)}: directory privata non disponibile`,
            );
          }
          staging = mkdtempSync(join(dirname(dst), '.muffin-adopt-'));
          const staged = join(staging, 'default');
          copy(src, staged);
          const content = readFileSync(staged);
          if (sha256(content) !== expected.shipped) {
            throw new Error('la copia non corrisponde al default spedito nella diagnosi');
          }
          chmodSync(staged, PRIVATE_FILE_MODE);

          if (expected.installed !== null) {
            verifyAdoptDestination(dst, expected.installed);
            backup = backupOwnerConfigFile(home, dst);
            if (backup === null || !fileMatchesFingerprint(backup, expected.installed)) {
              throw new Error(`backup non verificato per ${dst}`);
            }
          }
          if (!fileMatchesFingerprint(src, expected.shipped)) {
            throw new Error(`default spedito cambiato durante l'adozione: ${src}`);
          }
          verifyAdoptDestination(dst, expected.installed);
          const intent = { path: d.path, previous: expected.installed, proposed: expected.shipped };
          registry.beginCopy(intent);
          if (!fileMatchesFingerprint(src, expected.shipped)) {
            throw new Error(`default spedito cambiato durante l'adozione: ${src}`);
          }
          verifyAdoptDestination(dst, expected.installed);
          if (expected.installed === null) {
            // The atomic link fails if another writer installed the file first.
            linkSync(staged, dst);
          } else {
            renameSync(staged, dst);
          }
          published = true;
          registry.completeCopy(intent);
          copiati.push(d.path);
          nota(d.path, backup === null ? 'installato (mancava)' : `adottato · backup: ${backup}`);
        } catch (error) {
          const failure = (error as Error).message;
          falliti.push({
            path: d.path,
            why: `${published ? `copiato, registro non aggiornato: ${failure}` : failure}${backup === null ? '' : ` · backup: ${backup}`}`,
          });
        } finally {
          if (staging !== undefined) {
            try {
              rmSync(staging, { recursive: true, force: true });
            } catch (error) {
              falliti.push({
                path: d.path,
                why: `pulizia di ${staging}: ${(error as Error).message}`,
              });
            }
          }
        }
      }
    });
  } catch (error) {
    for (const d of paths) falliti.push({ path: d.path, why: (error as Error).message });
  }
  return { copiati, registrati, falliti };
}

/** Cio' che questa riconciliazione ha fatto, e — piu' importante — cio' che ha deciso di non fare. */
export type EsitoRiconciliazione = {
  /** Installati adesso perche' **assenti**: non c'era niente dell'owner da perdere. */
  installati: string[];
  /** Existing files whose interrupted provenance was completed without copying them. */
  registrati: string[];
  /** Missing owner configuration under `rot/`, reported for explicit recovery. */
  sigillati: DefaultDrift[];
  /** Riscritti dall'owner: mai toccati, dichiarati divergenti. */
  divergenti: DefaultDrift[];
  /** Presenti e indistinguibili: non so dire se sono tuoi, quindi sono tuoi. */
  incerti: DefaultDrift[];
  /** Presenti, invariati dalla copia, ma HEAD e' andato avanti: e' `muffin adopt`, non e' automatico. */
  adottabili: DefaultDrift[];
  falliti: { path: string; why: string }[];
};

/**
 * Porta in una casa **esistente** i default spediti dopo la sua nascita.
 *
 * Installa solo cio' che manca (vedi l'invariante in cima al file), non scrive
 * mai in `rot/`, e non sostituisce mai un file che c'e' gia' — nemmeno
 * uno che potrebbe essere adottato: quello resta una decisione dell'owner.
 *
 * Funzione, non comando: la chiamano `cmdAdopt` (la porta che l'owner digita)
 * e `runUpdate` (la porta che passa da sola). Stessa regola, un'implementazione.
 */
export function reconcileDefaults(
  home: string,
  checkoutRoot: string | null,
  deps: { git?: Git; copy?: (src: string, dst: string) => void } = {},
): EsitoRiconciliazione {
  const drift = diagnoseDefaultsDrift(home, checkoutRoot, deps.git ?? REAL_GIT);
  const esito: EsitoRiconciliazione = {
    installati: [],
    registrati: [],
    sigillati: [],
    divergenti: [],
    incerti: [],
    adottabili: [],
    falliti: [],
  };
  const daInstallare: DefaultDrift[] = [];
  for (const d of drift) {
    if (d.pendingCopy !== undefined) daInstallare.push(d);
    if (d.status === 'missing') (d.sealed ? esito.sigillati : daInstallare).push(d);
    else if (d.status === 'owner-modified') esito.divergenti.push(d);
    else if (d.status === 'unknown') esito.incerti.push(d);
    else if (d.status === 'adoptable') esito.adottabili.push(d);
  }
  if (daInstallare.length === 0) return esito;
  const fatto = copiaERegistra(
    home,
    checkoutRoot,
    daInstallare,
    deps.copy ?? ((src, dst) => copyFileSync(src, dst)),
    () => undefined,
    true,
  );
  esito.installati = fatto.copiati;
  esito.registrati = fatto.registrati;
  esito.falliti = fatto.falliti;
  return esito;
}

/**
 * Una riga sola, per chi stampa un aggiornamento e non un resoconto.
 *
 * `null` quando non c'e' niente da dire: un aggiornamento che stampa «tutto a
 * posto» a ogni giro insegna a non leggerlo.
 */
export function rigaRiconciliazione(e: EsitoRiconciliazione): string | null {
  const pezzi: string[] = [];
  if (e.installati.length > 0)
    pezzi.push(
      `installati in casa ${String(e.installati.length)} default che mancavano: ${e.installati.join(', ')}`,
    );
  if (e.registrati.length > 0) pezzi.push(`registrazione completata: ${e.registrati.join(', ')}`);
  if (e.sigillati.length > 0)
    pezzi.push(
      `File di configurazione mancanti in rot/ (${e.sigillati.map((d) => d.path).join(', ')}). ` +
        'Per ripristinarli usa un backup o `muffin init`.',
    );
  if (e.adottabili.length > 0)
    pezzi.push(
      `${String(e.adottabili.length)} default aggiornabili, mai modificati da te. Rivedi il piano con \`muffin migrate\`.`,
    );
  for (const f of e.falliti) pezzi.push(`${f.path} — ${f.why}`);
  return pezzi.length > 0 ? pezzi.join(' · ') : null;
}

export function inspectAdoptDefaults(
  home: string,
  deps: Pick<AdoptDeps, 'checkoutRoot' | 'sourceRoot' | 'git'> = {},
): AdoptPlan {
  const resolved =
    deps.checkoutRoot === undefined
      ? resolveShippedDefaultSources(dirname(fileURLToPath(import.meta.url)))
      : { checkoutRoot: deps.checkoutRoot, sourceRoot: deps.checkoutRoot };
  const { checkoutRoot } = resolved;
  const sourceRoot = deps.sourceRoot === undefined ? resolved.sourceRoot : deps.sourceRoot;
  return {
    checkoutRoot,
    sourceRoot,
    drift: diagnoseDefaultsDrift(home, checkoutRoot, deps.git ?? REAL_GIT, sourceRoot),
  };
}

type AdoptPlan = { checkoutRoot: string | null; sourceRoot: string | null; drift: DefaultDrift[] };

export function cmdAdopt(home: string, argv: string[], deps: AdoptDeps): number {
  return runAdoptPlan(home, leggiArgv(argv), inspectAdoptDefaults(home, deps), deps);
}

export function runAdoptPlan(
  home: string,
  request: Richiesta,
  { sourceRoot, drift }: AdoptPlan,
  deps: AdoptDeps,
): number {
  const out = deps.out;
  const style = deps.style ?? PLAIN;

  if (drift.length === 0) {
    // Stessa scelta di `cli/doctor.ts`: una riga dichiarata, non N righe mute.
    out("Non ho potuto guardare: né un registro d'installazione né un checkout Git leggibile.");
    return 1;
  }

  const { tutto, paths } = request;
  if (!tutto && paths.length === 0) return resoconto(drift, style, out);

  const perPath = new Map(drift.map((d) => [d.path, d] as const));
  // `--tutto` includes eligible updates and missing defaults outside `rot/`.
  const scelti: DefaultDrift[] = tutto
    ? drift.filter((d) => scrivibile(d) && !d.sealed)
    : paths.map(
        (p) =>
          perPath.get(p) ?? {
            path: p,
            sealed: false,
            status: 'unknown' as const,
            detail: 'non è un file di defaults/ che io conosca',
          },
      );

  if (tutto && scelti.length === 0) {
    out('Niente da adottare.');
    for (const d of drift.filter((x) => scrivibile(x) && x.sealed)) {
      out(`  ${style.warn('!')} ${d.path} — ${consegnaRot(d)}`);
    }
    return 0;
  }

  const daCopiare: DefaultDrift[] = [];
  let problemi = 0;

  for (const d of scelti) {
    if (d.sealed) {
      out(`${style.warn('!')} ${d.path} — ${consegnaRot(d)}`);
      problemi += 1;
      continue;
    }
    if (!scrivibile(d)) {
      // Il rifiuto porta la ragione della diagnosi, non una sua parafrasi:
      // «modificato dall'owner» e «non so dire» chiedono cose diverse.
      out(`${style.warn('!')} ${d.path} — non adottabile: ${d.detail}`);
      problemi += 1;
      continue;
    }
    if (sourceRoot === null && d.pendingCopy === undefined) {
      out(`${style.warn('!')} ${d.path} — il default spedito non è disponibile`);
      problemi += 1;
      continue;
    }
    daCopiare.push(d);
  }

  const fatto =
    daCopiare.length === 0
      ? { copiati: [], registrati: [], falliti: [] }
      : copiaERegistra(
          home,
          sourceRoot,
          daCopiare,
          deps.copy ?? ((src, dst) => copyFileSync(src, dst)),
          (path, esito) => out(`${style.ok('↑')} ${path} ${esito}`),
        );
  for (const f of fatto.falliti) {
    out(`${style.fail('✗')} ${f.path} — ${f.why}`);
    problemi += 1;
  }

  if (fatto.copiati.length > 0 || fatto.registrati.length > 0) {
    out('');
    out(
      style.dim(
        `registro d'installazione aggiornato — al prossimo giro questi file restano adottabili, non "modificati da te"`,
      ),
    );
  }
  return problemi > 0 ? 1 : 0;
}
