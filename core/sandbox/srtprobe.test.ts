import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { expect, it } from 'vitest';
import { capability } from '../../test-support/requires.js';

const cap = capability('sandbox');
it.runIf(cap.ok)(
  'srt probe',
  async () => {
    const out: string[] = [];
    const go = async (label: string, globalAllow: string[], perCmd: string[] | null) => {
      await SandboxManager.initialize({
        network: { allowedDomains: globalAllow, deniedDomains: [] },
        filesystem: { denyRead: [], allowWrite: ['/tmp'], denyWrite: [] },
      });
      await SandboxManager.waitForNetworkInitialization();
      const id = randomBytes(16).toString('base64url');
      if (perCmd) SandboxManager.registerCommandNetworkLists(id, { allowedDomains: perCmd });
      const port = SandboxManager.getProxyPort();
      const token = SandboxManager.getProxyAuthToken();
      const user = perCmd ? `srt.${Buffer.from(id).toString('base64')}` : 'srt.x';
      const h = spawnSync(
        'curl',
        [
          '-sS',
          '-m',
          '8',
          '-o',
          '/dev/null',
          '-w',
          '%{http_code}',
          '-x',
          `http://localhost:${port}`,
          '--proxy-user',
          `${user}:${token}`,
          'https://example.com/',
        ],
        { encoding: 'utf8' },
      );
      out.push(
        `${label} HOST-SIDE: ${JSON.stringify(h.stdout)} ${JSON.stringify((h.stderr || '').slice(0, 160))}`,
      );
      const w = await SandboxManager.wrapWithSandboxArgv(
        'curl -sS -m 8 -o /dev/null -w "%{http_code}" https://example.com/ 2>&1; echo " rc=$?"',
        undefined,
        undefined,
        undefined,
        '/tmp',
        perCmd ? { commandId: id } : undefined,
      );
      const r = spawnSync(w.argv[0] as string, w.argv.slice(1), {
        env: { ...process.env, ...w.env },
        encoding: 'utf8',
        timeout: 20000,
      });
      let viol = '';
      try {
        viol = JSON.stringify(
          SandboxManager.getSandboxViolationStore().getViolations?.().slice(-3),
        );
      } catch (e) {
        viol = String(e);
      }
      out.push(
        `${label}: ${JSON.stringify(r.stdout.trim())} err=${JSON.stringify((r.stderr || '').slice(0, 200))} viol=${viol.slice(0, 400)}`,
      );
      if (perCmd) SandboxManager.unregisterCommandNetworkLists(id);
      await SandboxManager.reset();
    };
    await go('global-allow', ['example.com'], null);
    await go('per-command', [], ['example.com']);
    await go('per-command+global-other', ['github.com'], ['example.com']);
    throw new Error(`SRTPROBE ${JSON.stringify(out)}`);
  },
  120_000,
);
expect(true).toBe(true);
