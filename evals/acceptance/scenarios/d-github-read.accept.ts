import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { install, type Run, until } from '../harness.js';
import { privateMessage, startFakeTelegram } from '../telegram.js';

const repository = 'fixture-owner/fixture-repo';
const repoPath = `/repos/${repository}`;
const credential = 'muffin-fixture-credential-1234';
const head = 'a'.repeat(40);
const partialHead = 'b'.repeat(40);
const emptyHead = 'c'.repeat(40);
const testMerge = 'd'.repeat(40);
const emptyHeadScope = `Check runs and commit statuses are for PR head ${emptyHead} only. Overall PR CI is undetermined by these reads.`;

it('discovers and uses only the granted GitHub repository through the compiled owner gateway', async () => {
  const requests: string[] = [];
  let repoId = 42;
  let holdMetadata = false;
  let releaseMetadata: (() => void) | undefined;
  const resumeMetadata = () => {
    holdMetadata = false;
    releaseMetadata?.();
    releaseMetadata = undefined;
  };
  let releaseIssueRead: (() => void) | undefined;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push(`${req.method} ${url.pathname}`);
    res.setHeader('content-type', 'application/json');
    const reply = (body: unknown) => res.end(JSON.stringify(body));
    if (req.method !== 'GET' || req.headers.authorization !== `Bearer ${credential}`) {
      res.statusCode = 401;
      return reply({ message: 'invalid fixture request' });
    }
    switch (url.pathname) {
      case repoPath:
        if (holdMetadata) {
          releaseMetadata = () => reply({ id: repoId, full_name: repository });
          return;
        }
        return reply({ id: repoId, full_name: repository });
      case `${repoPath}/issues/11`:
        res.setHeader('deprecation', 'true');
        res.setHeader('sunset', credential);
        return reply({
          number: 11,
          title: 'Add fixture search',
          body: `Synthetic issue body. ${credential}`,
          state: 'open',
          repository_url: `https://api.github.com${repoPath}`,
        });
      case `${repoPath}/issues/12`:
        res.statusCode = 403;
        return reply({ message: `Raw service exception ${credential}` });
      case `${repoPath}/issues/13`:
        res.statusCode = 301;
        res.setHeader('location', '/redirect-target');
        return reply({ message: 'This redirect must never be followed.' });
      case `${repoPath}/issues/14`:
        repoId = 43;
        return reply({
          number: 14,
          title: 'Replacement repository content',
          body: 'Replacement repository content',
          state: 'open',
          repository_url: `https://api.github.com${repoPath}`,
        });
      case `${repoPath}/issues/15`:
        res.statusCode = 401;
        return reply({ message: credential });
      case `${repoPath}/issues/16`:
        releaseIssueRead = () =>
          reply({
            number: 16,
            title: 'Fixture issue read during disconnect',
            body: 'Fixture pending read body.',
            state: 'open',
            repository_url: `https://api.github.com${repoPath}`,
          });
        return;
      case `${repoPath}/pulls/21`:
      case `${repoPath}/pulls/22`:
      case `${repoPath}/pulls/23`: {
        const number = Number(url.pathname.split('/').at(-1));
        return reply({
          number,
          title: 'Fixture PR read-back',
          state: 'open',
          draft: false,
          merged: false,
          base: { repo: { id: 42 } },
          head: { sha: [head, partialHead, emptyHead][number - 21] },
          merge_commit_sha: testMerge,
        });
      }
      case `${repoPath}/commits/${head}/check-runs`:
        return reply({
          total_count: 1,
          check_runs: [{ name: 'Fixture CI', status: 'completed', conclusion: 'success' }],
        });
      case `${repoPath}/commits/${head}/status`:
        return reply({
          total_count: 1,
          state: 'success',
          statuses: [{ context: 'Fixture legacy', state: 'success' }],
        });
      case `${repoPath}/commits/${partialHead}/status`:
        return reply({
          total_count: 1,
          state: 'pending',
          statuses: [{ context: 'Fixture legacy', state: 'pending' }],
        });
      case `${repoPath}/commits/${partialHead}/check-runs`:
        res.statusCode = 403;
        return reply({ message: credential });
      case `${repoPath}/commits/${emptyHead}/check-runs`:
        return reply({ total_count: 0, check_runs: [] });
      case `${repoPath}/commits/${emptyHead}/status`:
      case `${repoPath}/commits/${testMerge}/status`:
        return reply({ total_count: 0, state: 'pending', statuses: [] });
      case `${repoPath}/commits/${testMerge}/check-runs`:
        return reply({
          total_count: 1,
          check_runs: [{ name: 'Fixture test-merge CI', status: 'in_progress', conclusion: null }],
        });
      default:
        res.statusCode = 404;
        return reply({ message: 'Unknown fixture route' });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fixture = new URL('../fixtures/github-fetch.mjs', import.meta.url);
  const inst = await install({
    compiled: true,
    env: {
      MUFFIN_EXEC_LOCAL: '0',
      MUFFIN_GATEWAY_TICK_MS: '200',
      MUFFIN_GITHUB_FIXTURE: baseUrl,
      NODE_OPTIONS: `--import=${fixture.href}`,
    },
    main: (request) => {
      const userText = JSON.stringify(
        request.messages.findLast((message) => message.role === 'user')?.content,
      );
      if (userText.includes('PULL-23')) {
        const evidence = request.transcript
          .split('\n')
          .find((line) => line.startsWith('{"source":'));
        // Relay the actual adapter evidence through the scripted model and owner CLI.
        if (evidence) return { text: JSON.parse(evidence).ci_scope ?? 'Missing CI scope.' };
      }
      if (
        request.messages.some(
          (message) =>
            message.role === 'tool' && String(message.content).includes('Selected for the next'),
        )
      ) {
        if (request.messages.filter((message) => message.role === 'tool').length > 1) {
          return { text: 'Fixture turn complete.' };
        }
      }
      if (!request.tools.includes('github_read')) {
        return {
          tool: {
            name: 'capability_search',
            args: { query: 'github read pull request issue', max_results: 1 },
          },
        };
      }
      if (
        request.messages.some(
          (message) =>
            message.role === 'tool' && !String(message.content).includes('Selected for the next'),
        )
      ) {
        return { text: 'Fixture turn complete.' };
      }
      const params = /\b(PULL|ISSUE|OTHER|TICKET)-(\d+)\b/.exec(userText);
      if (!params) return { text: 'Missing test input.' };
      return {
        tool: {
          name: 'github_read',
          args: {
            repository: params[1] === 'OTHER' ? 'other-owner/other-repo' : repository,
            kind: params[1] === 'PULL' ? 'pull_request' : 'issue',
            number: Number(params[2]),
          },
        },
      };
    },
  });

  const run = async (args: string[], stdin?: string): Promise<Run> => {
    const result = await inst.muffin(args, stdin);
    expect(result.out + result.err).not.toContain(credential);
    return result;
  };
  const toolResult = () =>
    inst.db((db) =>
      db
        .prepare(
          "SELECT content, is_error, tier FROM turn_tool_calls WHERE tool = 'github_read' ORDER BY rowid DESC LIMIT 1",
        )
        .get(),
    );
  const turn = async (
    ask: string,
    fragment: string,
    isError = 0,
    answer = 'Fixture turn complete',
  ) => {
    const before = inst.provider.main().length;
    const result = await run(['run', '--timeout', '30', ask]);
    expect(result.code, result.out + result.err).toBe(0);
    expect(result.out).toContain(answer);
    const wire = inst.provider.main().slice(before);
    expect(wire.some((request) => request.tools.includes('github_read'))).toBe(true);
    expect(wire.at(-1)?.transcript).toContain(fragment);
    expect(toolResult()).toMatchObject({
      content: expect.stringContaining(fragment),
      is_error: isError,
    });
  };

  const telegram = await startFakeTelegram();
  const owner = { id: 424242, name: 'Synthetic owner' };
  try {
    expect((await run(['github', 'status'])).out).toContain('not connected');
    const missing = await run(['github', 'connect', repository]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('egress policy');
    expect(requests).toEqual([]);
    const egressFile = join(inst.home, 'rot', 'egress.json');
    writeFileSync(egressFile, JSON.stringify({ schemaVersion: 1, allow: ['api.github.com'] }));
    const unprovisioned = await run(['github', 'connect', repository]);
    expect(unprovisioned.code).toBe(1);
    expect(unprovisioned.err).toContain('credential is missing');
    expect(requests).toEqual([]);
    expect((await run(['secret', 'set', 'github_read_token'], credential)).code).toBe(0);
    expect((await run(['github', 'connect', repository.toUpperCase()])).out).toContain(
      'Repository access verified',
    );
    expect((await run(['github', 'status', '--verify'])).out).toContain(repository);
    const tokenPath = join(inst.xdg, 'muffin', 'secrets', 'github_read_token');
    holdMetadata = true;
    const pendingCheck = run(['github', 'status', '--verify']);
    try {
      await until(() => releaseMetadata !== undefined);
      writeFileSync(tokenPath, 'replacement-synthetic-credential');
      resumeMetadata();
      const stale = await pendingCheck;
      expect(stale.code).toBe(1);
      expect(stale.err).toContain('credential');
      expect(stale.out).not.toContain('verified');
    } finally {
      resumeMetadata();
      writeFileSync(tokenPath, credential);
    }
    const doctor = await run(['doctor']);
    expect(doctor.out).toContain('GitHub read configured');
    expect(doctor.out).not.toContain(repository);
    expect((await run(['model', 'embed', 'off'])).code).toBe(0);

    expect((await run(['secret', 'set', 'telegram_token'], '123:fixture-only')).code).toBe(0);
    const enabled = await run([
      'surface',
      'enable',
      'telegram',
      '--api-base',
      telegram.url,
      '--owner',
      String(owner.id),
    ]);
    expect(enabled.code, enabled.err).toBe(0);
    const gateway = await inst.gateway();
    try {
      await gateway.waitFor(/muffin gateway/);
      const before = inst.provider.main().length;
      await turn('Examine TICKET-11', 'Synthetic issue body.');
      const discovery = inst.provider.main().slice(before);
      expect(discovery[0]?.tools).not.toContain('github_read');
      expect(discovery[1]?.tools).toContain('github_read');
      expect(toolResult()).toMatchObject({ tier: 3 });
      telegram.deliver(privateMessage(owner, 'Read GitHub ISSUE-11 from my allowed repository.'));
      await until(() =>
        telegram
          .sent()
          .some((message) => JSON.stringify(message.payload).includes('Fixture turn complete')),
      );
      expect(toolResult()).toMatchObject({
        content: expect.stringContaining('Synthetic issue body.'),
      });
      expect(JSON.stringify(telegram.sent())).not.toContain(credential);
      await turn('Read GitHub PULL-21', 'Fixture CI');
      expect(toolResult()).toMatchObject({ content: expect.stringContaining('Fixture legacy') });
      await turn('Read GitHub PULL-22', 'GitHub denied this read');
      expect(toolResult()).toMatchObject({
        content: expect.stringContaining('"commit_status":{"state":"pending","total":1'),
      });
      const beforeEmptyHead = requests.length;
      await turn('What is the CI status of PULL-23?', emptyHeadScope, 0, emptyHeadScope);
      expect(toolResult()).toMatchObject({
        content: expect.stringContaining(
          '"checks":{"total":0,"shown":[]},"commit_status":{"state":null,"total":0,"shown":[]}',
        ),
      });
      expect(
        requests
          .slice(beforeEmptyHead)
          .filter((path) => path.includes('/commits/'))
          .sort(),
      ).toEqual([
        `GET ${repoPath}/commits/${emptyHead}/check-runs`,
        `GET ${repoPath}/commits/${emptyHead}/status`,
      ]);
      await turn('Read GitHub ISSUE-12', 'GitHub denied this read', 1);
      await turn('Read GitHub ISSUE-13', 'GitHub is unavailable', 1);
      await turn('Read GitHub ISSUE-14', 'outside the GitHub read grant', 1);
      repoId = 42;
      expect(JSON.stringify(inst.provider.requests)).not.toContain(
        'Replacement repository content',
      );
      await turn('Read GitHub ISSUE-15', 'GitHub rejected it', 1);
      const count = requests.length;
      await turn('Read GitHub OTHER-11', 'outside the GitHub read grant', 1);
      expect(requests).toHaveLength(count);
      writeFileSync(egressFile, JSON.stringify({ schemaVersion: 1, allow: [] }));
      await turn('Read GitHub ISSUE-11', 'disabled by the Muffin egress policy', 1);
      expect(requests).toHaveLength(count);
      writeFileSync(egressFile, JSON.stringify({ schemaVersion: 1, allow: ['api.github.com'] }));
      const reading = run(['run', '--timeout', '30', 'Read GitHub ISSUE-16']);
      try {
        await until(() => releaseIssueRead !== undefined);
        expect((await run(['github', 'disconnect'])).out).toContain('disconnected');
      } finally {
        releaseIssueRead?.();
      }
      const readAfterDisconnect = await reading;
      expect(readAfterDisconnect.code, readAfterDisconnect.err).toBe(0);
      expect(toolResult()).toMatchObject({
        content: expect.stringContaining('GitHub is not connected'),
        is_error: 1,
      });
      expect(JSON.stringify(inst.provider.requests)).not.toContain('Fixture pending read body.');
      await turn('Read GitHub ISSUE-11', 'GitHub is not connected', 1);
      expect(requests.slice(count)).toEqual([`GET ${repoPath}`, `GET ${repoPath}/issues/16`]);
      const verify = await run(['github', 'status', '--verify']);
      expect(verify.code).toBe(1);
      expect(verify.err).toContain('not connected');
      holdMetadata = true;
      const connecting = run(['github', 'connect', repository]);
      try {
        await until(() => releaseMetadata !== undefined);
        expect((await run(['github', 'disconnect'])).code).toBe(0);
      } finally {
        resumeMetadata();
      }
      const superseded = await connecting;
      expect(superseded.code).toBe(1);
      expect(superseded.err).toContain('Another GitHub connection command changed this Home');
      expect((await run(['github', 'status'])).out).toContain('not connected');
      expect(requests.every((path) => path.startsWith(`GET ${repoPath}`))).toBe(true);
      expect(requests).not.toContain('GET /redirect-target');
      expect(gateway.stderr() + gateway.stdout()).not.toContain(credential);
      expect(JSON.stringify(inst.provider.requests)).not.toContain(credential);
      const records = inst.db((db) =>
        db.prepare("SELECT * FROM turn_tool_calls WHERE tool LIKE '%github%'").all(),
      );
      expect(JSON.stringify(records)).not.toContain(credential);
      expect(JSON.stringify(records)).not.toContain('Raw service exception');
      const traces = join(inst.home, 'traces');
      for (const file of readdirSync(traces)) {
        const log = readFileSync(join(traces, file), 'utf8');
        expect(log).not.toContain(credential);
        expect(log).not.toContain('Raw service exception');
      }
    } finally {
      await gateway.stop();
    }
  } finally {
    await inst.cleanup();
    await telegram.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 90_000);
