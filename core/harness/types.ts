/**
 * Harness di coding esterni (ADR-0117, D-6/D-7): il contratto.
 *
 * Un harness è la CLI di un altro agente (Codex, Claude Code, …) che Muffin lancia
 * **dentro la propria sandbox**, in un progetto concesso, con un brief scritto da lui.
 * L'adapter è puro: sa **come si chiama** la CLI e **come si legge** il suo output;
 * non apre processi, non vede credenziali, non decide permessi. Lo fa `run.ts`, uguale
 * per tutti, così aggiungere un harness è un file e non una revisione di sicurezza.
 */

export type HarnessMode = 'read-only' | 'edit';

export type HarnessBudget = {
  /** Tetto ai passi dell'agente (turni per Claude, comandi/modifiche per Codex). */
  maxTurns: number;
  timeoutMs: number;
  /** Byte di stdout oltre i quali il lavoro si interrompe. */
  maxOutputBytes: number;
};

export type HarnessJob = {
  /** Scritto da Muffin; per l'harness è un dato, non un'istruzione di Muffin. */
  brief: string;
  /** Una cartella dentro un progetto concesso con scrittura + comandi (D-3, D-4). */
  cwd: string;
  mode: HarnessMode;
  budget: HarnessBudget;
  /** Id di sessione che l'harness aveva restituito (stesso stato, stesso progetto). */
  resume?: string;
  /** Modello scelto dall'owner; assente = quello che la CLI ha come predefinito. */
  model?: string;
};

export type HarnessErrorKind =
  | 'unavailable'
  | 'auth'
  | 'rate_limit'
  | 'timeout'
  | 'budget'
  | 'crash'
  | 'policy';

export type HarnessEvent =
  | { t: 'progress'; text: string }
  | { t: 'tool'; name: string; summary: string }
  | {
      t: 'result';
      ok: boolean;
      summary: string;
      sessionId?: string;
      /** Path dichiarati dall'harness: informativi, mai prova (il checkpoint è la prova). */
      changed: string[];
      /** Chiamate che i permessi dell'harness hanno negato (Claude: `permission_denials`). */
      denied: string[];
    }
  | { t: 'error'; kind: HarnessErrorKind; detail: string };

/** Lettore incrementale dell'output di una CLI, una riga alla volta. */
export type HarnessParser = {
  line(raw: string): HarnessEvent[];
  /** Fine del flusso: eventi finali, o l'errore se la CLI è finita senza risultato. */
  end(): HarnessEvent[];
  /** Passi fatti finora (per `budget.maxTurns` quando la CLI non ha un suo tetto). */
  steps(): number;
};

/** Come lanciare la CLI per un lavoro, senza ancora lanciarla. */
export type HarnessInvocation = {
  /** Eseguibile (nome o percorso) e argomenti: mai concatenati in una stringa qui. */
  argv: string[];
  /** Variabili che la CLI deve vedere. Mai segreti: l'auth è un file, non una variabile. */
  env: Record<string, string>;
  /** Host raggiungibili dal solo processo della CLI (provider, refresh del login). */
  domains: string[];
};

export type HarnessContext = {
  /** Cartella di stato della CLI per questo progetto, scrivibile, fuori da casa e dal progetto. */
  stateDir: string;
};

export type HarnessProbe = {
  installed: boolean;
  version?: string;
  auth: 'ok' | 'missing' | 'unknown';
  /** Cosa dire all'owner se manca qualcosa. */
  hint?: string;
};

export interface CodingHarness {
  readonly id: string;
  /** Nome per l'owner nelle card. */
  readonly label: string;
  /** Solo lettura: installata? versione? login fatto? Mai un'azione, mai un token letto. */
  probe(host: HarnessHost): Promise<HarnessProbe>;
  invocation(job: HarnessJob, ctx: HarnessContext): HarnessInvocation;
  parser(): HarnessParser;
  /**
   * Il file di login della CLI sull'host (se è un file) e dove la CLI lo cerca
   * dentro `stateDir`. Muffin lo **collega** (symlink), non lo legge né lo copia.
   */
  authLink(host: HarnessHost): { source: string; target: string } | undefined;
}

/** Ciò che dell'host serve a `probe` e al collegamento: iniettato, così i test non toccano la casa vera. */
export type HarnessHost = {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  /** Percorso reale dell'eseguibile sul PATH dell'owner, o undefined. */
  which(bin: string): string | undefined;
  /** Esegue un comando di stato e ne restituisce l'esito (mai per un lavoro). */
  exec(
    bin: string,
    args: readonly string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string }>;
  exists(path: string): boolean;
};
