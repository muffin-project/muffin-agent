import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import DatabaseCtor from 'better-sqlite3';
import { artifactWorkspacePath, type FsScope } from '../agent/tools/fs.js';
import { loadConfig, paths } from '../core/config/config.js';
import {
  isSameOrNestedPath,
  muffinWorkspace,
  requestedWorkspace,
} from '../core/config/workspace.js';
import { isSafeControlToken } from '../core/gateway/control-socket.js';
import { ProjectRegistry } from '../core/projects/registry.js';
import { loadSealedBudgets } from '../core/rot/budgets.js';
import { mandatoryGuards } from '../core/rot/guards.js';
import { MAX_ARTIFACT_TAIL_BYTES } from '../core/turns/compare-work-artifact.js';
import { type EffectsFilter, formatEffects, localDay, readEffects } from '../core/turns/effects.js';
import {
  ARTIFACTS_UNAVAILABLE,
  compareTerminalWorkArtifact,
  privateArtifactWorkspace,
  privateMcpTail,
  readTerminalWorkArtifact,
  recordTerminalWorkArtifact,
} from '../core/turns/work-artifacts.js';

/**
 * `muffin effects` — il registro degli effetti (D15) da terminale.
 *
 * **Non è la porta dell'owner, ed è deliberato.** La decisione owner del
 * 07/09/2026 (`docs/product/VISION.md`) dice che chi usa Muffin normalmente gli parla:
 * «cosa hai fatto oggi?» arriva al modello, che chiama `sys_effects`. Questo
 * comando sta nel quarto secchio della VISION — *developer/operator
 * interfaces* — e serve a ciò per cui quel secchio esiste: leggere il registro
 * quando il turno non parte, quando il database da guardare non è quello vivo,
 * quando serve una risposta senza spendere un modello.
 *
 * Una sola query per tutte e due le porte (`readEffects`): questo comando e il
 * tool non possono dare risposte diverse alla stessa domanda, perché è
 * letteralmente la stessa funzione.
 *
 * `--db` è opzionale, a differenza di `muffin orientamento`: quel comando
 * esiste per misurare *un* database e il suo mandato vietava di toccare la
 * home dell'owner, mentre questo risponde «cosa ho fatto **io**», e l'io è
 * l'installazione da cui lo lanci. Aperto in sola lettura comunque.
 * La modalità ricevute usa l'installazione locale. I campi viaggiano solo
 * tra l'archivio privato della Home e il terminale.
 */
export const EFFECTS_USAGE = `usage: muffin effects [--turn <id> | --day YYYY-MM-DD | --today] [--db <path>]
       muffin effects --artifacts --turn <id> --session <id> [--record <file> | [--mcp] --tail-bytes <n>]
  cosa e' passato senza domanda, per turno o per giornata: capability, risorsa,
  riga della matrice che l'ha ammesso, classe di reversibilita'.
  --turn  un turno preciso (l'id che il turno stampa alla fine)
  --day   una giornata locale (default: oggi)
  --today esplicito, equivale a nessun filtro
  --db    un database diverso da quello dell'installazione, in sola lettura
  --artifacts  ricevute private del Work indicato, nella sua sessione da terminale
               usa la directory del REPL o il workspace configurato per il gateway
               confronta la ricevuta con il file corrente, se disponibile
  --record     registra o sostituisce la ricevuta di un file del Work
  --mcp        seleziona il risultato testuale della singola chiamata MCP del Work
  --tail-bytes legge fino a ${MAX_ARTIFACT_TAIL_BYTES} byte finali in JSON base64 se il file corrisponde
`;

function printTail(tail: Buffer): number {
  process.stdout.write(
    `${JSON.stringify({ encoding: 'base64', tail: tail.toString('base64') })}\n`,
  );
  return 0;
}

function privateWorkArtifacts(
  home: string,
  turnId: string,
  sessionId: string,
  selectedFile?: string,
  tailBytes?: number,
  mcp = false,
): number {
  try {
    const configured = loadConfig(home).workspace;
    const proposals = [
      requestedWorkspace(home, process.cwd(), configured), // REPL
      requestedWorkspace(home, undefined, configured), // gateway
    ];
    const roots = new Set(
      proposals.map((dir) => (isSameOrNestedPath(dir, home) ? muffinWorkspace(home) : dir)),
    );
    const projects = ProjectRegistry.forHome(home);
    const granted = projects.scopeRoots();
    const scopes: FsScope[] = [...roots]
      .filter((root) => !isSameOrNestedPath(root, home))
      .map((root) => ({
        ...mandatoryGuards(home, root),
        root,
        roots: granted,
        rootsDeny: projects.hardDeny(),
      }));
    const db = new DatabaseCtor(paths(home).db, { readonly: true, fileMustExist: true });
    const binding = (() => {
      try {
        if (mcp && tailBytes !== undefined)
          return privateMcpTail(
            db,
            home,
            turnId,
            sessionId,
            scopes.map((scope) => scope.root),
            tailBytes,
          );
        return privateArtifactWorkspace(db, turnId, sessionId);
      } finally {
        db.close();
      }
    })();
    if (binding === null) throw new Error(ARTIFACTS_UNAVAILABLE);
    if (Buffer.isBuffer(binding)) return printTail(binding);
    const findFile = (file: string) => {
      for (const scope of scopes) {
        const target = artifactWorkspacePath(scope, file, binding);
        if (target !== null) return target;
      }
      return null;
    };
    if (selectedFile !== undefined) {
      const target = findFile(selectedFile);
      if (target === null) throw new Error(ARTIFACTS_UNAVAILABLE);
      recordTerminalWorkArtifact(home, turnId, target);
      process.stdout.write('Private Work receipt recorded.\n');
      return 0;
    }
    const receipt = readTerminalWorkArtifact(home, turnId, binding);
    if (receipt === null) throw new Error(ARTIFACTS_UNAVAILABLE);
    const target = findFile(receipt.path);
    if (target === null || target.path !== receipt.path) throw new Error(ARTIFACTS_UNAVAILABLE);
    const comparison = compareTerminalWorkArtifact(target, receipt, tailBytes);
    if (tailBytes !== undefined) {
      if (comparison.status !== 'matches' || comparison.tail === undefined)
        throw new Error(ARTIFACTS_UNAVAILABLE);
      return printTail(comparison.tail);
    }
    const statusText = {
      matches: 'Current workspace file matches the receipt.',
      differs: 'Current workspace file differs from the receipt.',
      unavailable: 'Current workspace file could not be checked.',
    }[comparison.status];
    process.stdout.write(
      `Private Work receipt (digest at recording time)\n` +
        `${JSON.stringify(receipt.path)} · ${receipt.bytes} bytes · SHA-256 ${receipt.sha256}\n` +
        `${statusText}\n`,
    );
    return 0;
  } catch {
    process.stderr.write(`${ARTIFACTS_UNAVAILABLE}\n`);
    return 1;
  }
}

export function cmdEffects(argv: string[], now: () => Date = () => new Date()): number {
  let values: {
    turn?: string;
    day?: string;
    today?: boolean;
    db?: string;
    artifacts?: boolean;
    mcp?: boolean;
    session?: string;
    record?: string;
    'tail-bytes'?: string;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        turn: { type: 'string' },
        day: { type: 'string' },
        today: { type: 'boolean' },
        db: { type: 'string' },
        artifacts: { type: 'boolean' },
        mcp: { type: 'boolean' },
        session: { type: 'string' },
        record: { type: 'string' },
        'tail-bytes': { type: 'string' },
      },
      allowPositionals: false,
    }) as { values: typeof values });
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n${EFFECTS_USAGE}`,
    );
    return 78;
  }

  const tailValue = values['tail-bytes'];
  if (
    values.artifacts ||
    values.mcp ||
    values.session !== undefined ||
    values.record !== undefined ||
    tailValue !== undefined
  ) {
    const { artifacts, turn, session, db, day, today, record } = values;
    const tailBytes = tailValue === undefined ? undefined : Number(tailValue);
    if (
      artifacts !== true ||
      (values.mcp && tailBytes === undefined) ||
      !isSafeControlToken(turn) ||
      !isSafeControlToken(session) ||
      record === '' ||
      (tailBytes !== undefined &&
        (record !== undefined ||
          !/^[0-9]+$/.test(tailValue ?? '') ||
          tailBytes < 1 ||
          tailBytes > MAX_ARTIFACT_TAIL_BYTES)) ||
      db !== undefined ||
      day !== undefined ||
      today !== undefined
    ) {
      process.stderr.write(EFFECTS_USAGE);
      return 78;
    }
    return privateWorkArtifacts(paths().home, turn, session, record, tailBytes, values.mcp);
  }

  if (values.turn !== undefined && values.day !== undefined) {
    process.stderr.write(
      `--turn e --day sono due domande diverse: scegline una.\n${EFFECTS_USAGE}`,
    );
    return 78;
  }

  const file = values.db ?? paths().db;
  if (!existsSync(file)) {
    process.stderr.write(`nessun database in ${file}\n`);
    return 78;
  }

  /**
   * Il fuso **dell'owner**, dal root of trust sigillato, per la ragione scritta
   * in `agent/tools/effects.ts`: le due porte devono intendere la stessa
   * giornata, e il fuso del processo non è quello dell'owner appena il comando
   * gira dentro un supervisore o su una VPS. Stessa lettura di
   * `cli/jobs.ts#ownerTimezone`, e la stessa caduta a `UTC` quando il root of
   * trust non si legge — un fuso indovinato sarebbe peggio di uno dichiarato.
   *
   * Su un `--db` altrui resta il fuso di **questa** installazione: è l'unico
   * che si possa leggere, e la giornata stampata lo dice nell'intestazione.
   */
  let timeZone = 'UTC';
  try {
    timeZone = loadSealedBudgets(paths().home).quietHours.timezone;
  } catch {
    // Root of trust illeggibile: è un problema di `muffin doctor`, non di
    // questo comando, che deve comunque poter mostrare il registro.
  }

  const adesso = now();
  // Costruito **dentro** il try/catch che segue, non prima: `dayBounds` lancia
  // su una data non valida, e fuori di qui quel lancio usciva da `cmdEffects`
  // come stack trace — `cli/main.ts` non lo cattura. Un errore d'uso deve
  // uscire 78 con una frase, come ogni altro argomento sbagliato.
  const filter = (): EffectsFilter =>
    values.turn !== undefined
      ? { turnId: values.turn }
      : { day: values.day ?? localDay(adesso, timeZone), timeZone };

  const db = new DatabaseCtor(file, { readonly: true, fileMustExist: true });
  try {
    process.stdout.write(`${formatEffects(readEffects(db, filter()))}\n`);
    return 0;
  } catch (error) {
    // Un database piu' vecchio del registro degli effetti non ha le colonne, e
    // dirlo per nome e' piu' utile del messaggio grezzo di SQLite: la cura e'
    // far girare Muffin una volta, che le aggiunge (`ensureColumn`).
    const detail = error instanceof Error ? error.message : String(error);
    if (/no such column/.test(detail)) {
      process.stderr.write(
        `${file} e' stato scritto prima del registro degli effetti e non ha le colonne ` +
          `(${detail}). Fai partire Muffin una volta su questa home: le aggiunge da solo.\n`,
      );
      return 78;
    }
    if (/data non valida/.test(detail)) {
      process.stderr.write(`${detail}\n${EFFECTS_USAGE}`);
      return 78;
    }
    throw error;
  } finally {
    db.close();
  }
}
