import { resolveAuxiliary, unknownFastModelKeys } from './auxiliary.js';
import { chainConnectionState, connectionRemedy, credentialPresent } from './chain-describe.js';
import { AUXILIARY_TASKS, type Config } from './config.js';
import { linkLabel } from './provider-chain.js';

export interface AuxiliaryCheck {
  name: string;
  level: 'ok' | 'warn' | 'fail';
  detail: string;
  remedy?: string;
}

/**
 * One line per task for `muffin doctor`: what it resolves to, from where, and
 * what is missing. Offline — it reads the config and the secret store, never
 * calls a model — and it only fails for a task the user pinned explicitly and
 * that therefore cannot run at all; an `auto` task with nothing usable is a
 * warning, because the product degrades (recall keeps the full-text order).
 */
export function diagnoseAuxiliary(config: Config, home: string): AuxiliaryCheck[] {
  const out: AuxiliaryCheck[] = [];
  for (const task of AUXILIARY_TASKS) {
    const name = `auxiliary ${task}`;
    const r = resolveAuxiliary(config, task);
    if (r.setting === 'off') {
      out.push({ name, level: 'ok', detail: 'disattivato per scelta (off)' });
      continue;
    }
    const usable = r.candidates.filter((c) => credentialPresent(c.link, home));
    const missing = r.candidates.filter((c) => !credentialPresent(c.link, home));
    const label = (c: (typeof r.candidates)[number]): string =>
      `${c.link.model} (${linkLabel(c.link)}${c.origin === 'fast' ? ', modello veloce del provider' : ''}${c.free ? ', gratuito' : ''})`;
    // Compaction has a resolver but no automatic conversation summary yet.
    const setting = r.setting === 'explicit' ? 'configurato' : r.setting;
    const from = task === 'compaction' ? `riassunto automatico non attivo · ${setting}` : setting;
    if (usable.length === 0) {
      const remedy =
        missing.length > 0
          ? missing
              .map((c) => connectionRemedy(c.link, chainConnectionState(c.link, home)))
              .join(' · ')
          : 'imposta una connessione con `muffin init` o scrivi auxiliary in config.json';
      out.push({
        name,
        level: r.setting === 'explicit' ? 'fail' : 'warn',
        detail: `${from}: nessuna rotta utilizzabile${
          missing.length > 0 ? ` — manca la credenziale di ${missing.map(label).join(', ')}` : ''
        }; il compito viene saltato`,
        remedy,
      });
      continue;
    }
    const chain = usable.map(label).join(' → ');
    const extra = [
      ...r.warnings,
      ...(missing.length > 0
        ? [`senza credenziale, ignorate: ${missing.map(label).join(', ')}`]
        : []),
    ];
    out.push({
      name,
      level: extra.length > 0 ? 'warn' : 'ok',
      detail: `${from}: ${chain}${extra.length > 0 ? ` — ${extra.join(' · ')}` : ''}`,
      ...(extra.length > 0 && missing.length > 0
        ? {
            remedy: missing
              .map((c) => connectionRemedy(c.link, chainConnectionState(c.link, home)))
              .join(' · '),
          }
        : {}),
    });
  }
  const unknown = unknownFastModelKeys(config);
  if (unknown.length > 0) {
    out.push({
      name: 'auxiliary fastModels',
      level: 'warn',
      detail: `${unknown.join(', ')}: non sono provider del catalogo (openrouter, chatgpt, anthropic, xai), ignorati`,
      remedy: 'correggi le chiavi di auxiliary.fastModels in config.json',
    });
  }
  return out;
}
