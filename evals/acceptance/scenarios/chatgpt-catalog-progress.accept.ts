import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { loadConfig, saveConfig } from '../../../core/config/config.js';
import { EXIT_STOPPED } from '../../../core/gateway/service.js';
import { seal } from '../../../core/rot/verify.js';
import { install, until } from '../harness.js';
import { privateMessage, startFakeTelegram } from '../telegram.js';

const CLI = join(import.meta.dirname, '../../../dist/cli/main.js');
const OWNER = 424242;
const REQUEST = 'Dimmi il risultato della prova.';
const MODEL = 'gpt-fixture';
const FINAL = 'Ecco il risultato della prova.';
const CANARY = 'synthetic-private-provider-detail';
const CATALOG_STATUS = 'verifico il catalogo ChatGPT';
const PLAN = {
  kind: 'openai-chatgpt',
  baseUrl: 'https://api.openai.com/v1',
  apiKeyRef: 'secret://chatgpt',
} as const;
const XAI = {
  kind: 'openai-compat',
  baseUrl: 'https://api.x.ai/v1',
  apiKeyRef: 'secret://xai_fixture',
} as const;

it.each([
  'cold and warm',
  'ChatGPT adaptive',
  'catalogue error',
  'xAI healthy',
  'xAI fallback',
] as const)(
  'attributes ChatGPT catalog traffic to the selected provider on %s',
  async (scenario) => {
    const useXai = scenario.startsWith('xAI');
    const inst = await install({ compiled: true, main: [] });
    const telegram = await startFakeTelegram();
    try {
      mkdirSync(join(inst.home, 'models'), { recursive: true });
      writeFileSync(join(inst.home, 'models', 'ggml-base.bin'), 'unused text-only fixture');
      expect((await inst.muffin(['secret', 'set', 'telegram_token'], '123:synthetic')).code).toBe(
        0,
      );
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
      const config = loadConfig(inst.home);
      saveConfig(
        {
          ...config,
          provider: useXai ? XAI : PLAN,
          lightProvider: config.provider,
          models: { ...config.models, main: useXai ? 'grok-4.7' : MODEL },
          fallbacks: { main: useXai ? [{ provider: PLAN, model: MODEL }] : [] },
          thinking: scenario === 'ChatGPT adaptive' ? 'adaptive' : 'high',
        },
        inst.home,
      );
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
                accessToken: 'synthetic-access-token',
                refreshToken: 'synthetic-refresh-token',
                idToken: 'synthetic-id-token',
                tokenType: 'Bearer',
                scopes: ['chatgpt.tokens.use.direct', 'offline_access', 'resource.invoke'],
                receivedAt: now,
                idTokenReceivedAt: now,
                expiresAt: now + 3_600_000,
                pendingIdentity: false,
              },
            },
          ],
        }),
        { mode: 0o600 },
      );
      if (useXai)
        expect((await inst.muffin(['secret', 'set', 'xai_fixture'], 'synthetic-xai')).code).toBe(0);
      seal(inst.home, '1', new Date());

      const timeline = join(inst.workspace, 'timeline.jsonl');
      const catalogueGate = join(inst.workspace, 'catalogue-ready');
      const xaiGate = join(inst.workspace, 'xai-ready');
      const responseGate = (n: number) => join(inst.workspace, `response-ready-${n}`);
      const preload = join(inst.workspace, 'model-preparation.mjs');
      writeFileSync(timeline, '');
      writeFileSync(
        preload,
        String.raw`
import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const fetchReal = globalThis.fetch;
const log = (event) => appendFileSync(${JSON.stringify(timeline)}, JSON.stringify(event) + '\n');
const wait = async (path, signal) => {
  while (!existsSync(path)) await delay(20, undefined, { signal });
};
let calls = 0;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin === ${JSON.stringify(telegram.url)}) {
    if (url.pathname.endsWith('Draft')) {
      const body = String(init?.body);
      if (body.includes('sto pensando')) log('thinking');
      if (body.includes(${JSON.stringify(CATALOG_STATUS)})) log('catalogue-status');
    }
    return fetchReal(input, init);
  }
  if (url.origin === ${JSON.stringify(new URL(inst.provider.baseUrl).origin)}) return fetchReal(input, init);
  if (url.href === 'https://api.openai.com/v1/models') {
    log('catalogue');
    await wait(${JSON.stringify(catalogueGate)}, init?.signal);
    if (${JSON.stringify(scenario)} === 'catalogue error')
      return Response.json({ error: ${JSON.stringify(CANARY)} }, { status: 503 });
    return Response.json({ models: [{
      slug: ${JSON.stringify(MODEL)}, display_name: 'Fixture', visibility: 'list',
      supported_reasoning_levels: [{ effort: 'high' }], default_reasoning_level: 'high',
    }] });
  }
  if (url.href === 'https://api.x.ai/v1/responses') {
    log('xai');
    await wait(${JSON.stringify(xaiGate)}, init?.signal);
    if (${JSON.stringify(scenario)} === 'xAI fallback') {
      log('xai-error');
      return Response.json({ error: { message: ${JSON.stringify(CANARY)} } }, { status: 503 });
    }
  } else if (url.href === 'https://api.openai.com/v1/responses') {
    log('responses');
    await wait(${JSON.stringify(inst.workspace)} + '/response-ready-' + ++calls, init?.signal);
  } else {
    throw Error('Unstubbed fixture request');
  }
  const model = JSON.parse(init.body).model;
  return new Response('data: ' + JSON.stringify({
    type: 'response.completed', response: {
      id: 'response-fixture', model, status: 'completed', output: [{
        type: 'message', role: 'assistant', status: 'completed', id: 'message-fixture',
        content: [{ type: 'output_text', text: ${JSON.stringify(FINAL)}, annotations: [] }],
      }],
    },
  }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
};
`,
      );
      const events = () =>
        readFileSync(timeline, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string);
      const requests = () =>
        events().filter(
          (event) =>
            event === 'xai' ||
            event === 'xai-error' ||
            event === 'catalogue' ||
            event === 'responses',
        );
      const drafts = () =>
        telegram
          .sent()
          .filter(({ method }) => method === 'sendMessageDraft')
          .map(({ payload }) => String(payload.text));
      const turn = (text: string) =>
        inst.db(
          (db) =>
            db
              .prepare('SELECT status, turn_outcome, delivery FROM turns WHERE input_text = ?')
              .get(text) as { status: string; turn_outcome: string; delivery: string } | undefined,
        );
      const fixtureEnv = {
        PATH: process.env.PATH,
        HOME: join(inst.workspace, '..'),
        MUFFIN_HOME: inst.home,
        MUFFIN_WORKSPACE: inst.workspace,
        XDG_CONFIG_HOME: inst.xdg,
        NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
        MUFFIN_GATEWAY_TICK_MS: '200',
      };
      const gateway = spawn(process.execPath, [CLI, 'gateway', 'run'], {
        cwd: inst.workspace,
        env: fixtureEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const closed = once(gateway, 'close');
      let log = '';
      gateway.stdout.setEncoding('utf8').on('data', (chunk: string) => (log += chunk));
      gateway.stderr.setEncoding('utf8').on('data', (chunk: string) => (log += chunk));
      try {
        await until(() => {
          if (gateway.exitCode !== null) throw Error(log);
          return log.includes('telegram: connesso');
        });
        telegram.deliver(privateMessage({ id: OWNER }, REQUEST));
        if (useXai) {
          await until(() => requests().includes('xai'));
          expect(requests()).toEqual(['xai']);
          expect(telegram.messages()).toHaveLength(0);
          await until(() => drafts().some((text) => text.includes('sto pensando')));
          writeFileSync(xaiGate, '');
        }
        if (scenario === 'ChatGPT adaptive') {
          await until(() => requests().includes('responses'));
          expect(requests()).toEqual(['responses']);
          expect(drafts().join(' ')).not.toContain(CATALOG_STATUS);
          writeFileSync(responseGate(1), '');
          await until(() => turn(REQUEST)?.delivery === 'sent');
          expect(telegram.messages().map(({ text }) => text)).toEqual([FINAL]);
          expect(requests()).toEqual(['responses']);
        } else if (scenario === 'xAI healthy') {
          await until(() => turn(REQUEST)?.delivery === 'sent');
          expect(requests()).toEqual(['xai']);
          expect(drafts().join(' ')).not.toContain(CATALOG_STATUS);
          expect(telegram.messages().map(({ text }) => text)).toEqual([FINAL]);
          writeFileSync(catalogueGate, '');
          const list = spawn(process.execPath, [CLI, 'model', '--list', '--provider', 'chatgpt'], {
            cwd: inst.workspace,
            env: fixtureEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let output = '';
          list.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
          const [code] = await once(list, 'close');
          expect(code).toBe(0);
          expect(output).toContain(MODEL);
          expect(requests()).toEqual(['xai', 'catalogue']);
        } else {
          await until(() => requests().includes('catalogue'));
          const beforeDispatch = useXai ? ['xai', 'xai-error', 'catalogue'] : ['catalogue'];
          expect(requests()).toEqual(beforeDispatch);
          // The provider is held until the fake Telegram receives a phase update.
          await until(
            () =>
              events().includes('catalogue-status') ||
              events()
                .slice(events().indexOf('catalogue') + 1)
                .filter((event) => event === 'thinking').length >= 2,
          );
          expect.soft(events()).toContain('catalogue-status');
          expect(telegram.messages()).toHaveLength(0);
          expect(requests()).toEqual(beforeDispatch);

          writeFileSync(catalogueGate, '');
          if (scenario !== 'catalogue error') {
            await until(() => requests().includes('responses'));
            writeFileSync(responseGate(1), '');
          }
          await until(() => turn(REQUEST)?.delivery === 'sent');
          expect(telegram.messages()).toHaveLength(1);
          const terminal = telegram.messages()[0]?.text ?? '';
          if (scenario === 'catalogue error') {
            expect(turn(REQUEST)).toMatchObject({ status: 'done', turn_outcome: 'error' });
            expect(terminal).toMatch(/verificare il livello di ragionamento/);
            expect(terminal).not.toContain(CANARY);
            expect(requests()).toEqual(['catalogue']);
          } else {
            expect(terminal).toBe(FINAL);
            expect(requests()).toEqual([...beforeDispatch, 'responses']);
          }
          if (scenario === 'cold and warm') {
            const warmRequest = 'Ripeti la prova con il catalogo già pronto.';
            telegram.deliver({ ...privateMessage({ id: OWNER }, warmRequest), update_id: 54321 });
            await until(() => requests().filter((event) => event === 'responses').length === 2);
            expect(telegram.messages()).toHaveLength(1);
            writeFileSync(responseGate(2), '');
            await until(() => turn(warmRequest)?.delivery === 'sent');
            expect(requests()).toEqual(['catalogue', 'responses', 'responses']);
            expect(telegram.messages().map(({ text }) => text)).toEqual([FINAL, FINAL]);
          }
        }
      } finally {
        gateway.kill('SIGTERM');
        const deadline = setTimeout(() => gateway.kill('SIGKILL'), 3_000);
        await closed.finally(() => clearTimeout(deadline));
      }
      expect(gateway.exitCode, log).toBe(EXIT_STOPPED);
      expect(log).not.toContain(CANARY);
    } finally {
      await telegram.close();
      await inst.cleanup();
    }
  },
  60_000,
);
