import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  diagnoseDefaultsDrift,
  readDefaultsRegistry,
  recordCopied,
} from '../core/config/defaults-drift.js';
import { cmdAdopt, reconcileDefaults, rigaRiconciliazione } from './adopt.js';

/**
 * Repository Git veri, come `core/config/defaults-drift.test.ts` e per la
 * stessa ragione: la diagnosi che questo comando *esegue* è quella, e un finto
 * `git log` proverebbe solo che il comando si fida del proprio mock.
 */
function sh(cmd: string, args: string[], cwd: string): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (r.status !== 0)
    throw new Error(`${cmd} ${args.join(' ')} in ${cwd} failed:\n${r.stderr || r.stdout}`);
  return r.stdout;
}

function tmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeCheckout(): string {
  const dir = tmp('muffin-adopt-checkout-');
  sh('git', ['init', '-q'], dir);
  sh('git', ['config', 'user.email', 't@t'], dir);
  sh('git', ['config', 'user.name', 't'], dir);
  mkdirSync(join(dir, 'defaults', 'rot'), { recursive: true });
  writeFileSync(join(dir, 'defaults', 'persona.md'), 'v1\n');
  writeFileSync(join(dir, 'defaults', 'voice.md'), 'v1 voice\n');
  writeFileSync(join(dir, 'defaults', 'rot', 'identity.md'), 'v1 identity\n');
  sh('git', ['add', '.'], dir);
  sh('git', ['commit', '-qm', 'v1'], dir);
  return dir;
}

function commit(dir: string, relPath: string, content: string, message: string): void {
  writeFileSync(join(dir, 'defaults', relPath), content);
  sh('git', ['add', '.'], dir);
  sh('git', ['commit', '-qm', message], dir);
}

/**
 * Un'installazione come la fa `muffin init`: i file copiati, e il registro che
 * dice quale contenuto è stato copiato.
 */
function makeHome(): string {
  const h = tmp('muffin-adopt-home-');
  mkdirSync(join(h, 'rot'), { recursive: true });
  writeFileSync(join(h, 'persona.md'), 'v1\n');
  writeFileSync(join(h, 'voice.md'), 'v1 voice\n');
  writeFileSync(join(h, 'rot', 'identity.md'), 'v1 identity\n');
  recordCopied(h, [
    { path: 'persona.md', content: Buffer.from('v1\n') },
    { path: 'voice.md', content: Buffer.from('v1 voice\n') },
    { path: 'rot/identity.md', content: Buffer.from('v1 identity\n') },
  ]);
  return h;
}

function run(
  home: string,
  checkoutRoot: string | null,
  argv: string[],
): { code: number; out: string } {
  const righe: string[] = [];
  const code = cmdAdopt(home, argv, { out: (l) => righe.push(l), checkoutRoot });
  return { code, out: righe.join('\n') };
}

describe('muffin adopt — senza argomenti guarda e basta', () => {
  /**
   * La lista di cosa cambierebbe serve **prima** di decidere. Un comando che
   * adotta tutto appena lo digiti non la lascia leggere a nessuno.
   */
  it('elenca cosa e adottabile e non tocca un byte', () => {
    const checkout = makeCheckout();
    const h = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');

    const r = run(h, checkout, []);
    expect(r.code).toBe(0);
    expect(r.out).toContain('persona.md');
    expect(r.out).toContain('muffin adopt --tutto');
    expect(r.out).toContain('`muffin migrate`');
    expect(r.out).toContain('`muffin migrate --apply`');
    // Il file installato e' ancora quello di prima.
    expect(readFileSync(join(h, 'persona.md'), 'utf8')).toBe('v1\n');
  });

  it("quando non c'e' niente da fare lo dice, invece di stampare una lista muta", () => {
    const r = run(makeHome(), makeCheckout(), []);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Niente da adottare');
  });
});

describe('muffin adopt — adotta, e registra', () => {
  it('keeps the installed bytes and registry if a backup cannot be created', () => {
    const checkout = makeCheckout();
    const home = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');
    writeFileSync(join(home, 'backups'), 'not a directory\n');
    const registry = readDefaultsRegistry(home);

    const result = run(home, checkout, ['persona.md']);

    expect(result.code).toBe(1);
    expect(result.out).toContain('backup');
    expect(readFileSync(join(home, 'persona.md'), 'utf8')).toBe('v1\n');
    expect(readDefaultsRegistry(home)).toEqual(registry);
  });

  it('discards a failed staging copy without registering partial bytes', () => {
    const checkout = makeCheckout();
    const home = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');
    const registry = readDefaultsRegistry(home);
    const out: string[] = [];

    const code = cmdAdopt(home, ['persona.md'], {
      checkoutRoot: checkout,
      out: (line) => out.push(line),
      copy: (_src, staged) => {
        writeFileSync(staged, 'partial write');
        throw new Error('injected write failure');
      },
    });

    expect(code).toBe(1);
    expect(out.join('\n')).toContain('injected write failure');
    expect(readFileSync(join(home, 'persona.md'), 'utf8')).toBe('v1\n');
    expect(readDefaultsRegistry(home)).toEqual(registry);
    expect(readdirSync(home).some((entry) => entry.startsWith('.muffin-adopt-'))).toBe(false);
  });

  it('keeps an owner edit made after diagnosis and before its file is staged', () => {
    const checkout = makeCheckout();
    const home = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');
    commit(checkout, 'voice.md', 'v2 voice\n', 'voice v2');
    const voice = join(home, 'voice.md');
    const registry = readDefaultsRegistry(home);
    const out: string[] = [];

    const code = cmdAdopt(home, ['persona.md', 'voice.md'], {
      checkoutRoot: checkout,
      out: (line) => out.push(line),
      copy: (src, staged) => {
        if (src.endsWith('persona.md')) {
          writeFileSync(voice, 'owner edit\n');
          throw new Error('injected persona copy failure');
        }
        copyFileSync(src, staged);
      },
    });

    expect(code).toBe(1);
    expect(readFileSync(voice, 'utf8')).toBe('owner edit\n');
    expect(readDefaultsRegistry(home)).toEqual(registry);
    expect(out.join('\n')).toContain('voice.md — destinazione cambiata');
  });

  it('keeps the installed bytes if the shipped source changes after staging', () => {
    const checkout = makeCheckout();
    const home = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');
    const registry = readDefaultsRegistry(home);
    const out: string[] = [];

    const code = cmdAdopt(home, ['persona.md'], {
      checkoutRoot: checkout,
      out: (line) => out.push(line),
      copy: (src, staged) => {
        copyFileSync(src, staged);
        writeFileSync(src, 'different shipped bytes\n');
      },
    });

    expect(code).toBe(1);
    expect(readFileSync(join(home, 'persona.md'), 'utf8')).toBe('v1\n');
    expect(readDefaultsRegistry(home)).toEqual(registry);
    expect(out.join('\n')).toContain('default spedito cambiato');
  });

  it.skipIf(process.getuid === undefined)('refuses to replace a file owned by another UID', () => {
    const checkout = makeCheckout();
    const home = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');
    const installed = join(home, 'persona.md');
    const registry = readDefaultsRegistry(home);
    const uid = vi.spyOn(process, 'getuid').mockReturnValue(statSync(installed).uid + 1);

    try {
      const result = run(home, checkout, ['persona.md']);

      expect(result.code).toBe(1);
      expect(result.out).toContain('destinazione di un altro utente');
      expect(readFileSync(installed, 'utf8')).toBe('v1\n');
      expect(readDefaultsRegistry(home)).toEqual(registry);
    } finally {
      uid.mockRestore();
    }
  });

  it('keeps a file that appears while an update stages a missing default', () => {
    const checkout = makeCheckout();
    const home = makeHome();
    const installed = join(home, 'persona.md');
    rmSync(installed);
    const registry = readDefaultsRegistry(home);

    const result = reconcileDefaults(home, checkout, {
      copy: (src, staged) => {
        copyFileSync(src, staged);
        writeFileSync(installed, 'locally created\n');
      },
    });

    expect(result.installati).toEqual([]);
    expect(result.falliti.map((failure) => failure.path)).toEqual(['persona.md']);
    expect(readFileSync(installed, 'utf8')).toBe('locally created\n');
    expect(readDefaultsRegistry(home)).toEqual(registry);
  });

  it('copia il file spedito su quello installato', () => {
    const checkout = makeCheckout();
    const h = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');

    const r = run(h, checkout, ['persona.md']);
    expect(r.code).toBe(0);
    expect(readFileSync(join(h, 'persona.md'), 'utf8')).toBe('v2\n');
    const backups = join(h, 'backups');
    const [backup] = readdirSync(backups);
    expect(backup).toBeDefined();
    const backupPath = join(backups, backup ?? '');
    expect(r.out).toContain(backupPath);
    expect(readFileSync(backupPath, 'utf8')).toBe('v1\n');
    expect(statSync(backupPath).mode & 0o777).toBe(0o600);
    // Non ha toccato quello che non era stato nominato.
    expect(readFileSync(join(h, 'voice.md'), 'utf8')).toBe('v1 voice\n');
  });

  /**
   * **Il difetto che il `cp` a mano ha e questo comando non deve avere.**
   *
   * `recordCopied` registra l'hash di cio' che e' stato copiato: e' la regola 1
   * di `defaults-drift.ts`, quella che non ha bisogno di Git. Un `cp`
   * incollato non la aggiorna, quindi al giro dopo — HEAD si muove ancora —
   * l'installato non corrisponde ne' a HEAD ne' all'hash registrato, e la
   * diagnosi risponde `owner-modified`: «modificato dall'owner, non toccato».
   * Da li' in poi quel file non e' piu' adottabile e non lo sara' mai piu'.
   *
   * Il test guarda il secondo giro, perche' e' li' che il difetto si vede: al
   * primo, `cp` e `adopt` sembrano identici.
   */
  it('e al giro dopo il file e ancora adottabile, non "modificato da te"', () => {
    const checkout = makeCheckout();
    const h = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');
    expect(run(h, checkout, ['persona.md']).code).toBe(0);

    expect(readDefaultsRegistry(h)?.files.find((f) => f.path === 'persona.md')).toBeDefined();

    // HEAD si muove di nuovo.
    commit(checkout, 'persona.md', 'v3\n', 'persona v3');
    const d = diagnoseDefaultsDrift(h, checkout).find((x) => x.path === 'persona.md');
    expect(d?.status).toBe('adoptable');

    // E infatti si puo' adottare una seconda volta.
    expect(run(h, checkout, ['persona.md']).code).toBe(0);
    expect(readFileSync(join(h, 'persona.md'), 'utf8')).toBe('v3\n');
  });

  it('--tutto prende ogni file adottabile fuori dal sigillo', () => {
    const checkout = makeCheckout();
    const h = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');
    commit(checkout, 'voice.md', 'v2 voice\n', 'voice v2');

    const r = run(h, checkout, ['--tutto']);
    expect(r.code).toBe(0);
    expect(readFileSync(join(h, 'persona.md'), 'utf8')).toBe('v2\n');
    expect(readFileSync(join(h, 'voice.md'), 'utf8')).toBe('v2 voice\n');
  });
});

describe('muffin adopt — cosa si rifiuta di fare', () => {
  /**
   * La proprieta' che conta di piu' di tutte: un file che l'owner ha scritto
   * non viene sovrascritto. La diagnosi lo classifica `owner-modified`, e
   * questo comando non ha una scorciatoia per ignorarla.
   */
  it('non sovrascrive mai un file che hai modificato tu', () => {
    const checkout = makeCheckout();
    const h = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');
    writeFileSync(join(h, 'persona.md'), 'la mia versione, scritta a mano\n');

    const r = run(h, checkout, ['persona.md']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('non adottabile');
    expect(readFileSync(join(h, 'persona.md'), 'utf8')).toBe('la mia versione, scritta a mano\n');
  });

  it('e --tutto non lo prende comunque per la strada', () => {
    const checkout = makeCheckout();
    const h = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');
    writeFileSync(join(h, 'persona.md'), 'la mia versione\n');

    run(h, checkout, ['--tutto']);
    expect(readFileSync(join(h, 'persona.md'), 'utf8')).toBe('la mia versione\n');
  });

  it('preserves owner configuration under rot/ even for a targeted adoption', () => {
    const checkout = makeCheckout();
    const h = makeHome();
    commit(checkout, 'rot/identity.md', 'v2 identity\n', 'identity v2');

    const r = run(h, checkout, ['rot/identity.md']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('`muffin migrate`');
    expect(r.out).toContain('muffin rot migrate');
    expect(r.out).not.toContain('safe mode');
    expect(r.out).not.toContain('muffin rot reseal');
    expect(readFileSync(join(h, 'rot', 'identity.md'), 'utf8')).toBe('v1 identity\n');
  });

  it('the update summary points to migration and keeps missing rot files in explicit recovery', () => {
    const checkout = makeCheckout();
    const h = makeHome();
    commit(checkout, 'persona.md', 'v2\n', 'persona v2');
    commit(checkout, 'rot/policy.json', '{"schemaVersion":1}\n', 'ship policy');

    const summary = rigaRiconciliazione(reconcileDefaults(h, checkout));
    expect(summary).toContain('`muffin migrate`');
    expect(summary).toContain('rot/policy.json');
    expect(summary).toContain('`muffin init`');
    expect(summary).not.toContain('risigill');
    expect(readFileSync(join(h, 'persona.md'), 'utf8')).toBe('v1\n');
  });

  it('e `--tutto` non lo tira dentro: lo nomina e lo lascia stare', () => {
    const checkout = makeCheckout();
    const h = makeHome();
    commit(checkout, 'rot/identity.md', 'v2 identity\n', 'identity v2');

    const r = run(h, checkout, ['--tutto']);
    expect(readFileSync(join(h, 'rot', 'identity.md'), 'utf8')).toBe('v1 identity\n');
    expect(r.out).toContain('rot/identity.md');
    expect(r.out).toContain('muffin rot migrate');
    expect(r.out).not.toContain('rot reseal');
  });

  it('un file che non esiste in defaults/ e un errore, non un silenzio', () => {
    const r = run(makeHome(), makeCheckout(), ['inventato.md']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('inventato.md');
  });

  /**
   * Senza checkout la diagnosi cade sul registro e risponde `unknown`: non sa
   * se HEAD sia andato avanti. Un comando che copiasse comunque non avrebbe
   * niente da cui copiare — e infatti si ferma dicendolo (ADR-0008: degrado
   * dichiarato, mai in silenzio).
   */
  it('senza un checkout leggibile non inventa una sorgente', () => {
    const h = makeHome();
    const r = run(h, null, ['--tutto']);
    expect(readFileSync(join(h, 'persona.md'), 'utf8')).toBe('v1\n');
    expect(r.out).toContain('Niente da adottare');
  });
});
