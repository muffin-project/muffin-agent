import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { inferenceChain, loadConfig, saveConfig } from '../../../core/config/config.js';
import { linkId, writeLaneChainState } from '../../../core/config/provider-chain.js';
import { EXIT_STOPPED } from '../../../core/gateway/service.js';
import { seal } from '../../../core/rot/verify.js';
import { type Install, install, until } from '../harness.js';
import { privateMessage, startFakeTelegram } from '../telegram.js';

const CLI = join(import.meta.dirname, '../../../dist/cli/main.js');
const OWNER = 424242;
const FIRST = 'Quali sono i requisiti PC di Aion e del nuovo WoW?';
const SECOND = 'Non Midnight, mi pare Legacy. Perché search non funziona?';
const QUERY = 'Aion requisiti PC Steam e nuovo World of Warcraft annuncio Blizzard';
const NOTE = 'Sto verificando le fonti.';
const WOW = 'https://worldofwarcraft.blizzard.com/fixture-forever';
const AION = 'https://store.steampowered.com/fixture-aion';
const CANARY = 'private-provider-body-canary';
const PLAN = {
  kind: 'openai-chatgpt',
  baseUrl: 'https://api.openai.com/v1',
  apiKeyRef: 'secret://chatgpt',
} as const;

function seed(inst: Install, paused: boolean): void {
  const now = Date.now();
  writeFileSync(
    join(inst.home, 'secrets', 'chatgpt'),
    JSON.stringify({
      version: 1,
      hostId: 'urn:uuid:00000000-0000-0000-0000-000000000001',
      activeProfileId: 'fixture-profile',
      profiles: [
        {
          id: 'fixture-profile',
          clientId: 'fixture-client',
          subject: 'fixture-owner',
          tokens: {
            accessToken: 'fixture-access-token',
            refreshToken: 'fixture-refresh-token',
            idToken: 'fixture-id-token',
            tokenType: 'Bearer',
            scopes: ['chatgpt.tokens.use.direct', 'offline_access', 'resource.invoke'],
            receivedAt: now,
            idTokenReceivedAt: now,
            expiresAt: now + 60 * 60 * 1000,
            pendingIdentity: false,
          },
        },
      ],
    }),
    { mode: 0o600 },
  );
  const original = loadConfig(inst.home);
  const model = 'gpt-search-link-fixture';
  const config = {
    ...original,
    ...(paused
      ? {
          provider: PLAN,
          lightProvider: original.provider,
          models: { ...original.models, main: model },
        }
      : {}),
    search: { provider: 'chatgpt' as const },
    fallbacks: {
      main: [
        ...(paused ? inferenceChain(original) : [{ provider: PLAN, model }]),
        { provider: PLAN, model: 'gpt-other-link-fixture' },
      ],
    },
  };
  saveConfig(config, inst.home);
  const egressFile = join(inst.home, 'rot', 'egress.json');
  const egress = JSON.parse(readFileSync(egressFile, 'utf8')) as { allow: string[] };
  writeFileSync(
    egressFile,
    JSON.stringify({ ...egress, allow: [...egress.allow, 'api.openai.com'] }),
  );
  if (paused) {
    const [first, second] = inferenceChain(config);
    writeLaneChainState(inst.home, 'main', {
      active: linkId(second ?? first),
      since: now,
      cooldowns: {
        [linkId(first)]: { reason: 'quota', at: now, until: now + 60_000, declared: true },
      },
    });
  }
}

async function withGateway(inst: Install, preload: string, run: () => Promise<void>) {
  const child = spawn(process.execPath, [CLI, 'gateway', 'run'], {
    cwd: inst.workspace,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: join(inst.workspace, '..'),
      MUFFIN_HOME: inst.home,
      MUFFIN_WORKSPACE: inst.workspace,
      XDG_CONFIG_HOME: inst.xdg,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      MUFFIN_GATEWAY_TICK_MS: '200',
      NO_COLOR: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let log = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (log += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (log += chunk));
  try {
    await until(() => {
      if (child.exitCode !== null) throw new Error(log);
      return log.includes('telegram: connesso');
    });
    await run();
  } catch (cause) {
    throw new Error(`Gateway fixture failed:\n${log}`, { cause });
  } finally {
    child.kill('SIGTERM');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 3_000);
    await closed.finally(() => clearTimeout(deadline));
  }
  expect(child.exitCode, log).toBe(EXIT_STOPPED);
  expect(log).not.toContain(CANARY);
}

describe('acceptance · configured ChatGPT search on Telegram (#1030)', () => {
  it.each(['success', 'paused'] as const)(
    '%s',
    async (scenario) => {
      let round = 0;
      let searchIssued = false;
      const inst = await install({
        compiled: true,
        main(request) {
          if (++round === 1) return { tool: { name: 'work_message', args: { text: NOTE } } };
          if (round > 1 && !searchIssued && request.tools.includes('web_search')) {
            searchIssued = true;
            return { tool: { name: 'web_search', args: { query: QUERY } } };
          }
          if (round === 2 && request.tools.includes('capability_search'))
            return {
              tool: { name: 'capability_search', args: { query: 'web_search', max_results: 1 } },
            };
          const toolResult = request.messages.findLast(
            (message) => message.role === 'tool',
          )?.content;
          // The search tool returns each citation URL on its own line. Match the entire URL.
          const citations =
            typeof toolResult === 'string'
              ? new Set(toolResult.split('\n').map((line) => URL.parse(line.trim())?.href))
              : new Set<string>();
          if (citations.has(WOW) && citations.has(AION))
            return {
              text: `Nelle fonti della prova è WoW: Forever. Blizzard: ${WOW}. Steam: ${AION}.`,
            };
          if (/ricerca fallita|pausa/.test(request.transcript)) {
            return {
              text: typeof toolResult === 'string' ? toolResult : 'La ricerca non è disponibile.',
            };
          }
          return { text: 'La ricerca non è disponibile.' };
        },
      });
      const telegram = await startFakeTelegram();
      try {
        const embed = await inst.muffin(['model', 'embed', 'off']);
        expect(embed.code, embed.err).toBe(0);
        mkdirSync(join(inst.home, 'models'), { recursive: true });
        writeFileSync(join(inst.home, 'models', 'ggml-base.bin'), 'unused fixture');
        expect(
          (await inst.muffin(['secret', 'set', 'telegram_token'], '123:fixture-only')).code,
        ).toBe(0);
        expect(
          (
            await inst.muffin([
              'surface',
              'enable',
              'telegram',
              '--api-base',
              telegram.url,
              '--owner',
              String(OWNER),
            ])
          ).code,
        ).toBe(0);
        seed(inst, scenario === 'paused');
        seal(inst.home, '1', new Date());

        const calls = join(inst.workspace, 'search-calls.jsonl');
        const attempts = join(inst.workspace, 'other-network-attempts.jsonl');
        const preload = join(inst.workspace, 'search-fixture.mjs');
        writeFileSync(calls, '');
        writeFileSync(attempts, '');
        writeFileSync(
          preload,
          String.raw`
import { appendFileSync } from 'node:fs';
const fetchReal = globalThis.fetch;
const local = [${JSON.stringify(telegram.url)}, ${JSON.stringify(new URL(inst.provider.baseUrl).origin)}];
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (local.includes(url.origin)) return fetchReal(input, init);
  if (url.href !== 'https://api.openai.com/v1/responses') {
    appendFileSync(${JSON.stringify(attempts)}, JSON.stringify(url.origin + url.pathname) + '\n');
    throw new Error('Unexpected network request');
  }
  const body = JSON.parse(init.body);
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ model: body.model, input: body.input, store: body.store, tools: body.tools }) + '\n');
  if (!body.tools?.some(tool => tool.type === 'web_search')) throw new Error('Unstubbed inference');
  const annotations = [
    { type: 'url_citation', title: 'WoW: Forever — Blizzard fixture', url: ${JSON.stringify(WOW)} },
    { type: 'url_citation', title: 'Aion PC requirements — Steam fixture', url: ${JSON.stringify(AION)} },
  ];
  const output = [
    { type: 'web_search_call', status: 'completed', id: 'ws_fixture' },
    { type: 'message', role: 'assistant', status: 'completed', id: 'msg_fixture',
      content: [{ type: 'output_text', text: 'Synthetic sources', annotations }] },
  ];
  return new Response('data: ' + JSON.stringify({ type: 'response.completed',
    response: { id: 'resp_fixture', model: body.model, status: 'completed', output } }) + '\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
};
`,
        );
        const doctor = await inst.muffin(['doctor']);
        const doctorLines = (doctor.out + doctor.err).split('\n');
        const searchLine = doctorLines.findIndex((line) => line.includes('capacità: web_search'));
        expect(searchLine).toBeGreaterThanOrEqual(0);
        const check = doctorLines[searchLine];
        const remedy = doctorLines[searchLine + 1];
        const searchStatus = await inst.muffin(['search']);
        expect(searchStatus.code, searchStatus.err).toBe(0);
        const readTurn = (text: string) =>
          inst.db(
            (db) =>
              db
                .prepare('SELECT status, delivery, turn_outcome FROM turns WHERE input_text = ?')
                .get(text) as
                | { status: string; delivery: string; turn_outcome: string }
                | undefined,
          );
        const states: Array<{ delivery: string; outcome: string; texts: string[] }> = [];
        await withGateway(inst, preload, async () => {
          for (const request of [FIRST, SECOND]) {
            round = 0;
            searchIssued = false;
            const before = telegram.messages().length;
            telegram.deliver(privateMessage({ id: OWNER }, request));
            await until(() => {
              const state = readTurn(request);
              return (
                (state?.status === 'done' || state?.status === 'continuable') &&
                state.delivery !== 'pending'
              );
            }).catch((cause) => {
              throw new Error(
                JSON.stringify({
                  state: readTurn(request),
                  texts: telegram.messages(),
                  requests: inst.provider.main().map((call) => call.tools),
                }),
                { cause },
              );
            });
            const state = readTurn(request);
            states.push({
              outcome: state?.turn_outcome ?? '',
              delivery: state?.delivery ?? '',
              texts: telegram
                .messages()
                .slice(before)
                .map((message) => message.text),
            });
          }
        });
        const requests = readFileSync(calls, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        expect(inst.provider.main().some((request) => request.transcript.includes(SECOND))).toBe(
          true,
        );
        expect(JSON.stringify(states)).not.toContain(CANARY);
        expect(
          states.map((state) => state.texts.filter((text) => text.includes(NOTE)).length),
        ).toEqual([1, 1]);
        console.log(
          JSON.stringify({
            scenario,
            doctor: check,
            hostedModels: requests.map((request) => request.model),
            otherNetworkAttempts: readFileSync(attempts, 'utf8').trim().split('\n').filter(Boolean),
            deliveries: states.map((state) => state.delivery),
          }),
        );
        if (scenario === 'paused') {
          expect({ check, requests, states }).toMatchObject({
            check: expect.stringMatching(/pausa.*quota.*riprovo dalle/),
            requests: [],
            states: [
              {
                texts: expect.arrayContaining([
                  expect.stringMatching(/pausa.*quota.*riprovo dalle/),
                ]),
              },
              {
                texts: expect.arrayContaining([
                  expect.stringMatching(/pausa.*quota.*riprovo dalle/),
                ]),
              },
            ],
          });
          expect(remedy).toContain('muffin fallback reset');
          expect(searchStatus.out).toMatch(/pausa.*quota.*riprovo dalle.*muffin fallback reset/);
          expect(readFileSync(attempts, 'utf8')).toBe('');
        } else {
          expect({ check, requests }).toMatchObject({
            check: expect.stringContaining(
              'configurato localmente, raggiungibilità non verificata',
            ),
            requests: [1, 2].map(() => ({
              model: 'gpt-search-link-fixture',
              store: false,
              input: [{ role: 'user', content: [{ type: 'input_text', text: QUERY }] }],
              tools: [{ type: 'web_search', external_web_access: true }],
            })),
          });
          for (const state of states) {
            expect(state.delivery).toBe('sent');
            expect(state.texts.filter((text) => text.includes('WoW: Forever'))).toEqual([
              expect.stringContaining('Blizzard'),
            ]);
            expect(state.texts.join(' ')).toContain('Steam');
          }
        }
      } finally {
        await inst.cleanup();
        await telegram.close();
      }
    },
    45_000,
  );
});
