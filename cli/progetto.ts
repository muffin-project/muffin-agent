import { RepoError, RepoRegistry } from '../core/coding/repos.js';
import { describeWorkspace } from '../core/config/workspace.js';
import {
  isStandaloneGitDirectory,
  type Project,
  ProjectError,
  ProjectRegistry,
} from '../core/projects/registry.js';

/**
 * `muffin progetto` — le cartelle che Muffin può leggere o modificare
 * (ADR-0117, F1). Le concede solo l'owner, da qui: né il modello né una pagina
 * web possono (ADR-0070). Il gateway rilegge il registro a ogni chiamata, quindi
 * una concessione o una revoca valgono dal comando successivo, senza riavvio.
 */
export const PROGETTO_USAGE = `usage:
  muffin progetto                      elenca i progetti concessi
  muffin progetto aggiungi <dir> [--scrittura] [--comandi] [--rete d1,d2] [--git local|publish] [--nome x]
                                       concede una cartella (di default in sola lettura)
  muffin progetto home                 concede la lettura della home, esclusi segreti e dati sensibili
  muffin progetto revoca <id>          toglie la concessione (vale dal comando successivo)
  muffin progetto base <dir> <branch>  base worktree configurata per quel repo (vince sul default rilevato da origin/HEAD; l'override del task vince su entrambi)
`;

export type ProgettoDeps = { out: (line: string) => void; err: (line: string) => void };

/** Cosa del grant oggi si applica davvero. Una riga onesta, non una promessa. */
export function applicazione(p: Project): string[] {
  const note: string[] = [];
  if (isStandaloneGitDirectory(p.path)) {
    note.push(
      'metadati Git. Usa `git worktree list` nel repository per trovare il checkout. Indica la cartella di un checkout con `muffin progetto aggiungi` per usarla in un Work.',
    );
  }
  if (p.exec !== 'none')
    note.push('comandi: coding_run sandboxed in questa radice, con checkpoint (#1339)');
  if (p.net.length > 0) note.push('rete: registrata, non ancora applicata (F4)');
  if (p.git !== 'none') note.push('git: registrato, non ancora applicato (F7/F10)');
  return note;
}

function riga(
  p: Project,
  livello = p.access === 'write' ? 'lettura+scrittura' : 'sola lettura',
): string {
  return `${p.id.padEnd(14)} ${livello.padEnd(18)} ${p.path}`;
}

function elenca(registry: ProjectRegistry, deps: ProgettoDeps): number {
  const concessi = registry.all().filter((p) => p.revokedAt === undefined);
  if (concessi.length === 0) {
    deps.out('nessun progetto concesso: Muffin lavora solo nel suo workspace.');
    deps.out('→ `muffin progetto aggiungi <cartella> --scrittura` per concederne uno.');
    return 0;
  }
  const disponibili = new Set(registry.scopeRoots().map((p) => p.id));
  for (const p of concessi) {
    if (!disponibili.has(p.id)) {
      deps.out(riga(p, 'non disponibile'));
      continue;
    }
    deps.out(riga(p));
    for (const n of applicazione(p)) deps.out(`  · ${n}`);
  }
  return 0;
}

type Parsed = {
  positional: string[];
  scrittura: boolean;
  lettura: boolean;
  comandi: boolean;
  rete: string[];
  git?: 'local' | 'publish';
  nome?: string;
};

function parse(argv: string[]): Parsed | string {
  const out: Parsed = {
    positional: [],
    scrittura: false,
    lettura: false,
    comandi: false,
    rete: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const value = (): string | undefined => argv[++i];
    if (a === '--scrittura') out.scrittura = true;
    else if (a === '--lettura') out.lettura = true;
    else if (a === '--comandi') out.comandi = true;
    else if (a === '--rete') {
      const v = value();
      if (v === undefined) return '--rete vuole un elenco di domini separati da virgola';
      out.rete = v.split(',').filter((d) => d.trim() !== '');
    } else if (a === '--git') {
      const v = value();
      if (v !== 'local' && v !== 'publish') return '--git vuole `local` o `publish`';
      out.git = v;
    } else if (a === '--nome') {
      const v = value();
      if (v === undefined) return '--nome vuole un nome';
      out.nome = v;
    } else if (a.startsWith('--')) return `opzione sconosciuta: ${a}`;
    else out.positional.push(a);
  }
  return out;
}

export function cmdProgetto(home: string, argv: string[], deps?: Partial<ProgettoDeps>): number {
  const out = deps?.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps?.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const io = { out, err };
  const registry = ProjectRegistry.forHome(home);
  const [sub, ...rest] = argv;
  try {
    if (sub === undefined || sub === 'lista') return elenca(registry, io);
    if (sub === '--help' || sub === '-h' || sub === 'help') {
      out(PROGETTO_USAGE.trim());
      return 0;
    }
    if (sub === 'revoca') {
      const [id, ...extra] = rest;
      if (id === undefined || extra.length > 0) {
        err(PROGETTO_USAGE.trim());
        return 2;
      }
      const revocato = registry.revoke(id);
      out(`revocato: ${revocato.id} (${revocato.path}) — vale dal comando successivo`);
      return 0;
    }
    if (sub === 'base') {
      const [dir, branch, ...extra] = rest;
      if (dir === undefined || branch === undefined || extra.length > 0) {
        err(PROGETTO_USAGE.trim());
        return 2;
      }
      // Owner-only explicit choice, saved per repo in repos.json. It
      // grants nothing: a local worktree still needs the live write
      // grant on the checkout, re-verified at creation.
      const repos = RepoRegistry.forHome(home, describeWorkspace(home).workspace);
      try {
        const repo = repos.registerLocal(dir);
        const updated = repos.setDefaultBase(repo.id, branch);
        out(`base configurata: ${updated.id} (${updated.checkoutPath}) -> ${updated.defaultBase}`);
        return 0;
      } catch (error) {
        if (error instanceof RepoError) {
          err(error.message);
          return 2;
        }
        throw error;
      }
    }
    if (sub === 'aggiungi' || sub === 'home') {
      const parsed = parse(rest);
      if (typeof parsed === 'string') {
        err(`${parsed}\n${PROGETTO_USAGE.trim()}`);
        return 2;
      }
      const dir = sub === 'home' ? '~' : parsed.positional[0];
      if (dir === undefined || parsed.positional.length > (sub === 'home' ? 0 : 1)) {
        err(PROGETTO_USAGE.trim());
        return 2;
      }
      if (parsed.comandi && !parsed.scrittura) {
        err(
          '--comandi richiede --scrittura: lettura, scrittura e comandi sono concessioni separate.',
        );
        return 2;
      }
      if (parsed.scrittura && parsed.lettura) {
        err('--scrittura e --lettura insieme non hanno senso: scegline una.');
        return 2;
      }
      const progetto = registry.add({
        path: dir,
        access: parsed.scrittura ? 'write' : 'read',
        ...(parsed.nome === undefined ? {} : { name: parsed.nome }),
        ...(parsed.comandi ? { exec: 'sandboxed' as const } : {}),
        net: parsed.rete,
        ...(parsed.git === undefined ? {} : { git: parsed.git }),
        origin: 'owner_cli',
      });
      out(`concesso: ${riga(progetto)}`);
      for (const n of applicazione(progetto)) out(`  · ${n}`);
      if (progetto.access === 'read' && sub === 'home') {
        out(
          '  · la home è leggibile tranne segreti e dati sensibili (~/.ssh, chiavi, .env, browser, ~/.muffin…)',
        );
      }
      return 0;
    }
    err(`«${sub}» non è un sottocomando di \`muffin progetto\`.\n${PROGETTO_USAGE.trim()}`);
    return 2;
  } catch (error) {
    if (error instanceof ProjectError) {
      err(error.message);
      if (error.remedy) err(`→ ${error.remedy}`);
      return 2;
    }
    throw error;
  }
}
