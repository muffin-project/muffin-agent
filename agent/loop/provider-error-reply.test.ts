import { describe, expect, it } from 'vitest';
import { ReasoningConfigurationError } from '../providers/reasoning.js';
import { ProviderError } from '../providers/types.js';
import { providerErrorReply } from './provider-error-reply.js';

describe('safe provider error replies', () => {
  it.each(['unknown', 'account-catalog'] as const)(
    'renders actionable reasoning failures from %s without including upstream details',
    (capabilitySource) => {
      const reply = providerErrorReply(
        new ReasoningConfigurationError({
          status: 'unsupported',
          capabilitySource,
          reason: 'private provider details',
        }),
      );
      expect(reply).toContain('/think');
      expect(reply).not.toContain('private provider details');
    },
  );

  it.each([
    ['chatgpt', '/connetti chatgpt'],
    ['xai', '/connetti xai'],
  ] as const)(
    'points %s reauthentication to the private-chat reconnect, no terminal',
    (provider, command) => {
      const reply = providerErrorReply(
        new ProviderError('private auth detail', false, 401, 'transport', undefined, false, {
          reauthentication: provider,
        }),
      );
      expect(reply).toContain(command);
      expect(reply).toContain('chat privata');
      expect(reply).not.toMatch(/muffin (chatgpt login|auth login)|terminale/);
      expect(reply).not.toContain('private auth detail');
    },
  );

  it('points an exhausted ChatGPT plan to its usage settings', () => {
    const reply = providerErrorReply(
      new ProviderError('private quota detail', false, 429, 'transport', undefined, false, {
        quota: 'chatgpt-plan',
      }),
    );
    expect(reply).toContain('https://chatgpt.com/settings/usage');
    expect(reply).not.toContain('private quota detail');
  });

  it('reports a numeric HTTP status without echoing upstream text', () => {
    const reply = providerErrorReply(
      new ProviderError('secret gateway payload', true, 502, 'transport'),
    );
    expect(reply).toContain('HTTP 502');
    expect(reply).not.toContain('secret gateway payload');
  });

  it('gives an actionable payment diagnostic for HTTP 402', () => {
    const reply = providerErrorReply(
      new ProviderError('private billing payload', true, 402, 'transport'),
    );
    expect(reply).toContain('HTTP 402');
    expect(reply).toContain('saldo');
    expect(reply).toContain('limiti');
    expect(reply).not.toContain('Riprova tra poco');
    expect(reply).not.toContain('private billing payload');
  });

  it('points HTTP 404 toward the model or provider routing without echoing upstream text', () => {
    const reply = providerErrorReply(
      new ProviderError('private route payload', true, 404, 'transport'),
    );
    expect(reply).toContain('HTTP 404');
    expect(reply).toContain('modello');
    expect(reply).toContain('provider.routing');
    expect(reply).not.toContain('Riprova tra poco');
    expect(reply).not.toContain('private route payload');
  });

  it('handles a connection failure without status', () => {
    expect(
      providerErrorReply(
        new ProviderError('private connection detail', true, undefined, 'transport'),
      ),
    ).toBe('Non sono riuscito a contattare il provider. Riprova tra poco.');
  });

  it('does not imply a transport failure for invalid model output', () => {
    const reply = providerErrorReply(
      new ProviderError('private malformed response', false, 400, 'output'),
    );
    expect(reply).toContain('risposta non valida');
    expect(reply).not.toContain('400');
    expect(reply).not.toContain('private malformed response');
  });
});
