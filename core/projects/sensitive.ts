import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';

/**
 * Ciò che nessun grant può rendere leggibile (ADR-0117, D-2).
 *
 * L'owner ha deciso che Muffin **legge la home** «esclusi segreti e dati
 * sensibili». Una lista di esclusioni che un grant potesse accorciare sarebbe
 * una manopola, non un confine: vive qui, in codice sotto revisione, e si applica
 * a **ogni** percorso raggiunto attraverso un progetto concesso (non cambia
 * niente per il workspace di sempre, che ha il suo `denyRead`).
 *
 * Due forme, perché i segreti hanno due forme: **cartelle** note (`~/.ssh`,
 * Keychains, profili dei browser) e **nomi** che compaiono ovunque (`.env`,
 * `id_rsa`, `*.pem`). La lista è volutamente larga: un falso positivo costa una
 * card «consenti questo file», un falso negativo costa una chiave.
 */

/** Cartelle sotto la home dell'utente, relative alla home. Mai leggibili. */
const SENSITIVE_HOME_DIRS: readonly string[] = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.password-store',
  '.config/gh',
  '.config/gcloud',
  '.config/op',
  '.config/rclone',
  '.config/google-chrome',
  '.config/chromium',
  '.config/BraveSoftware',
  '.config/Code/User/globalStorage',
  '.mozilla',
  '.local/share/keyrings',
  '.local/share/Trash',
  'Library/Keychains',
  'Library/Messages',
  'Library/Mail',
  'Library/Cookies',
  'Library/Safari',
  'Library/Containers/com.apple.mail',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Firefox',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/AddressBook',
  'Library/Application Support/com.apple.TCC',
  'Library/Group Containers/group.com.apple.notes',
];

/** File singoli sotto la home. */
const SENSITIVE_HOME_FILES: readonly string[] = [
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.pgpass',
  '.my.cnf',
  '.boto',
  '.s3cfg',
  '.zsh_history',
  '.bash_history',
];

/** Estensioni e prefissi di file che sono chiavi, ovunque stiano. */
const SENSITIVE_EXT = /\.(pem|p12|pfx|key|keystore|jks|kdbx|ppk|asc|gpg)$/i;
const SENSITIVE_PREFIX = /^(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.|$|-)/;
/** `.env`, `.env.local`, `.env.production`… ma non i modelli di esempio. */
const ENV_FILE = /^\.env(\..+)?$/i;
const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist|defaults)$/i;

/** Il nome (ultima componente) è quello di un segreto? */
export function isSensitiveName(name: string): boolean {
  if (ENV_TEMPLATE.test(name)) return false;
  return ENV_FILE.test(name) || SENSITIVE_EXT.test(name) || SENSITIVE_PREFIX.test(name);
}

/** Le cartelle e i file sensibili sotto `homeDir`, assoluti. */
export function sensitiveHomePaths(homeDir: string = homedir()): string[] {
  return [...SENSITIVE_HOME_DIRS, ...SENSITIVE_HOME_FILES].map((rel) => join(homeDir, rel));
}

const CASE_BLIND = process.platform === 'darwin' || process.platform === 'win32';
const fold = (p: string): string => (CASE_BLIND ? p.toLowerCase() : p);

/**
 * `target` (già `realpath`) è un segreto? Vale per percorsi raggiunti da un
 * progetto concesso: confronta con le cartelle sensibili della home, con
 * `extraDeny` (la casa di Muffin, che non è mai leggibile da un turno) e con i
 * nomi.
 */
export function isSensitivePath(
  target: string,
  opts: { homeDir?: string; extraDeny?: readonly string[] } = {},
): boolean {
  const t = fold(target);
  const denied = [...sensitiveHomePaths(opts.homeDir), ...(opts.extraDeny ?? [])];
  for (const d of denied) {
    const dd = fold(d);
    if (t === dd || t.startsWith(dd + sep)) return true;
  }
  // Ogni componente del percorso: `…/.ssh/…` fuori dalla home (un backup) conta.
  for (const part of target.split(sep)) {
    if (part === '.ssh' || part === '.gnupg') return true;
  }
  return isSensitiveName(basename(target));
}
