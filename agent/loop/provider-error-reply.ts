import { ReasoningConfigurationError } from '../providers/reasoning.js';
import type { Message, ProviderError } from '../providers/types.js';
import { harnessMessage } from './message-origin.js';

/** Internal record marker: lets recovery distinguish this terminal reply from partial model output. */
const RECOVERY_MARKER = '[MUFFIN_PROVIDER_ERROR_REPLY_V1]\n';

const REASONING_CATALOG_NOTICE =
  'Non ho potuto verificare il livello di ragionamento scelto per questo modello. Il turno si è fermato. Riprova tra poco. Puoi controllare l’impostazione con `/think`.';

/** User-facing diagnostics expose only the typed failure class and numeric status, never upstream text. */
export function providerErrorReply(error: ProviderError | ReasoningConfigurationError): string {
  if (error instanceof ReasoningConfigurationError) {
    if (error.resolution.capabilitySource === 'unknown') {
      return REASONING_CATALOG_NOTICE;
    }
    return 'Il modello non può applicare il ragionamento configurato. Il turno si è fermato. Puoi controllare l’impostazione con `/think` e scegliere una modalità supportata.';
  }
  if (error.details?.reasoningCatalogUnavailable) return REASONING_CATALOG_NOTICE;
  if (error.details?.reauthentication === 'chatgpt') {
    return 'La connessione a ChatGPT va ristabilita. Nella chat privata con Muffin scrivi /connetti chatgpt e tocca «Ricollega ChatGPT»: si apre la schermata ChatGPT sul computer di Muffin. Questo turno si è fermato.';
  }
  if (error.details?.reauthentication === 'xai') {
    return 'Il login xAI va rifatto. Nella chat privata con Muffin scrivi /connetti xai e tocca «Ricollega xAI»: si apre la schermata xAI sul computer di Muffin. Questo turno si è fermato.';
  }
  if (error.details?.quota === 'chatgpt-plan') {
    return 'È stato raggiunto il limite di utilizzo del piano ChatGPT. Controlla la quota di Muffin in https://chatgpt.com/settings/usage.';
  }
  if (error.source === 'output') {
    return 'Il provider ha restituito una risposta non valida; non ho potuto completare il turno. Riprova tra poco.';
  }
  if (error.status === 402) {
    return 'Il provider ha rifiutato la richiesta (HTTP 402: pagamento richiesto). Controlla il saldo e i limiti dell’account.';
  }
  if (error.status === 404) {
    return 'Il provider non trova il modello o una route disponibile (HTTP 404). Controlla il modello e i vincoli in provider.routing.';
  }
  if (error.status !== undefined) {
    return `Il provider non ha completato la richiesta (HTTP ${error.status}). Riprova tra poco.`;
  }
  return 'Non sono riuscito a contattare il provider. Riprova tra poco.';
}

export function markProviderErrorReplyForRecovery(text: string): Message {
  return harnessMessage('assistant', [{ type: 'text', text: `${RECOVERY_MARKER}${text}` }]);
}

/** Return only the explicitly marked terminal reply, never an earlier partial assistant round. */
export function providerErrorReplyFromMessages(messages: readonly Message[]): string | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const last = messages.at(-1);
  if (last?.role !== 'assistant') return null;
  const first = last.content[0];
  if (first?.type !== 'text' || !first.text.startsWith(RECOVERY_MARKER)) return null;
  const text = first.text.slice(RECOVERY_MARKER.length).trim();
  return text === '' ? null : text;
}
