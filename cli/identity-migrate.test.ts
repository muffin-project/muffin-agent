import {
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveIdentityLayers, SHIPPED_IDENTITY } from '../agent/context/identity.js';
import { paths } from '../core/config/config.js';
import { recordCopied } from '../core/config/defaults-drift.js';
import { applyIdentityMigration, planIdentityMigration } from './identity-migrate.js';
import { runInit } from './init.js';
import { cmdMigrationPlan } from './migration-plan.js';
import { runRotMigrate } from './rot-migrate.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    fsyncSync: vi.fn(fs.fsyncSync),
    linkSync: vi.fn(fs.linkSync),
    writeFileSync: vi.fn(fs.writeFileSync),
  };
});

/**
 * ADR-0112, emendamento del 26/11/2026: il passaggio assistito da una
 * rot/identity.md modificata a mano a fondazione + user.md. Solo Home
 * temporanee e testi inventati: nessun dato personale vero.
 */

const roots: string[] = [];
afterEach(() => {
  vi.mocked(fsyncSync).mockReset();
  vi.mocked(linkSync).mockReset();
  vi.mocked(writeFileSync).mockReset();
  vi.unstubAllEnvs();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function freshHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'muffin-identity-migrate-'));
  roots.push(root);
  vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'));
  const home = join(root, 'home');
  runInit({ home, apiKey: 'sk-fixture-never-called' });
  return home;
}

const homeCopy = (home: string) => join(paths(home).rot, 'identity.md');
const shipped = () => readFileSync(SHIPPED_IDENTITY, 'utf8');

function handEdit(home: string, extra: string): void {
  writeFileSync(homeCopy(home), `${shipped()}\n${extra}`);
}

describe('planIdentityMigration', () => {
  it('una casa nuova non ha niente da migrare', () => {
    expect(planIdentityMigration(freshHome()).kind).toBe('not-needed');
  });

  it('con user.md già presente non propone di sovrascriverlo', () => {
    const home = freshHome();
    handEdit(home, 'Riga mia (fixture).\n');
    writeFileSync(paths(home).user, 'Già scritto (fixture).\n');
    const plan = planIdentityMigration(home);
    expect(plan.kind).toBe('not-needed');
    if (plan.kind === 'not-needed') expect(plan.reason).toContain('esiste già');
  });

  it('una copia modificata a mano dà le sole righe dell’owner, senza scrivere niente', () => {
    const home = freshHome();
    handEdit(home, '## Preferenze (fixture)\n\n- Risposte brevi.\n');
    const before = readFileSync(homeCopy(home));
    const plan = planIdentityMigration(home);
    expect(plan.kind).toBe('ready');
    if (plan.kind !== 'ready') return;
    expect(plan.text).toBe('## Preferenze (fixture)\n\n- Risposte brevi.');
    expect(existsSync(paths(home).user)).toBe(false);
    expect(readFileSync(homeCopy(home))).toEqual(before);
  });

  it('oltre il tetto conserva il patto e richiede una scelta', () => {
    const home = freshHome();
    const lunga = Array.from(
      { length: 400 },
      (_, i) => `- riga fixture numero ${String(i)} abbastanza lunga`,
    ).join('\n');
    handEdit(home, `${lunga}\n`);
    const plan = planIdentityMigration(home);
    expect(plan.kind).toBe('needs-review');
    expect(existsSync(paths(home).user)).toBe(false);
  });
});

describe('applyIdentityMigration', () => {
  it('fa il backup, crea user.md 0600 e la casa passa a fondazione + user.md', () => {
    const home = freshHome();
    handEdit(home, '- Risposte brevi (fixture).\n');
    const copyBefore = readFileSync(homeCopy(home));
    const plan = planIdentityMigration(home);
    if (plan.kind !== 'ready') throw new Error('plan not ready');

    const done = applyIdentityMigration(home, plan, new Date('2026-11-26T12:00:00Z'));

    if (done.backup === null) throw new Error('no backup');
    expect(readFileSync(done.backup)).toEqual(copyBefore);
    expect(statSync(done.backup).mode & 0o777).toBe(0o600);
    expect(statSync(paths(home).user).mode & 0o777).toBe(0o600);
    const layers = resolveIdentityLayers(home);
    expect(layers.mode).toBe('foundation+user');
    expect(layers.pact.file).toBe(SHIPPED_IDENTITY);
    // Il commento d'intestazione non entra nel prompt; le righe sì.
    expect(layers.user?.text).toBe('- Risposte brevi (fixture).');
    // La copia in home resta com'era: non è più letta, non è riscritta.
    expect(readFileSync(homeCopy(home))).toEqual(copyBefore);
  });

  it('lascia il patto attivo se cambia tra anteprima e scrittura', () => {
    const home = freshHome();
    handEdit(home, '- Prima preferenza (fixture).\n');
    const plan = planIdentityMigration(home);
    if (plan.kind !== 'ready') throw new Error('plan not ready');

    handEdit(home, '- Seconda preferenza (fixture).\n');

    expect(() => applyIdentityMigration(home, plan)).toThrow(/dopo l’anteprima/);
    expect(existsSync(paths(home).user)).toBe(false);
  });

  it('refuses changed legacy bytes even when the displayed preferences are identical', () => {
    const home = freshHome();
    handEdit(home, '- Risposte brevi (fixture).\n');
    const plan = planIdentityMigration(home);
    if (plan.kind !== 'ready') throw new Error('plan not ready');

    handEdit(home, '- Risposte brevi (fixture).\n\n<!-- owner note -->\n');
    expect(planIdentityMigration(home)).toMatchObject({ kind: 'ready', text: plan.text });
    expect(() => applyIdentityMigration(home, plan)).toThrow(/dopo l’anteprima/);
    expect(existsSync(paths(home).user)).toBe(false);
    expect(readdirSync(join(home, 'backups'))).toEqual([]);
  });

  it('leaves the live identity intact when an overlay write fails after writing some bytes', async () => {
    const home = freshHome();
    handEdit(home, '- Risposte brevi (fixture).\n');
    const plan = planIdentityMigration(home);
    if (plan.kind !== 'ready') throw new Error('plan not ready');
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(writeFileSync).mockImplementation((path, data, options) => {
      if (typeof data === 'string' && data.includes('Le tue preferenze personali')) {
        fs.writeFileSync(path, '<!-- only the first bytes', options);
        throw new Error('fixture short write');
      }
      fs.writeFileSync(path, data, options);
    });

    expect(() => applyIdentityMigration(home, plan)).toThrow('fixture short write');
    expect(resolveIdentityLayers(home).mode).toBe('foundation+legacy-preferences');
    expect(existsSync(paths(home).user)).toBe(false);
    expect(readdirSync(home).filter((file) => file.startsWith('.muffin-owner-write-'))).toEqual([]);
    const backups = join(home, 'backups');
    const entries = readdirSync(backups);
    expect(entries).toHaveLength(1);
    expect(readFileSync(join(backups, entries[0] ?? ''))).toEqual(readFileSync(homeCopy(home)));
  });

  it('publishes neither overlay nor backup when the backup sync fails', () => {
    const home = freshHome();
    handEdit(home, '- Risposte brevi (fixture).\n');
    const plan = planIdentityMigration(home);
    if (plan.kind !== 'ready') throw new Error('plan not ready');
    vi.mocked(fsyncSync).mockImplementationOnce(() => {
      throw new Error('fixture backup sync failure');
    });

    expect(() => applyIdentityMigration(home, plan)).toThrow('fixture backup sync failure');
    expect(existsSync(paths(home).user)).toBe(false);
    expect(readdirSync(join(home, 'backups'))).toEqual([]);
  });

  it('non sovrascrive un user.md comparso nel frattempo', () => {
    const home = freshHome();
    handEdit(home, '- Riga (fixture).\n');
    const plan = planIdentityMigration(home);
    if (plan.kind !== 'ready') throw new Error('plan not ready');
    writeFileSync(paths(home).user, 'scritto a mano nel frattempo\n');
    expect(() => applyIdentityMigration(home, plan)).toThrow(/esiste già/);
    expect(readFileSync(paths(home).user, 'utf8')).toBe('scritto a mano nel frattempo\n');
  });

  it('does not clobber an owner file created at the moment of publication', async () => {
    const home = freshHome();
    handEdit(home, '- Risposte brevi (fixture).\n');
    const plan = planIdentityMigration(home);
    if (plan.kind !== 'ready') throw new Error('plan not ready');
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(linkSync).mockImplementation((source, destination) => {
      if (destination === plan.userFile) fs.writeFileSync(destination, 'owner won\n');
      fs.linkSync(source, destination);
    });

    expect(() => applyIdentityMigration(home, plan)).toThrow(/esiste già/);
    expect(readFileSync(plan.userFile, 'utf8')).toBe('owner won\n');
    expect(readdirSync(home).filter((file) => file.startsWith('.muffin-owner-write-'))).toEqual([]);
  });

  it('keeps the approved source backup if the owner edits the legacy file during staging', async () => {
    const home = freshHome();
    handEdit(home, '- Risposte brevi (fixture).\n');
    const before = readFileSync(homeCopy(home));
    const plan = planIdentityMigration(home);
    if (plan.kind !== 'ready') throw new Error('plan not ready');
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(fsyncSync)
      .mockImplementationOnce(fs.fsyncSync)
      .mockImplementationOnce((fd) => {
        handEdit(home, '- Il nuovo patto resta qui (fixture).\n');
        fs.fsyncSync(fd);
      });

    expect(() => applyIdentityMigration(home, plan)).toThrow(/dopo l’anteprima/);
    expect(existsSync(paths(home).user)).toBe(false);
    expect(readFileSync(homeCopy(home), 'utf8')).toContain('Il nuovo patto resta qui');
    const backups = join(home, 'backups');
    const entries = readdirSync(backups);
    expect(entries).toHaveLength(1);
    expect(readFileSync(join(backups, entries[0] ?? ''))).toEqual(before);
  });
});

describe('muffin rot migrate (identità)', () => {
  const run = async (
    home: string,
    argv: string[],
    confirm?: (q: string) => Promise<string | undefined>,
  ) => {
    const lines: string[] = [];
    const code = await runRotMigrate(home, argv, {
      out: (l) => lines.push(l),
      ...(confirm ? { confirm } : {}),
    });
    return { code, text: lines.join('\n') };
  };

  it('senza terminale e senza --apply mostra l’anteprima e non scrive niente', async () => {
    const home = freshHome();
    handEdit(home, '- Riga mia (fixture).\n');
    const r = await run(home, []);
    expect(r.code).toBe(0);
    expect(r.text).toContain('│ - Riga mia (fixture).');
    expect(r.text).toContain('muffin rot migrate --apply');
    expect(existsSync(paths(home).user)).toBe(false);
    expect(resolveIdentityLayers(home).mode).toBe('foundation+legacy-preferences');
  });

  it('senza --apply non aggiunge i campi budget mancanti', async () => {
    const home = freshHome();
    const budgets = join(paths(home).rot, 'budgets.json');
    writeFileSync(budgets, '{"schemaVersion":1,"monthlyUsd":80}\n');
    const before = readFileSync(budgets, 'utf8');
    const r = await run(home, []);
    expect(r.code).toBe(0);
    expect(readFileSync(budgets, 'utf8')).toBe(before);
    expect(r.text).toMatch(/Niente scritto senza --apply|da scrivere: rot\/budgets\.json/);
  });

  it('does not ask to rewrite complete budgets for formatting alone', async () => {
    const home = freshHome();
    const budgets = join(paths(home).rot, 'budgets.json');
    const before = JSON.stringify(JSON.parse(readFileSync(budgets, 'utf8')));
    writeFileSync(budgets, before);
    const backups = join(home, 'backups');
    const backupsBefore = readdirSync(backups).sort();
    const confirm = vi.fn(async () => 'sì');

    expect((await run(home, [], confirm)).code).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
    expect((await run(home, ['--apply'])).code).toBe(0);
    expect(readFileSync(budgets, 'utf8')).toBe(before);
    expect(readdirSync(backups).sort()).toEqual(backupsBefore);
  });

  it('--apply sposta le righe e attiva fondazione + user.md', async () => {
    const home = freshHome();
    handEdit(home, '- Riga mia (fixture).\n');
    const r = await run(home, ['--apply']);
    expect(r.code).toBe(0);
    expect(r.text).toContain('scritto:');
    expect(resolveIdentityLayers(home).mode).toBe('foundation+user');
  });

  it('esplicita una sottrazione e --apply conserva il patto senza creare un overlay', async () => {
    const home = freshHome();
    const pact = shipped().replace(/## Registro[\s\S]*?(?=\n## |$)/, '');
    expect(pact).not.toBe(shipped());
    writeFileSync(homeCopy(home), pact);

    const preview = await run(home, []);
    const applied = await run(home, ['--apply']);

    expect(preview.text).toContain('può ripristinare indicazioni che avevi tolto');
    expect(applied.code).toBe(1);
    expect(existsSync(paths(home).user)).toBe(false);
    expect(readFileSync(homeCopy(home), 'utf8')).toBe(pact);
    expect(resolveIdentityLayers(home).mode).toBe('legacy-home');
  });

  it('su un terminale chiede, e un no non scrive', async () => {
    const home = freshHome();
    handEdit(home, '- Riga mia (fixture).\n');
    const asked: string[] = [];
    const r = await run(home, [], async (q) => {
      asked.push(q);
      return 'n';
    });
    expect(asked).toHaveLength(1);
    expect(r.text).toContain('Niente scritto');
    expect(existsSync(paths(home).user)).toBe(false);
  });

  it('su un terminale un sì applica', async () => {
    const home = freshHome();
    handEdit(home, '- Riga mia (fixture).\n');
    await run(home, [], async () => 'sì');
    expect(resolveIdentityLayers(home).mode).toBe('foundation+user');
  });

  it('refuses to write budget fields when an owner edit invalidates the accepted preview', async () => {
    const home = freshHome();
    const budgets = join(paths(home).rot, 'budgets.json');
    const initial = '{"schemaVersion":1,"monthlyUsd":81}';
    const edited = '{"schemaVersion":1,"monthlyUsd":37}';
    writeFileSync(budgets, initial);
    const backups = join(home, 'backups');
    const backupsBefore = readdirSync(backups).sort();

    const result = await run(home, [], async () => {
      writeFileSync(budgets, edited);
      return 'sì';
    });

    expect(result.code).toBe(1);
    expect(result.text).toContain('è cambiato dopo l’anteprima');
    expect(readFileSync(budgets, 'utf8')).toBe(edited);
    expect(readdirSync(backups).sort()).toEqual(backupsBefore);
  });

  it('un flag sconosciuto è un errore d’uso, prima di toccare qualunque cosa', async () => {
    const home = freshHome();
    const r = await run(home, ['--force']);
    expect(r.code).toBe(78);
  });
});

describe('muffin migrate', () => {
  const sourceRoot = dirname(dirname(dirname(SHIPPED_IDENTITY)));

  it('previews without changes, applies the safe plan once and preserves owner values', () => {
    const home = freshHome();
    const checkoutRoot = join(dirname(home), 'checkout');
    const defaults = join(checkoutRoot, 'defaults');
    mkdirSync(defaults, { recursive: true });
    writeFileSync(join(defaults, 'untouched.md'), 'new default\n');
    writeFileSync(join(defaults, 'custom.md'), 'new default\n');
    writeFileSync(join(defaults, 'missing.md'), 'new default\n');
    writeFileSync(join(home, 'untouched.md'), 'old default\n');
    writeFileSync(join(home, 'custom.md'), 'owner version\n');
    recordCopied(home, [
      { path: 'untouched.md', content: Buffer.from('old default\n') },
      { path: 'custom.md', content: Buffer.from('old default\n') },
    ]);
    const budgets = join(paths(home).rot, 'budgets.json');
    const oldBudgets = JSON.parse(readFileSync(budgets, 'utf8'));
    delete oldBudgets.unmetered;
    oldBudgets.quietHours.timezone = 'America/Toronto';
    writeFileSync(budgets, JSON.stringify(oldBudgets));
    handEdit(home, '- Private preference fixture.\n');

    const watched = [
      budgets,
      homeCopy(home),
      paths(home).defaultsManifest,
      join(home, 'untouched.md'),
    ];
    const before = watched.map((file) => readFileSync(file, 'utf8'));
    const backups = join(home, 'backups');
    const backupsBefore = readdirSync(backups).sort();
    const out = vi.fn<(line: string) => void>();
    const err = vi.fn<(line: string) => void>();
    expect(cmdMigrationPlan(home, [], { out, err, checkoutRoot })).toBe(0);
    expect(err).not.toHaveBeenCalled();
    const text = out.mock.calls.flat().join('\n');

    expect(text).toContain('Default mancanti installabili da muffin update: missing.md');
    expect(text).toContain('Default aggiornabili, mai modificati da te: untouched.md');
    expect(text).toContain('Default personalizzati o di origine incerta: custom.md');
    expect(text).toContain('`muffin migrate --apply`');
    expect(text).toContain('campi da aggiungere a rot/budgets.json (unmetered)');
    expect(text).toContain('preferenze già attive');
    expect(text).toContain('`muffin rot migrate`');
    expect(text).not.toContain('Private preference fixture');
    expect(watched.map((file) => readFileSync(file, 'utf8'))).toEqual(before);
    expect(readdirSync(backups).sort()).toEqual(backupsBefore);
    expect(existsSync(paths(home).user)).toBe(false);
    expect(existsSync(join(home, 'missing.md'))).toBe(false);

    expect(cmdMigrationPlan(home, ['--apply'], { out, err, checkoutRoot })).toBe(0);
    expect(readFileSync(join(home, 'untouched.md'), 'utf8')).toBe('new default\n');
    expect(readFileSync(join(home, 'missing.md'), 'utf8')).toBe('new default\n');
    expect(readFileSync(join(home, 'custom.md'), 'utf8')).toBe('owner version\n');
    const next = JSON.parse(readFileSync(budgets, 'utf8'));
    expect(next.quietHours.timezone).toBe('America/Toronto');
    expect(next.unmetered).toEqual([]);
    expect(resolveIdentityLayers(home).user?.text).toBe('- Private preference fixture.');
    const backedUp = readdirSync(backups).sort();
    const contents = backedUp.map((entry) => readFileSync(join(backups, entry), 'utf8'));
    expect(contents).toEqual(expect.arrayContaining([before[0], before[1], 'old default\n']));

    out.mockClear();
    expect(cmdMigrationPlan(home, ['--apply'], { out, err, checkoutRoot })).toBe(0);
    expect(out.mock.calls.flat().join('\n')).toContain('Nessuna modifica automatica da applicare');
    expect(readdirSync(backups).sort()).toEqual(backedUp);
  });

  it('reports a partial run and retries only the budget that changed after the plan', () => {
    const home = freshHome();
    const budgets = join(paths(home).rot, 'budgets.json');
    writeFileSync(budgets, '{"schemaVersion":1,"monthlyUsd":81}');
    handEdit(home, '- Preference fixture.\n');
    const edited = '{"schemaVersion":1,"monthlyUsd":37}';
    const out = vi.fn((line: string) => {
      if (line.startsWith('Identità: puoi salvare')) writeFileSync(budgets, edited);
    });
    const err = vi.fn<(line: string) => void>();
    expect(cmdMigrationPlan(home, ['--apply'], { out, err, checkoutRoot: null, sourceRoot })).toBe(
      1,
    );
    expect(out.mock.calls.flat().join('\n')).toContain('Budget: migrazione non completata');
    expect(readFileSync(budgets, 'utf8')).toBe(edited);
    expect(resolveIdentityLayers(home).user?.text).toBe('- Preference fixture.');
    const userBefore = readFileSync(paths(home).user);

    const retry = vi.fn<(line: string) => void>();
    expect(
      cmdMigrationPlan(home, ['--apply'], { out: retry, err, checkoutRoot: null, sourceRoot }),
    ).toBe(0);
    expect(retry.mock.calls.flat().join('\n')).toContain('Budget: aggiornato rot/budgets.json');
    expect(JSON.parse(readFileSync(budgets, 'utf8')).monthlyUsd).toBe(37);
    expect(readFileSync(paths(home).user)).toEqual(userBefore);
  });

  it('does not offer an identity migration for a fully rewritten pact', () => {
    const home = freshHome();
    const rewritten = '# A fully rewritten fixture pact\n\n- Personal note.\n';
    writeFileSync(homeCopy(home), rewritten);
    const out = vi.fn<(line: string) => void>();
    const err = vi.fn<(line: string) => void>();
    expect(cmdMigrationPlan(home, [], { out, err, checkoutRoot: null, sourceRoot })).toBe(0);
    const text = out.mock.calls.flat().join('\n');
    expect(text).toContain('il patto personalizzato resta attivo');
    expect(text).not.toContain('`muffin rot migrate`');
    expect(cmdMigrationPlan(home, ['--apply'], { out, err, checkoutRoot: null, sourceRoot })).toBe(
      1,
    );
    expect(readFileSync(homeCopy(home), 'utf8')).toBe(rewritten);
    expect(existsSync(paths(home).user)).toBe(false);
  });

  it('discloses missing shipped defaults without turning the preview into a write', () => {
    const home = freshHome();
    const out = vi.fn<(line: string) => void>();
    const err = vi.fn<(line: string) => void>();
    expect(cmdMigrationPlan(home, [], { out, err, checkoutRoot: null, sourceRoot: null })).toBe(1);
    expect(out.mock.calls.flat().join('\n')).toContain('Default: piano parziale');
    expect(existsSync(paths(home).user)).toBe(false);
  });

  it('holds rot writes for corrupt config while still installing a safe packaged default', () => {
    const home = freshHome();
    const packaged = join(dirname(home), 'package');
    const defaults = join(packaged, 'defaults');
    mkdirSync(defaults, { recursive: true });
    writeFileSync(join(defaults, 'new.md'), 'new default\n');
    writeFileSync(join(home, 'config.json'), '{');
    const budgets = join(paths(home).rot, 'budgets.json');
    const old = '{"schemaVersion":1,"monthlyUsd":81}';
    writeFileSync(budgets, old);
    handEdit(home, '- Preference fixture.\n');
    const out = vi.fn<(line: string) => void>();
    const err = vi.fn<(line: string) => void>();

    expect(
      cmdMigrationPlan(home, ['--apply'], {
        out,
        err,
        checkoutRoot: null,
        sourceRoot: packaged,
      }),
    ).toBe(1);
    const text = out.mock.calls.flat().join('\n');
    expect(text).toContain('correggi config.json prima di migrare budget o identità');
    expect(text).not.toContain('installabili da muffin update');
    expect(text).not.toContain('`muffin rot migrate`');
    expect(readFileSync(join(home, 'new.md'), 'utf8')).toBe('new default\n');
    expect(readFileSync(budgets, 'utf8')).toBe(old);
    expect(existsSync(paths(home).user)).toBe(false);
  });

  it('discloses a damaged identity file and still applies an independent default', () => {
    const home = freshHome();
    const packaged = join(dirname(home), 'package');
    const defaults = join(packaged, 'defaults');
    mkdirSync(defaults, { recursive: true });
    writeFileSync(join(defaults, 'new.md'), 'new default\n');
    rmSync(homeCopy(home));
    mkdirSync(homeCopy(home));
    const out = vi.fn<(line: string) => void>();
    const err = vi.fn<(line: string) => void>();
    const deps = { out, err, checkoutRoot: null, sourceRoot: packaged };

    expect(cmdMigrationPlan(home, ['--force'], deps)).toBe(78);
    expect(err.mock.calls.flat().join('\n')).toContain('uso: muffin migrate');
    expect(cmdMigrationPlan(home, [], deps)).toBe(1);
    expect(out.mock.calls.flat().join('\n')).toContain('Identità: piano non disponibile');
    expect(existsSync(join(home, 'new.md'))).toBe(false);
    expect(cmdMigrationPlan(home, ['--apply'], deps)).toBe(1);
    expect(readFileSync(join(home, 'new.md'), 'utf8')).toBe('new default\n');
    expect(statSync(homeCopy(home)).isDirectory()).toBe(true);
    expect(existsSync(paths(home).user)).toBe(false);
  });
});
