import { ProjectError } from './registry.js';

/**
 * I domini che un grant può concedere alla rete di un progetto (ADR-0117 D-5).
 *
 * Una voce è un **nome di host** (`registry.npmjs.org`) o un suo carattere jolly
 * di sottodomini (`*.githubusercontent.com`). Non sono ammessi: il jolly nudo,
 * un nome a una sola etichetta (`com`, `localhost`), un indirizzo IP, un suffisso
 * interno (`.local`, `.internal`, `.localhost`) e una porta: la rete di un
 * progetto è per **nomi pubblici**, e raggiungere la macchina o la LAN dell'owner
 * non è una cosa che un grant possa dare (il proxy di srt risolve i nomi lui,
 * quindi un nome che punta a `127.0.0.1` non è una porta aperta da qui).
 *
 * Il jolly concede **tutti** i sottodomini, compresi quelli che altri possono
 * registrare (`*.github.io`): `muffin progetto` lo dice quando lo vede.
 */

const INTERNAL_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home', '.corp', '.test'];

export function normalizzaDominio(raw: string): string {
  const d = raw.trim().toLowerCase();
  const ko = (perche: string) =>
    new ProjectError(
      `dominio non valido: ${raw.trim() || '(vuoto)'} — ${perche}`,
      'un nome di host pubblico, per esempio registry.npmjs.org, oppure *.dominio.tld per i sottodomini',
    );
  if (d === '') throw ko('vuoto');
  if (d === '*') throw ko('il jolly nudo aprirebbe tutta la rete');
  if (d.includes(':')) throw ko('niente porte: il dominio vale per le porte web');
  const nome = d.startsWith('*.') ? d.slice(2) : d;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(nome)) {
    throw ko('serve un nome con almeno due etichette (a.b), senza simboli');
  }
  const etichette = nome.split('.');
  if (etichette.every((e) => /^\d+$/.test(e))) throw ko('un indirizzo IP non è un dominio');
  if (/^\d+$/.test(etichette[etichette.length - 1] ?? ''))
    throw ko('un indirizzo IP non è un dominio');
  if (INTERNAL_SUFFIXES.some((s) => `.${nome}`.endsWith(s))) {
    throw ko('i nomi interni non si concedono: la rete di un progetto è per host pubblici');
  }
  if (nome === 'metadata.google.internal') throw ko('endpoint dei metadati cloud');
  return d;
}

/** I domini già normalizzati, senza doppioni, nell'ordine dato. */
export function normalizzaDomini(raw: readonly string[]): string[] {
  return [...new Set(raw.filter((d) => d.trim() !== '').map(normalizzaDominio))];
}

/** Vero se qualche voce è un jolly di sottodomini (da segnalare all'owner). */
export const haJolly = (domini: readonly string[]): boolean =>
  domini.some((d) => d.startsWith('*.'));
