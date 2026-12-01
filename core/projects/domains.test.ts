import { describe, expect, it } from 'vitest';
import { haJolly, normalizzaDomini, normalizzaDominio } from './domains.js';

describe('domini concedibili a un progetto (ADR-0117 D-5)', () => {
  it('accetta nomi pubblici e jolly di sottodomini, normalizzati', () => {
    expect(normalizzaDominio(' Registry.NPMJS.org ')).toBe('registry.npmjs.org');
    expect(normalizzaDominio('*.githubusercontent.com')).toBe('*.githubusercontent.com');
    expect(normalizzaDomini(['github.com', 'GitHub.com', '', 'pypi.org'])).toEqual([
      'github.com',
      'pypi.org',
    ]);
  });

  it.each([
    ['*', 'jolly nudo'],
    ['', 'vuoto'],
    ['com', 'una sola etichetta'],
    ['*.com', 'jolly su una sola etichetta'],
    ['localhost', 'una sola etichetta'],
    ['127.0.0.1', 'IP'],
    ['10.0.0.5', 'IP'],
    ['169.254.169.254', 'IP dei metadati'],
    ['host:8080', 'porta'],
    ['nas.local', 'suffisso interno'],
    ['db.internal', 'suffisso interno'],
    ['metadata.google.internal', 'metadati cloud'],
    ['a b.com', 'spazio'],
    ['-x.com', 'etichetta che inizia con trattino'],
    ['a..com', 'etichetta vuota'],
  ])('rifiuta %j (%s)', (d) => {
    expect(() => normalizzaDominio(d)).toThrow();
  });

  it('segnala il jolly', () => {
    expect(haJolly(['a.com', '*.b.com'])).toBe(true);
    expect(haJolly(['a.com'])).toBe(false);
  });
});
