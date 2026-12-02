import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const installer = readFileSync('install.sh', 'utf8');
const helper = installer.match(/# BEGIN fetch_retry\n([\s\S]*?)# END fetch_retry/)?.[1] ?? '';

describe('install.sh Node download retries', () => {
  it('routes every Node fetch through the retrying helper', () => {
    const start = installer.indexOf('install_node() {');
    const body = installer.slice(start, installer.indexOf('\n}\n', start));
    expect(helper).toContain('--retry 5');
    expect(body).not.toMatch(/\bcurl\b/);
    expect(body.match(/fetch_retry /g)?.length).toBe(3);
  });

  it('survives two HTTP 500s and still fails fast on a 404', async () => {
    let hits = 0;
    let missingHits = 0;
    const server = createServer((req, res) => {
      if (req.url === '/flaky') {
        hits += 1;
        res.statusCode = hits <= 2 ? 500 : 200;
        res.end(hits <= 2 ? 'boom' : 'payload');
        return;
      }
      missingHits += 1;
      res.statusCode = 404;
      res.end('nope');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      // Async on purpose: the server lives in this process, so a blocking
      // spawnSync would starve it and deadlock.
      const run = async (path: string) => {
        try {
          const { stdout } = await exec('sh', [
            '-c',
            `${helper}\nfetch_retry "http://127.0.0.1:${port}${path}"`,
          ]);
          return { code: 0, stdout };
        } catch (error) {
          return { code: (error as { code?: number }).code ?? 1, stdout: '' };
        }
      };
      const ok = await run('/flaky');
      expect(ok.code).toBe(0);
      expect(ok.stdout).toBe('payload');
      expect(hits).toBe(3);
      const missing = await run('/absent');
      expect(missing.code).not.toBe(0);
      expect(missingHits).toBe(1);
    } finally {
      server.close();
    }
  }, 30_000);
});
