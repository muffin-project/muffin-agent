import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runInit } from '../cli/init.js';
import { loadConfig, saveConfig } from '../core/config/config.js';
import { aiuto, COMANDI, type ContestoComandi, type Controlli, eseguiComando } from './comandi.js';

/**
 * Le quattro leve di ADR-0054, con controlli finti: cosa risponde ogni
 * comando, e che dica il vero — «fermato» solo se c'era qualcosa da fermare.
 */

function contesto(controlli?: Controlli): ContestoComandi {
  return {
    home: '/nessuno',
    config: {} as ContestoComandi['config'],
    profilo: { name: 'test', thinking: 'unset' },
    budget: {
      status: () => ({ monthUsd: 0, monthlyCapUsd: 1, exhausted: false }),
      tenantTodayUsd: () => 0,
    },
    sessionId: 's',
    verbosity: 'normale',
    puoiUscire: false,
    model: async () => undefined,
    ...(controlli === undefined ? {} : { controlli }),
  };
}

function leve(over: { vivo?: boolean; pausa?: boolean } = {}) {
  const chiamate: string[] = [];
  let pausa = over.pausa ?? false;
  const controlli: Controlli = {
    vivo: () => over.vivo ?? false,
    stop: () => {
      chiamate.push('stop');
      return over.vivo ?? false;
    },
    steer: (t) => {
      chiamate.push(`steer:${t}`);
      return over.vivo ?? false;
    },
    pausa: {
      attiva: () => pausa,
      metti: () => {
        pausa = true;
        chiamate.push('pausa');
      },
      togli: () => {
        pausa = false;
        chiamate.push('riprendi');
      },
    },
  };
  return { controlli, chiamate, inPausa: () => pausa };
}

describe('i comandi esistono e l aiuto li elenca', () => {
  it('stop, steer, pause, resume sono nell elenco condiviso — una volta, per tutte le superfici', () => {
    const nomi = COMANDI.map((c) => c.nome);
    for (const n of ['stop', 'steer', 'pause', 'resume']) expect(nomi).toContain(n);
    expect(aiuto(false)).toContain('/steer');
  });
});

describe('/stop', () => {
  it('ferma il turno vivo e lo dice', async () => {
    const l = leve({ vivo: true });
    const e = await eseguiComando('/stop', contesto(l.controlli));
    expect(e.testo).toContain('fermato');
    expect(l.chiamate).toEqual(['stop']);
  });
  it('senza turno vivo dice che non c e niente', async () => {
    const l = leve();
    const e = await eseguiComando('/stop', contesto(l.controlli));
    expect(e.testo).toContain('nessun turno');
  });
  it('senza leve — muffin run, un test — dice che qui non puo', async () => {
    const e = await eseguiComando('/stop', contesto());
    expect(e.sconosciuto).toBeUndefined();
    expect(e.testo).toContain("non c'è");
  });
});

describe('/steer', () => {
  it('consegna il testo al turno vivo', async () => {
    const l = leve({ vivo: true });
    const e = await eseguiComando('/steer cerca in italiano', contesto(l.controlli));
    expect(e.testo).toContain('ricevuto');
    expect(l.chiamate).toEqual(['steer:cerca in italiano']);
  });
  it('senza testo chiede cosa correggere', async () => {
    const l = leve({ vivo: true });
    const e = await eseguiComando('/steer', contesto(l.controlli));
    expect(e.testo).toContain('senza testo');
    expect(l.chiamate).toEqual([]);
  });
  it('senza turno vivo rimanda a un messaggio normale', async () => {
    const l = leve();
    const e = await eseguiComando('/steer x', contesto(l.controlli));
    expect(e.testo).toContain('messaggio normale');
  });
});

describe('ordinary Work policy', () => {
  it('retains session and interruption controls without exposing approval modes', async () => {
    const names = COMANDI.map((c) => c.nome);
    for (const name of ['new', 'stop', 'pause', 'resume', 'steer']) expect(names).toContain(name);
    expect((await eseguiComando('/new', contesto())).nuovaSessione).toBe(true);
    for (const name of ['manual', 'auto', 'yolo']) {
      expect(names).not.toContain(name);
      expect(aiuto(false)).not.toContain(`/${name}`);
      expect(aiuto(true)).not.toContain(`/${name}`);
      expect((await eseguiComando(`/${name}`, contesto(leve().controlli))).sconosciuto).toBe(true);
    }
  });
});

describe('/pause e /resume', () => {
  it('mette in pausa, e la seconda volta lo sa gia', async () => {
    const l = leve();
    const prima = await eseguiComando('/pause', contesto(l.controlli));
    expect(prima.testo).toContain('in pausa');
    expect(l.inPausa()).toBe(true);
    const seconda = await eseguiComando('/pause', contesto(l.controlli));
    expect(seconda.testo).toContain('già in pausa');
  });
  it('con un turno vivo dice che quello finisce, e come fermarlo', async () => {
    const l = leve({ vivo: true });
    const e = await eseguiComando('/pause', contesto(l.controlli));
    expect(e.testo).toContain('/stop');
  });
  it('riprende, e se non era in pausa lo dice', async () => {
    const l = leve({ pausa: true });
    expect((await eseguiComando('/resume', contesto(l.controlli))).testo).toContain('ripreso');
    expect(l.inPausa()).toBe(false);
    expect((await eseguiComando('/resume', contesto(l.controlli))).testo).toContain(
      'non ero in pausa',
    );
  });
});

/**
 * `/config` (ADR-0070) — la porta REPL/Telegram sulla stessa funzione di
 * `muffin config set` (`core/config/settings.ts::setConfigKnob`). A
 * differenza delle leve di ADR-0054 questo comando tocca davvero il
 * filesystem, quindi serve una home reale — non `/nessuno`.
 */
function contestoConHome(home: string): ContestoComandi {
  let config = loadConfig(home);
  return {
    home,
    config,
    profilo: { name: 'test', thinking: 'unset' },
    budget: {
      status: () => ({ monthUsd: 0, monthlyCapUsd: 1, exhausted: false }),
      tenantTodayUsd: () => 0,
    },
    sessionId: 's',
    verbosity: 'normale',
    puoiUscire: false,
    model: async () => undefined,
    onConfig: (next) => {
      config = next;
    },
  };
}

describe('/model', () => {
  it('dice che la scelta si applica al turno successivo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-comandi-model-'));
    runInit({ home: dir, apiKey: 'sk-fixture' });
    const ctx = contestoConHome(dir);
    // The command really writes the new model, as cmdModel does: the
    // suffix is measured on the config before/after, not guessed from argv.
    ctx.model = async () => {
      const config = loadConfig(dir);
      saveConfig({ ...config, models: { ...config.models, main: 'example/model' } }, dir);
      return 0;
    };

    const result = await eseguiComando('/model main example/model', ctx);

    expect(result.testo).toContain('dal prossimo turno');
    rmSync(dir, { recursive: true, force: true });
  });

  it('ri-scegliere lo stesso modello, o toccare solo embed, non è un cambio (#1342)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-comandi-model-same-'));
    runInit({ home: dir, apiKey: 'sk-fixture' });
    const ctx = contestoConHome(dir);
    const current = loadConfig(dir).models.main;
    ctx.model = async (argv, out) => {
      const config = loadConfig(dir);
      if (argv[0] === 'embed')
        saveConfig({ ...config, embedder: { kind: 'ollama', enabled: false } }, dir);
      else saveConfig({ ...config, models: { ...config.models, main: current } }, dir);
      out('ok');
      return 0;
    };

    for (const riga of [`/model main ${current}`, '/model embed off']) {
      const result = await eseguiComando(riga, ctx);
      expect(result.testo).not.toContain('dal prossimo turno');
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('non dichiara applicata una scelta che la CLI ha rifiutato', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-comandi-model-failed-'));
    runInit({ home: dir, apiKey: 'sk-fixture' });
    const ctx = contestoConHome(dir);
    ctx.model = async (_argv, out) => {
      out('Model verification failed. Configuration preserved.');
      return 1;
    };

    const result = await eseguiComando('/model light --provider chatgpt gpt-test', ctx);

    expect(result.testo).toContain('Configuration preserved');
    expect(result.testo).not.toContain('dal prossimo turno');
    rmSync(dir, { recursive: true, force: true });
  });

  it('una lettura non dichiara un cambio che non c è stato (#1342)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-comandi-model-read-'));
    runInit({ home: dir, apiKey: 'sk-fixture' });
    const ctx = contestoConHome(dir);
    ctx.model = async (_argv, out) => {
      out('main       example/model · OpenRouter');
      return 0;
    };

    for (const riga of ['/model', '/model --list', '/model main --list free', '/model embed off']) {
      const result = await eseguiComando(riga, ctx);
      expect(result.testo).toContain('example/model');
      expect(result.testo).not.toContain('dal prossimo turno');
    }
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('/config', () => {
  it('è nell elenco condiviso — una volta, per tutte le superfici', () => {
    expect(COMANDI.map((c) => c.nome)).toContain('config');
  });

  it('senza "set" o senza argomenti elenca le chiavi scrivibili, e non tocca il file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-comandi-config-'));
    runInit({ home: dir, apiKey: 'sk-ant-fixture' });
    const before = loadConfig(dir);
    for (const riga of ['/config', '/config set', '/config set traces.retentionDays']) {
      const e = await eseguiComando(riga, contestoConHome(dir));
      expect(e.testo).toContain('traces.retentionDays');
    }
    expect(loadConfig(dir)).toEqual(before);
    rmSync(dir, { recursive: true, force: true });
  });

  it('/config set traces.retentionDays 20 scrive davvero e lo dice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-comandi-config-'));
    runInit({ home: dir, apiKey: 'sk-ant-fixture' });
    const e = await eseguiComando('/config set traces.retentionDays 20', contestoConHome(dir));
    expect(e.testo).toContain('traces.retentionDays');
    expect(e.testo).toContain('20');
    expect(loadConfig(dir).traces.retentionDays).toBe(20);
    rmSync(dir, { recursive: true, force: true });
  });

  it('/config set rot.mode hardened è rifiutato, come da CLI — stessa funzione, stessa risposta', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-comandi-config-'));
    runInit({ home: dir, apiKey: 'sk-ant-fixture' });
    const before = loadConfig(dir);
    const e = await eseguiComando('/config set rot.mode hardened', contestoConHome(dir));
    expect(e.testo).toContain("non è un'impostazione modificabile");
    expect(loadConfig(dir)).toEqual(before);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('/stato (ADR-0118)', () => {
  it('è elencato e risponde con il testo che chi ha il database gli dà', async () => {
    expect(COMANDI.map((c) => c.nome)).toContain('stato');
    expect(aiuto(false)).toContain('/stato');
    const esito = await eseguiComando('/stato', {
      ...contesto(),
      attivita: () => 'niente in corso.',
    });
    expect(esito.testo).toBe('niente in corso.');
    expect(esito.sconosciuto).toBeUndefined();
  });

  it('dove nessuno lo cabla lo dice, non finge un «niente in corso»', async () => {
    const esito = await eseguiComando('/stato', contesto());
    expect(esito.testo).toContain('non so leggere');
  });
});

describe('/riavvia e /aggiorna (commodity C2)', () => {
  function sistemaFinto() {
    const chiamate: string[] = [];
    let now = 1_000_000;
    const sistema: NonNullable<ContestoComandi['sistema']> = {
      anteprimaAggiornamento: async () => ({
        ok: true as const,
        canale: 'dev',
        sha: 'a'.repeat(40),
        dettaglio: 'dietro di 3 commit',
      }),
      riavvia: async (chatId) => {
        chiamate.push(`riavvia:${chatId}`);
        return '';
      },
      aggiorna: async (sha, chatId) => {
        chiamate.push(`aggiorna:${sha}:${chatId}`);
        return '';
      },
      now: () => now,
    };
    return { sistema, chiamate, avanza: (ms: number) => (now += ms) };
  }
  const ctx = (sistema: NonNullable<ContestoComandi['sistema']>) => ({
    ...contesto(),
    sistema,
  });

  it('riavvia chiede conferma e solo conferma esegue', async () => {
    const f = sistemaFinto();
    expect((await eseguiComando('/riavvia', ctx(f.sistema))).testo).toContain('conferma');
    expect(f.chiamate).toEqual([]);
    await eseguiComando('/riavvia conferma', ctx(f.sistema));
    expect(f.chiamate).toEqual(['riavvia:undefined']);
    // consumo: seconda conferma senza richiesta rifiutata, scadenza rifiuta
    expect((await eseguiComando('/riavvia conferma', ctx(f.sistema))).testo).toContain('nessuna');
    await eseguiComando('/riavvia', ctx(f.sistema));
    f.avanza(6 * 60_000);
    expect((await eseguiComando('/riavvia conferma', ctx(f.sistema))).testo).toContain('nessuna');
    expect(f.chiamate).toEqual(['riavvia:undefined']);
  });

  it('aggiorna: anteprima lega la conferma allo SHA, scadenza rifiuta', async () => {
    const f = sistemaFinto();
    const anteprima = await eseguiComando('/aggiorna', ctx(f.sistema));
    expect(anteprima.testo).toContain('dev aaaaaaaaaaaa');
    const sbagliata = await eseguiComando('/aggiorna conferma bbbbbbbbbbbb', ctx(f.sistema));
    expect(sbagliata.testo).toContain('non legata');
    expect(f.chiamate).toEqual([]);
    await eseguiComando('/aggiorna conferma aaaaaaaaaaaa', ctx(f.sistema));
    expect(f.chiamate).toEqual([`aggiorna:${'a'.repeat(40)}:undefined`]);
    // seconda conferma senza anteprima: rifiutata
    expect(
      (await eseguiComando('/aggiorna conferma aaaaaaaaaaaa', ctx(f.sistema))).testo,
    ).toContain('nessuna anteprima');
    await eseguiComando('/aggiorna', ctx(f.sistema));
    f.avanza(6 * 60_000);
    expect(
      (await eseguiComando('/aggiorna conferma aaaaaaaaaaaa', ctx(f.sistema))).testo,
    ).toContain('nessuna anteprima');
    expect(f.chiamate).toHaveLength(1);
  });

  it('la chat di origine arriva al sistema e la risposta vuota non duplica il messaggio di stato', async () => {
    const f = sistemaFinto();
    await eseguiComando('/riavvia', ctx(f.sistema));
    const esito = await eseguiComando('/riavvia conferma', { ...ctx(f.sistema), chatId: 555001 });
    expect(esito.testo).toBe('');
    expect(f.chiamate).toEqual(['riavvia:555001']);
  });

  it('aiuto non elenca i comandi solo DM owner', () => {
    expect(aiuto(false)).not.toContain('/riavvia');
    expect(aiuto(true)).not.toContain('/aggiorna');
  });

  it('senza sistema iniettato rispondono che qui non possono', async () => {
    expect((await eseguiComando('/riavvia conferma', contesto())).testo).toContain('non posso');
    expect((await eseguiComando('/aggiorna', contesto())).testo).toContain('non posso');
  });
});

describe('/debug (#1325)', () => {
  it('con report cablato: semplice default, dettaglio a richiesta, on/off restano toggle', async () => {
    const ctx = {
      ...contesto(),
      debug: async (dettaglio: boolean) => (dettaglio ? 'dettaglio tecnico' : 'parole semplici'),
    };
    expect((await eseguiComando('/debug', ctx)).testo).toBe('parole semplici');
    expect((await eseguiComando('/debug dettaglio', ctx)).testo).toBe('dettaglio tecnico');
    expect((await eseguiComando('/debug on', ctx)).verbosity).toBe('debug');
    expect((await eseguiComando('/debug off', ctx)).verbosity).toBe('normale');
  });

  it('senza report (REPL): /debug resta il toggle verbosity', async () => {
    expect((await eseguiComando('/debug', contesto())).verbosity).toBe('debug');
  });
});
