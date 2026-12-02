import { describe, expect, it } from 'vitest';
import { isSensitiveName, isSensitivePath } from './sensitive.js';

describe('segreti e dati sensibili (D-2)', () => {
  const home = '/Users/utente';
  it('riconosce i nomi di chiavi e .env, non i modelli di esempio', () => {
    for (const n of [
      '.env',
      '.env.local',
      '.env.production',
      'id_rsa',
      'id_ed25519.pub',
      'x.pem',
      'cert.p12',
      'a.KEY',
    ]) {
      expect(isSensitiveName(n), n).toBe(true);
    }
    for (const n of [
      '.env.example',
      '.env.sample',
      'README.md',
      'monkey.ts',
      'envelope.txt',
      'keyboard.md',
    ]) {
      expect(isSensitiveName(n), n).toBe(false);
    }
  });

  it('nega le cartelle sensibili della home e la casa di Muffin', () => {
    const o = { homeDir: home, extraDeny: [`${home}/.muffin`] };
    for (const p of [
      `${home}/.ssh/config`,
      `${home}/.aws/credentials`,
      `${home}/.config/gh/hosts.yml`,
      `${home}/Library/Keychains/login.keychain-db`,
      `${home}/Library/Messages/chat.db`,
      `${home}/Library/Application Support/Google/Chrome/Default/Cookies`,
      `${home}/.muffin/secrets/key`,
      `${home}/.netrc`,
      `${home}/backup/vecchio/.ssh/id_rsa`,
      `${home}/code/foo/.env`,
    ]) {
      expect(isSensitivePath(p, o), p).toBe(true);
    }
    for (const p of [
      `${home}/code/foo/src/index.ts`,
      `${home}/Documents/nota.md`,
      `${home}/code/foo/.env.example`,
    ]) {
      expect(isSensitivePath(p, o), p).toBe(false);
    }
  });
});
