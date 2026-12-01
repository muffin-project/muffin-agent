import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { capability, withReason } from '../../test-support/requires.js';
import { type ReadOnlyExecRequest, SandboxExecutor } from './executor.js';

/**
 * F4 (ADR-0117 D-5): la rete per comando.
 *
 * Due cose si provano senza sandbox, perché sono proprietà del **codice**:
 * (1) nessuno registra un `SandboxAskCallback` — `deniedDomains: ['*']` non c'è più
 * come secondo lucchetto, e quello che lo sostituisce è che il proxy nega ogni
 * host che nessuna lista nomina *finché nessuno gli dà un callback*; (2) la
 * corsia di sola lettura non ha il campo `allowedDomains`, per tipo.
 * Il resto gira sul sandbox vero, dove c'è (CI Linux, Mac di prova).
 */
process.env.SRT_DEBUG = '1';
const sorgente = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'executor.ts'), 'utf8');

describe('F4: i vincoli che reggono al posto di deniedDomains:["*"]', () => {
  it('SandboxManager.initialize si chiama sempre con un solo argomento (nessun ask callback)', () => {
    const chiamate = [...sorgente.matchAll(/SandboxManager\.initialize\(([^)]*)\)/g)];
    expect(chiamate.length).toBeGreaterThan(0);
    for (const [, args] of chiamate) expect(args?.includes(','), String(args)).toBe(false);
    expect(sorgente).not.toMatch(/sandboxAskCallback|SandboxAskCallback\s*=/);
  });

  it('la rete globale resta spenta: allowedDomains definito e vuoto, host sensibili negati', () => {
    const blocco = sorgente.slice(sorgente.indexOf('function networkOff()'));
    expect(blocco.slice(0, 400)).toContain('allowedDomains: []');
    expect(blocco.slice(0, 400)).toContain('ALWAYS_DENIED_HOSTS');
    for (const h of ['169.254.169.254', 'metadata.google.internal', 'localhost']) {
      expect(sorgente).toContain(`'${h}'`);
    }
  });

  it('la corsia di sola lettura non può ricevere domini (per tipo)', () => {
    const req: ReadOnlyExecRequest = {
      command: 'true',
      cwd: '/',
      // @ts-expect-error — `allowedDomains` non esiste sul tipo della sola lettura
      allowedDomains: ['example.com'],
    };
    expect(req.command).toBe('true');
  });

  it('la lista per-comando si toglie sempre, anche se il wrap lancia', () => {
    const i = sorgente.indexOf('registerCommandNetworkLists(commandId');
    const fin = sorgente.indexOf('unregisterCommandNetworkLists(commandId)', i);
    expect(i).toBeGreaterThan(0);
    expect(fin).toBeGreaterThan(i);
    // il `finally` che toglie la lista è lo stesso blocco `try` che la registra
    expect(sorgente.slice(i, fin)).toContain('} finally {');
  });
});

const sandboxCap = capability('sandbox');

async function ilControlloRaggiungeLaRete(): Promise<boolean> {
  try {
    const r = await fetch('https://example.com/', { signal: AbortSignal.timeout(6000) });
    return r.ok;
  } catch {
    return false;
  }
}

describe.runIf(sandboxCap.ok)(
  withReason('F4: rete per comando nel sandbox vero', sandboxCap),
  () => {
    const executor = new SandboxExecutor({ denyWrite: [], denyRead: [] });
    afterAll(async () => {
      await executor.close();
    });
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-rete-')));
    const curl = (host: string) =>
      `curl -sS --max-time 8 -o /dev/null -w "%{http_code}" https://${host}/ || echo NORETE`;

    it('senza lista: nessuna rete. Con la lista: solo i suoi host, e solo quel comando', async () => {
      if (!(await ilControlloRaggiungeLaRete())) return; // senza rete di controllo non si certifica niente
      const logs: string[] = [];
      for (const k of ['error', 'warn', 'log', 'debug', 'info'] as const) {
        (console as unknown as Record<string, unknown>)[k] = (...a: unknown[]) => {
          logs.push(a.map(String).join(' '));
        };
      }
      const senza = await executor.run({ command: curl('example.com'), cwd, writeScope: [cwd] });
      expect(senza.stdout).toContain('NORETE');

      const con = await executor.run({
        command: curl('example.com'),
        cwd,
        writeScope: [cwd],
        allowedDomains: ['example.com'],
      });
      const dbg = await executor.run({
        command:
          'env | grep -i "proxy" | sed "s/srt\\.[A-Za-z0-9+=%\\/]*:[0-9a-f]*/srt.X:T/g" | grep -v -i -e GIT_ -e CLOUDSDK -e RSYNC -e ftp -e JAVA -e DOCKER | cut -c1-120; curl -vsS -m 8 -o /dev/null https://example.com/ 2>&1 | head -40; (command -v socat; ss -ltnp 2>&1 | head; ps aux 2>&1 | head -20) 2>&1',
        cwd,
        writeScope: [cwd],
        allowedDomains: ['example.com'],
      });
      if (!con.stdout.includes('200'))
        throw new Error(
          `DBGOUT ${JSON.stringify(`${con.stdout}\n--DBG--\n${dbg.stdout}\n${dbg.stderr}`)} LOGS=${JSON.stringify(logs.filter((l) => !l.includes('Sandbox Linux')).slice(-40))}`,
        );

      const altroHost = await executor.run({
        command: curl('www.iana.org'),
        cwd,
        writeScope: [cwd],
        allowedDomains: ['example.com'],
      });
      expect(altroHost.stdout).toContain('NORETE');

      // la lista è stata tolta: il comando dopo, senza lista, è di nuovo senza rete
      const dopo = await executor.run({ command: curl('example.com'), cwd, writeScope: [cwd] });
      expect(dopo.stdout).toContain('NORETE');
    }, 90_000);

    it('un host sempre negato resta negato anche se la lista lo nomina', async () => {
      const r = await executor.run({
        command: 'curl -sS --max-time 5 http://169.254.169.254/ || echo NORETE',
        cwd,
        writeScope: [cwd],
        allowedDomains: ['169.254.169.254'],
      });
      expect(r.stdout).toContain('NORETE');
    }, 60_000);
  },
);
