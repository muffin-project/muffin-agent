import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { serveControlSocket, socketPathFor } from './control-socket.js';

it.skipIf(process.getuid === undefined)(
  'rejects a private socket temp root under a shared ancestor without sticky bit',
  async () => {
    // Keep the fallback path short even when /tmp resolves to /private/tmp.
    const base = mkdtempSync(join('/tmp', 'm-'));
    const shared = join(base, 'shared');
    const privateTemp = join(shared, 'private');
    const longHome = join(base, 'h'.repeat(60), 'x'.repeat(60));

    try {
      mkdirSync(privateTemp, { recursive: true, mode: 0o700 });
      mkdirSync(longHome, { recursive: true });
      chmodSync(shared, 0o777);
      vi.stubEnv('TMPDIR', privateTemp);

      const { path, pointer } = socketPathFor(longHome);
      await expect(serveControlSocket(longHome, () => ({ alive: true }))).rejects.toThrow(
        /directory temporanea/,
      );
      expect(existsSync(dirname(path))).toBe(false);
      expect(pointer).toBe(join(longHome, 'gateway.sock.path'));
      expect(existsSync(join(longHome, 'gateway.sock.path'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(base, { recursive: true, force: true });
    }
  },
);
