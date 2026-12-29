import { describe, expect, it } from 'vitest';
import type { Room } from '../surface/room.js';
import {
  decidiVoceUscita,
  richiestaVoceEsplicita,
  TETTO_PARLATO_CARATTERI,
  testoParlato,
} from './voce-uscita.js';

/**
 * La policy della voce in uscita (#1319): deterministica, owner-private
 * only, specchio o richiesta esplicita, tetto parlato. Il canary è la
 * stanza: un vocale in gruppo non deve mai produrre una bolla, e questi
 * test devono diventare rossi se il gate si spegne.
 */

const stanza = (over: Partial<Room> = {}): Room => ({
  id: 'owner-main',
  surface: 'telegram',
  place: 'direct',
  tenant: 'host',
  sessionKey: 'owner',
  audience: { kind: 'owner-private' },
  modality: 'text',
  sensitivityCeiling: 'private',
  replyBudget: { softChars: 900, hardChars: 2500 },
  ...over,
});

const decidi = (over: Partial<Parameters<typeof decidiVoceUscita>[0]> = {}) =>
  decidiVoceUscita({
    room: stanza({ modality: 'voice-note' }),
    ownerHost: true,
    inputText: 'che tempo fa domani?',
    answerText: 'Domani sole, venti gradi.',
    configurata: true,
    ...over,
  });

describe('specchio: chi ha parlato a voce riceve voce, in privato', () => {
  it('vocale owner-private sotto il tetto: parla', () => {
    const esito = decidi();
    expect(esito).toEqual({
      parla: true,
      trigger: 'specchio',
      testoParlato: 'Domani sole, venti gradi.',
    });
  });

  it('testo scritto senza richiesta: solo testo, nessun avviso', () => {
    expect(decidi({ room: stanza() })).toEqual({
      parla: false,
      motivo: 'nessun-innesco',
      avvisa: false,
    });
  });
});

describe('il gate di stanza: mai voce fuori da owner-private', () => {
  it.each([
    [
      'gruppo',
      stanza({
        audience: {
          kind: 'group',
          tenantId: 'group:telegram:-1',
          ownerPresent: true,
          membersKnown: false,
        },
        modality: 'voice-note',
        sensitivityCeiling: 'public',
      }),
    ],
    [
      'direct non verificato',
      stanza({
        audience: { kind: 'direct-unverified', tenantId: 'direct:telegram:9' },
        modality: 'voice-note',
        sensitivityCeiling: 'public',
      }),
    ],
    [
      'unknown',
      stanza({
        audience: { kind: 'unknown' },
        modality: 'voice-note',
        sensitivityCeiling: 'public',
      }),
    ],
    ['routine', stanza({ modality: 'routine' })],
    ['terminale', stanza({ modality: 'terminal', place: 'terminal' })],
  ])('%s: testo sempre, anche con vocale in ingresso o richiesta esplicita', (_nome, room) => {
    expect(decidi({ room, inputText: 'rispondi a voce' })).toEqual({
      parla: false,
      motivo: 'stanza',
      avvisa: false,
    });
  });

  it('principal non owner o tenant non host: testo', () => {
    expect(decidi({ ownerHost: false }).parla).toBe(false);
    expect(decidi({ room: undefined }).parla).toBe(false);
  });
});

describe('richiesta esplicita', () => {
  it('«rispondi a voce» in DM scritta: parla', () => {
    const esito = decidi({ room: stanza(), inputText: 'Rispondi a voce: che ore sono?' });
    expect(esito.parla).toBe(true);
    if (esito.parla) expect(esito.trigger).toBe('richiesta');
  });

  it('nominare una nota vocale non è chiederla', () => {
    expect(richiestaVoceEsplicita('cosa dice la nota vocale che ti ho mandato?')).toBe(false);
    expect(richiestaVoceEsplicita('[nota vocale ricevuta: `inbox/x.ogg` — trascritta]')).toBe(
      false,
    );
    expect(richiestaVoceEsplicita('mandami un vocale con la risposta')).toBe(true);
    expect(richiestaVoceEsplicita('reply by voice please')).toBe(true);
    expect(richiestaVoceEsplicita(null)).toBe(false);
  });

  it('negare la voce non è chiederla, e spegne anche lo specchio', () => {
    for (const rifiuto of [
      'Non rispondere a voce, per favore: scrivi',
      'Please do not reply out loud',
      'non parlare a voce',
      'mai a voce per favore',
      "don't send me a voice note",
    ]) {
      expect(richiestaVoceEsplicita(rifiuto)).toBe(false);
      // Written refusal: no request trigger. Spoken refusal (mirror room):
      // the mirror is suppressed too.
      expect(decidi({ room: stanza(), inputText: rifiuto }).parla).toBe(false);
      expect(decidi({ inputText: rifiuto }).parla).toBe(false);
    }
    // Negating something else in another clause is not a voice refusal.
    expect(richiestaVoceEsplicita('non scrivere, rispondi a voce')).toBe(true);
  });

  it('rifiuti ordinari IT/EN: mai richiesta, specchio spento', () => {
    for (const rifiuto of [
      'don’t reply out loud',
      'senza rispondere a voce, scrivi per favore',
      'without a voice note, reply in text please',
      'basta rispondere a voce',
      'smetti di rispondere a voce',
      'vietato rispondere a voce',
      'invece di rispondere a voce, scrivi',
      'rispondi a voce? No, scrivi',
      'niente vocale, scrivi',
      'niente nota vocale per favore',
      'non voglio vocali',
      'non mandarmi vocali',
      'basta vocali',
      'stop sending voice notes',
      'no voice notes please',
    ]) {
      expect(richiestaVoceEsplicita(rifiuto)).toBe(false);
      expect(decidi({ room: stanza(), inputText: rifiuto }).parla).toBe(false);
      expect(decidi({ inputText: rifiuto }).parla).toBe(false);
    }
  });

  it('positivi con contrasto: la negazione è sull’altra clausola', () => {
    for (const richiesta of [
      'non scrivere ma rispondi a voce',
      'non usare il testo — rispondi a voce',
      "don't write but reply out loud",
    ]) {
      expect(richiestaVoceEsplicita(richiesta)).toBe(true);
      expect(decidi({ room: stanza(), inputText: richiesta }).parla).toBe(true);
    }
  });

  it('round 3: rifiuti nominali, testo chiesto, ritrattazioni vere', () => {
    for (const rifiuto of [
      'niente voce, scrivi',
      'non voglio sentire la tua voce',
      'evita la voce',
      'solo testo, grazie',
      'text only please',
      'rispondimi per iscritto',
      'answer in writing please',
      'no audio please',
      'niente audio',
      "don't send audio",
      'non parlare, scrivi',
      "don't speak, write",
      'a voce? no, scrivi',
      'voice? no thanks',
      'rispondi a voce, anzi no, scrivi',
      'rispondi a voce... anzi scrivi',
      'reply out loud — actually no, write it',
      'mandami un vocale, scherzavo, scrivi',
    ]) {
      expect(richiestaVoceEsplicita(rifiuto)).toBe(false);
      expect(decidi({ room: stanza(), inputText: rifiuto }).parla).toBe(false);
      expect(decidi({ inputText: rifiuto }).parla).toBe(false);
    }
    for (const richiesta of [
      'rispondi a voce, non scrivere',
      'rispondi a voce, non troppo lungo',
      'reply out loud, no rush',
      'rispondi a voce, niente fretta',
      'non scrivere e rispondi a voce',
      'smetti di scrivere e rispondi a voce',
      'stop writing and reply out loud',
      'invece di scrivere rispondi a voce',
      'senza scrivere rispondi a voce',
      'without writing reply out loud',
      'basta che rispondi a voce',
      'non scrivere - rispondi a voce',
    ]) {
      expect(richiestaVoceEsplicita(richiesta)).toBe(true);
      expect(decidi({ room: stanza(), inputText: richiesta }).parla).toBe(true);
    }
  });

  it('riga d’arrivo sistema: non è un rifiuto; la trascrizione dopo sì', () => {
    const nonTrascritta =
      '[nota vocale ricevuta (5s) ma NON trascritta: modello assente. Dillo, non inventarti cosa diceva.]';
    expect(decidi({ inputText: nonTrascritta }).parla).toBe(true);
    const rifiutoTrascritto =
      "[nota vocale ricevuta: 5s — l'ho trascritta qui senza inviare l'audio]\nnon rispondere a voce, scrivi";
    expect(decidi({ inputText: rifiutoTrascritto }).parla).toBe(false);
  });
});

describe('spenta, troppo lunga, vuota: avvisi solo dove dovuti', () => {
  it('audio.tts assente: specchio silenzioso, richiesta avvisata', () => {
    expect(decidi({ configurata: false })).toEqual({
      parla: false,
      motivo: 'spenta',
      avvisa: false,
      trigger: 'specchio',
    });
    expect(
      decidi({ configurata: false, room: stanza(), inputText: 'rispondi a voce' }),
    ).toMatchObject({ parla: false, motivo: 'spenta', avvisa: true });
  });

  it(`oltre ${TETTO_PARLATO_CARATTERI} caratteri parlati: solo testo`, () => {
    const lunga = 'parola '.repeat(120).trim();
    expect(decidi({ answerText: lunga })).toMatchObject({
      parla: false,
      motivo: 'troppo-lunga',
      avvisa: false,
    });
    expect(
      decidi({ answerText: lunga, room: stanza(), inputText: 'dimmelo a voce' }),
    ).toMatchObject({ parla: false, motivo: 'troppo-lunga', avvisa: true });
  });

  it('risposta di solo codice: niente da dire, il testo resta', () => {
    expect(decidi({ answerText: '```ts\nconst x = 1;\n```' })).toMatchObject({
      parla: true,
      testoParlato: 'Il codice è nel messaggio scritto.',
    });
    expect(decidi({ answerText: '🎉🎉' })).toMatchObject({ parla: false, motivo: 'vuota' });
  });
});

describe('testoParlato: markdown non pronunciabile fuori, parole dentro', () => {
  it('svolge grassetto, link, liste e titoli; codice e URL diventano rimandi', () => {
    const parlato = testoParlato(
      '# Titolo\n\nEcco **la cosa**: vedi [il documento](https://example.com/x) e https://example.com/y\n\n- primo\n- secondo `codice`\n\n```sh\nrm -rf /\n```',
    );
    expect(parlato).toContain('Titolo');
    expect(parlato).toContain('la cosa');
    expect(parlato).toContain('il documento');
    expect(parlato).toContain('link nel messaggio scritto');
    expect(parlato).toContain('primo secondo codice');
    expect(parlato).toContain('Il codice è nel messaggio scritto.');
    expect(parlato).not.toContain('example.com');
    expect(parlato).not.toContain('rm -rf');
    expect(parlato).not.toContain('*');
  });
});
