import { expect, it } from 'vitest';
import type { FallbackLink } from '../../core/config/config.js';
import { audioDestination, connectionProvider } from './configured.js';
import type { AudioBlock, ChatCall } from './types.js';

const route: FallbackLink = {
  model: 'fixture',
  provider: { kind: 'openai-compat', auth: 'none', baseUrl: 'https://voice.example.test/v1' },
};
const recording: AudioBlock = { type: 'audio', mediaType: 'audio/ogg', data: 'T2dnUw==' };
const call: ChatCall = {
  model: route.model,
  system: [],
  tools: [],
  messages: [],
  maxOutputTokens: 10,
  stream: false,
};

function fixture() {
  const requests: Request[] = [];
  const provider = connectionProvider(route.provider, '/unused', async (input, init) => {
    const req = new Request(input, init);
    requests.push(req);
    return Response.json({ error: { message: 'fixture stopped at transport' } }, { status: 400 });
  });
  return { requests, provider };
}

it.each([false, true])(
  'prevents redirects for a non-project voice transcript (stream %s)',
  async (stream) => {
    const { requests, provider } = fixture();
    const request: ChatCall = {
      ...call,
      stream,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'fixture transcription' }],
          voiceTranscriptDestination: audioDestination(route),
        },
      ],
    };
    if (stream) {
      if (!provider.chatStream) throw new Error('missing stream');
      await expect(provider.chatStream(request)[Symbol.asyncIterator]().next()).rejects.toThrow();
    } else {
      await expect(provider.chat(request)).rejects.toThrow();
    }
    expect(requests).toHaveLength(1);
    expect(requests[0]?.redirect).toBe('error');
    expect(await requests[0]?.text()).toContain('fixture transcription');
  },
);

it('refuses pre-upgrade audio with no verified recipient on a configured route', async () => {
  const { requests, provider } = fixture();
  await expect(
    provider.chat({ ...call, messages: [{ role: 'user', content: [recording] }] }),
  ).rejects.toThrow('voice destination changed');
  expect(requests).toHaveLength(0);
});

it.each([false, true])(
  'rejects a transcript projected for a different model (stream %s)',
  async (stream) => {
    const { requests, provider } = fixture();
    const changed: ChatCall = {
      ...call,
      stream,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'transcribed on the original route' }],
          voiceTranscriptDestination: audioDestination({ ...route, model: 'original' }),
        },
      ],
    };
    if (stream) {
      if (!provider.chatStream) throw new Error('missing stream');
      await expect(provider.chatStream(changed)[Symbol.asyncIterator]().next()).rejects.toThrow(
        'voice destination changed',
      );
    } else {
      await expect(provider.chat(changed)).rejects.toThrow('voice destination changed');
    }
    expect(requests).toHaveLength(0);
  },
);

it('invalidates audio when only the upstream policy changes', async () => {
  const { requests, provider } = fixture();
  const destination = audioDestination({
    ...route,
    provider: { ...route.provider, routing: { only: ['private-fixture'], dataCollection: 'deny' } },
  });
  await expect(
    provider.chat({
      ...call,
      messages: [{ role: 'user', content: [{ ...recording, destination }] }],
    }),
  ).rejects.toThrow('voice destination changed');
  expect(requests).toHaveLength(0);
});

it('binds the reference, model and routing policy without depending on key order', () => {
  const account = {
    kind: 'openai-compat' as const,
    baseUrl: route.provider.baseUrl,
    apiKeyRef: 'secret://fixture',
  };
  const only = ['one', 'two'];
  const first = audioDestination({
    ...route,
    provider: { ...account, routing: { only, dataCollection: 'deny' } },
  });
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  const provider = { ...account, routing: { dataCollection: 'deny' as const, only } };
  expect(audioDestination({ ...route, provider })).toBe(first);
  expect(audioDestination({ model: 'other', provider })).not.toBe(first);
  expect(
    audioDestination({ ...route, provider: { ...provider, apiKeyRef: 'secret://other' } }),
  ).not.toBe(first);
  expect(
    audioDestination({
      ...route,
      provider: { ...provider, routing: { only, dataCollection: 'allow' } },
    }),
  ).not.toBe(first);
});
