import { beforeEach, describe, expect, it } from 'vitest';
import { audioAccettato, dimenticaModalita, immagineAccettata } from './modalita.js';

/**
 * La domanda che decide dove va la voce dell'owner.
 *
 * Il ramo diretto manda i byte di una nota vocale al modello; l'altro la
 * trascrive in casa con whisper.cpp e manda solo testo. Sbagliare la domanda
 * sbaglia la cosa piu' privata che passa da qui, quindi ogni forma di incertezza resta separata da un rifiuto esplicito.
 *
 * I payload sono quelli veri, ridotti: `architecture.input_modalities` e' il
 * campo misurato su `GET https://openrouter.ai/api/v1/models` il 28/08/2026,
 * dove `qwen/qwen3.8-27b` risponde `["text","image","video"]` — cioe' proprio
 * il caso in cui l'owner oggi ricade sulla trascrizione locale.
 */

const elenco = (modelli: unknown[]): typeof globalThis.fetch =>
  (async () =>
    new Response(JSON.stringify({ data: modelli }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof globalThis.fetch;

const CON_AUDIO = {
  id: 'google/gemini-3.7-flash',
  architecture: { input_modalities: ['text', 'image', 'audio'] },
};
const SENZA_AUDIO = {
  id: 'qwen/qwen3.8-27b',
  architecture: { input_modalities: ['text', 'image', 'video'] },
};

beforeEach(() => {
  dimenticaModalita();
});

describe('chi accetta audio, e chi no', () => {
  it('dice sì quando il provider elenca audio fra le modalità in ingresso', async () => {
    const f = elenco([SENZA_AUDIO, CON_AUDIO]);
    expect(
      await audioAccettato('https://openrouter.ai/api/v1', 'google/gemini-3.7-flash', { fetch: f }),
    ).toBe(true);
  });

  it('e no per il modello che oggi ha davvero l owner', async () => {
    const f = elenco([SENZA_AUDIO, CON_AUDIO]);
    expect(
      await audioAccettato('https://openrouter.ai/api/v1', 'qwen/qwen3.8-27b', { fetch: f }),
    ).toBe(false);
  });

  it('non presume capacità quando manca un endpoint', async () => {
    let chiamate = 0;
    const f = (async () => {
      chiamate += 1;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    expect(await audioAccettato(undefined, 'claude-opus-5', { fetch: f })).toBeUndefined();
    expect(chiamate).toBe(0);
  });
});

describe('ogni forma di incertezza cade sul ramo che non fa uscire niente', () => {
  it('un modello che non compare nell elenco', async () => {
    const f = elenco([CON_AUDIO]);
    expect(
      await audioAccettato('https://openrouter.ai/api/v1', 'un/modello-mai-visto', { fetch: f }),
    ).toBeUndefined();
  });

  /**
   * Ollama e vLLM parlano lo stesso protocollo ed elencano i modelli **senza**
   * `architecture`. Non è un guasto da segnalare: è un provider che non sa
   * rispondere a questa domanda. Il vocale resta in attesa.
   */
  it('un endpoint compatibile che elenca i modelli senza architecture', async () => {
    const f = elenco([{ id: 'llama3', object: 'model', owned_by: 'library' }]);
    expect(
      await audioAccettato('http://localhost:11434/v1', 'llama3', { fetch: f }),
    ).toBeUndefined();
  });

  it('treats malformed audio metadata as unverified', async () => {
    const f = elenco([{ id: 'x', architecture: { input_modalities: ['text', 1] } }]);
    expect(
      await audioAccettato('https://provider.synthetic.test/v1', 'x', { fetch: f }),
    ).toBeUndefined();
  });

  it('una risposta non-ok', async () => {
    const f = (async () =>
      new Response('nope', { status: 500 })) as unknown as typeof globalThis.fetch;
    expect(await audioAccettato('https://openrouter.ai/api/v1', 'x', { fetch: f })).toBeUndefined();
  });

  it('la rete che non c è', async () => {
    const f = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof globalThis.fetch;
    expect(await audioAccettato('https://openrouter.ai/api/v1', 'x', { fetch: f })).toBeUndefined();
  });

  it('un corpo che non è nemmeno JSON', async () => {
    const f = (async () =>
      new Response('<html>errore</html>', { status: 200 })) as unknown as typeof globalThis.fetch;
    expect(await audioAccettato('https://openrouter.ai/api/v1', 'x', { fetch: f })).toBeUndefined();
  });
});

describe('si chiede una volta sola', () => {
  /**
   * Due note vocali che arrivano insieme sono normalissime su Telegram, e si
   * memoizza la **promessa** e non il valore proprio per quello: due domande
   * che si rincorrono farebbero due richieste per una risposta sola.
   */
  it('due domande in volo insieme fanno una richiesta sola', async () => {
    let chiamate = 0;
    const f = (async () => {
      chiamate += 1;
      return new Response(JSON.stringify({ data: [CON_AUDIO] }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const url = 'https://openrouter.ai/api/v1';
    const [a, b] = await Promise.all([
      audioAccettato(url, 'google/gemini-3.7-flash', { fetch: f }),
      audioAccettato(url, 'google/gemini-3.7-flash', { fetch: f }),
    ]);
    expect([a, b]).toEqual([true, true]);
    expect(chiamate).toBe(1);
  });

  it.each([
    { name: 'outage', first: () => new Response(null, { status: 503 }) },
    { name: 'missing', first: () => Response.json({ data: [] }) },
    {
      name: 'unrecognized inputs',
      first: () =>
        Response.json({ data: [{ id: 'x', architecture: { input_modalities: ['unknown'] } }] }),
    },
    {
      name: 'malformed token',
      first: () =>
        Response.json({
          data: [{ id: 'x', architecture: { input_modalities: ['text', ' audio '] } }],
        }),
    },
    {
      name: 'empty',
      first: () => Response.json({ data: [{ id: 'x', architecture: { input_modalities: [] } }] }),
    },
    {
      name: 'invalid',
      first: () =>
        Response.json({ data: [{ id: 'x', architecture: { input_modalities: ['audio', null] } }] }),
    },
  ])(
    'retries a shared unknown probe after $name and reuses the verified result',
    async ({ first }) => {
      let requests = 0;
      const fetch = async () => {
        requests += 1;
        if (requests === 1) return first();
        return Response.json({
          data: [{ id: 'x', architecture: { input_modalities: ['audio'] } }],
        });
      };
      const measure = () => audioAccettato('https://fixture.invalid/v1', 'x', { fetch });
      expect(await Promise.all([measure(), measure()])).toEqual([undefined, undefined]);
      expect(requests).toBe(1);
      expect(await measure()).toBe(true);
      expect(await measure()).toBe(true);
      expect(requests).toBe(2);
    },
  );

  it('e due modelli diversi non si scambiano la risposta', async () => {
    const f = elenco([SENZA_AUDIO, CON_AUDIO]);
    const url = 'https://openrouter.ai/api/v1';
    expect(await audioAccettato(url, 'google/gemini-3.7-flash', { fetch: f })).toBe(true);
    expect(await audioAccettato(url, 'qwen/qwen3.8-27b', { fetch: f })).toBe(false);
  });
});

describe('la vista ha tre esiti, non due', () => {
  /**
   * Solo un "non vede" misurato gira il bivio verso la descrizione o il
   * rifiuto dichiarato (`core/vista/vista.ts`): l'incertezza tiene la strada
   * di sempre, quindi qui è `undefined` e non `false`.
   */
  it('sì misurato, no misurato, non-misurabile', async () => {
    const f = elenco([
      SENZA_AUDIO,
      CON_AUDIO,
      { id: 'solo/testo', architecture: { input_modalities: ['text'] } },
    ]);
    const url = 'https://openrouter.ai/api/v1';
    expect(await immagineAccettata(url, 'qwen/qwen3.8-27b', { fetch: f })).toBe(true);
    expect(await immagineAccettata(url, 'solo/testo', { fetch: f })).toBe(false);
    expect(await immagineAccettata(url, 'un/modello-mai-visto', { fetch: f })).toBeUndefined();
  });

  it('senza architecture (Ollama, vLLM) non si può misurare: undefined, non false', async () => {
    const f = elenco([{ id: 'llama3', object: 'model', owned_by: 'library' }]);
    expect(
      await immagineAccettata('http://localhost:11434/v1', 'llama3', { fetch: f }),
    ).toBeUndefined();
  });

  it('Anthropic nativo non si interroga proprio', async () => {
    let chiamate = 0;
    const f = (async () => {
      chiamate += 1;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    expect(await immagineAccettata(undefined, 'claude-opus-5', { fetch: f })).toBeUndefined();
    expect(chiamate).toBe(0);
  });

  it('audio e vista sullo stesso modello fanno una richiesta sola', async () => {
    let chiamate = 0;
    const f = (async () => {
      chiamate += 1;
      return new Response(JSON.stringify({ data: [CON_AUDIO] }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const url = 'https://openrouter.ai/api/v1';
    const [a, v] = await Promise.all([
      audioAccettato(url, 'google/gemini-3.7-flash', { fetch: f }),
      immagineAccettata(url, 'google/gemini-3.7-flash', { fetch: f }),
    ]);
    expect([a, v]).toEqual([true, true]);
    expect(chiamate).toBe(1);
  });
});
