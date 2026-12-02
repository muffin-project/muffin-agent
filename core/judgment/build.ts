import { type Config, readSecret } from '../config/config.js';
import { LocalJudgePort } from './local.js';
import type { SystemOnePort } from './port.js';
import { TypeSafePort } from './typesafe.js';

/**
 * The one place that turns `config.judgment` into a port, so the runtime and
 * the eval harness cannot disagree about what a config means. `null` plus a
 * boot note when the credential the config names is missing: never an error
 * at startup, as for every capability that is switched on and not reachable.
 */
export function buildJudgmentPort(
  judgment: NonNullable<Config['judgment']>,
  home: string,
  fetch?: typeof globalThis.fetch,
): { port: SystemOnePort } | { note: string } {
  const secret = (ref: string): string | null => {
    try {
      return readSecret(ref, home);
    } catch {
      return null;
    }
  };
  if (judgment.provider === 'openai-compat') {
    let apiKey: string | null = null;
    if (judgment.auth !== 'none') {
      apiKey = secret(judgment.apiKeyRef ?? '');
      if (apiKey === null) {
        return {
          note: '! system one: config presente ma il segreto manca — nessun giudizio shadow',
        };
      }
    }
    return {
      port: new LocalJudgePort({
        baseUrl: judgment.baseUrl,
        model: judgment.model,
        apiKey,
        ...(judgment.timeoutMs === undefined ? {} : { timeoutMs: judgment.timeoutMs }),
        ...(judgment.extraBody === undefined ? {} : { extraBody: judgment.extraBody }),
        ...(fetch === undefined ? {} : { fetch }),
      }),
    };
  }
  const apiKey = secret(judgment.apiKeyRef);
  if (apiKey === null) {
    return { note: '! system one: config presente ma il segreto manca — nessun giudizio shadow' };
  }
  return {
    port: new TypeSafePort({
      apiKey,
      ...(judgment.baseUrl === undefined ? {} : { baseUrl: judgment.baseUrl }),
      ...(judgment.model === undefined ? {} : { model: judgment.model }),
      ...(judgment.timeoutMs === undefined ? {} : { timeoutMs: judgment.timeoutMs }),
      ...(judgment.maxRetries === undefined ? {} : { maxRetries: judgment.maxRetries }),
    }),
  };
}
