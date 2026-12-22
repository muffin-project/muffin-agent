import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { request } from '@octokit/request';
import { z } from 'zod';
import { locateSecret, readSecret } from '../config/config.js';
import { acquireSqliteMutexSync } from '../lock/sqlite-mutex.js';
import { hostAllowed, loadEgress } from '../net/egress.js';
import { redactText } from '../tracing/redact.js';

const API = 'https://api.github.com';
const CREDENTIAL = 'secret://github_read_token';
const FILE = 'github-read.json';
const PAGE_SIZE = 20;

export const repositoryName = z
  .string()
  .regex(/^[a-z\d](?:[a-z\d-]{0,38})\/[a-z\d_.-]{1,100}$/i)
  .refine((value) => !/\/\.{1,2}$/.test(value))
  .transform((value) => value.toLowerCase());
const id = z.number().int().positive();
const grantSchema = z.object({ repository: repositoryName, repoId: id }).strict();
const stateSchema = z
  .object({
    schemaVersion: z.literal(1),
    revision: z.uuid(),
    grant: grantSchema.nullable(),
  })
  .strict();
type Grant = z.infer<typeof grantSchema> & { revision: string };
const repoSchema = z.object({ id, full_name: repositoryName });
const itemSchema = z.object({
  number: id,
  title: z.string(),
  state: z.enum(['open', 'closed']),
});
const issueSchema = itemSchema.extend({
  body: z.string().nullable(),
  repository_url: z.string(),
  pull_request: z.unknown().optional(),
});
const pullSchema = itemSchema.extend({
  draft: z.boolean(),
  merged: z.boolean(),
  base: z.object({ repo: z.object({ id }) }),
  head: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) }),
});
const checksSchema = z.object({
  total_count: z.number().int().nonnegative(),
  check_runs: z.array(
    z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable() }),
  ),
});
const statusesSchema = z.object({
  total_count: z.number().int().nonnegative(),
  state: z.string(),
  statuses: z.array(z.object({ context: z.string(), state: z.string() })),
});

export const githubReadMessages = {
  disconnected: 'GitHub is not connected in this Muffin Home.',
  invalid: 'The GitHub repository grant is unreadable.',
  changed: 'Another GitHub connection command changed this Home. Check the current status.',
  credential: 'The GitHub read credential is missing or GitHub rejected it.',
  egress: 'GitHub API access is disabled by the Muffin egress policy.',
  forbidden: 'GitHub denied this read. Check repository access and read permissions.',
  missing: 'GitHub could not find this resource or the credential cannot read it.',
  repository: 'This repository is outside the GitHub read grant or its identity changed.',
  response: 'GitHub returned an unexpected response.',
  unavailable: 'GitHub is unavailable for this read.',
  rate: 'GitHub rate limited this read.',
} as const;

type Failure = keyof typeof githubReadMessages;
class ReadError extends Error {
  constructor(readonly code: Failure) {
    super(githubReadMessages[code]);
  }
}

function errorCode(error: unknown): Failure {
  if (error instanceof ReadError) return error.code;
  if (error instanceof z.ZodError) return 'response';
  // Octokit wraps fetch failures. Never forward SDK errors, response headers or bodies.
  const sdkError = error as {
    status?: number;
    cause?: unknown;
    response?: { headers?: Record<string, string> };
  } | null;
  if (sdkError?.cause instanceof ReadError) return sdkError.cause.code;
  const status = sdkError?.status;
  if (status === 401) return 'credential';
  const headers = sdkError?.response?.headers;
  if (
    status === 429 ||
    (status === 403 &&
      (headers?.['x-ratelimit-remaining'] === '0' || headers?.['retry-after'] !== undefined))
  ) {
    return 'rate';
  }
  if (status === 403) return 'forbidden';
  if (status === 404) return 'missing';
  return 'unavailable';
}

function loadState(home: string): z.infer<typeof stateSchema> | null {
  let fd: number;
  try {
    fd = openSync(
      join(home, FILE),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ReadError('invalid');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024) throw new ReadError('invalid');
    return stateSchema.parse(JSON.parse(readFileSync(fd, 'utf8')));
  } catch {
    throw new ReadError('invalid');
  } finally {
    closeSync(fd);
  }
}

function requireGrant(home: string): Grant {
  const state = loadState(home);
  if (!state?.grant) throw new ReadError('disconnected');
  return { ...state.grant, revision: state.revision };
}

export function githubGrantRevision(home: string): string | null {
  const state = loadState(home);
  return state?.grant ? state.revision : null;
}

function requireEgress(home: string): void {
  try {
    if (hostAllowed(new URL(API).hostname, loadEgress(home))) return;
  } catch {
    // Missing and invalid policy both fail closed.
  }
  throw new ReadError('egress');
}

export function githubReadStatus(
  home: string,
  showRepository = false,
):
  | { state: 'configured'; detail: string; blocked: false; repository: string }
  | { state: Failure; detail: string; blocked: boolean } {
  try {
    const grant = requireGrant(home);
    requireEgress(home);
    if (!locateSecret(CREDENTIAL, home)) throw new ReadError('credential');
    return {
      state: 'configured',
      repository: grant.repository,
      detail: `GitHub read configured${showRepository ? ` for ${grant.repository}` : ''}. Run muffin github status --verify to check access.`,
      blocked: false,
    };
  } catch (error) {
    const code = errorCode(error);
    return { state: code, detail: githubReadMessages[code], blocked: code !== 'disconnected' };
  }
}

/** The only sink for the dedicated credential. The model never supplies a URL or header. */
function adapter(home: string, grant?: Grant, signal?: AbortSignal) {
  requireEgress(home);
  const credential = () => {
    try {
      const value = readSecret(CREDENTIAL, home);
      if (!value || /\s/.test(value)) throw new ReadError('credential');
      return value;
    } catch {
      throw new ReadError('credential');
    }
  };
  const token = credential();
  const deadline = AbortSignal.timeout(15_000);
  const scopedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const checkGrant = () => {
    if (grant && requireGrant(home).revision !== grant.revision) throw new ReadError('repository');
    requireEgress(home);
    if (credential() !== token) throw new ReadError('credential');
  };
  const client = request.defaults({
    baseUrl: API,
    headers: { authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
    request: {
      signal: scopedSignal,
      log: { warn() {} },
      fetch: (url: string | URL | Request, options?: RequestInit) => {
        checkGrant();
        if (new URL(String(url)).origin !== API || options?.method !== 'GET') {
          throw new ReadError('repository');
        }
        return fetch(url, { ...options, redirect: 'error' });
      },
    },
  });

  return {
    client,
    checkGrant,
    clean(value: string, max: number) {
      return redactText(value.replaceAll(token, '[redacted]')).slice(0, max);
    },
  };
}

function coordinates(repository: string) {
  const slash = repository.indexOf('/');
  return { owner: repository.slice(0, slash), repo: repository.slice(slash + 1) };
}

async function verifyRepo(
  client: ReturnType<typeof adapter>['client'],
  repository: string,
  expectedId?: number,
) {
  const { data } = await client('GET /repos/{owner}/{repo}', coordinates(repository));
  const details = repoSchema.parse(data);
  if (details.full_name !== repository || (expectedId !== undefined && details.id !== expectedId)) {
    throw new ReadError('repository');
  }
  return details.id;
}

function storeGrant(
  home: string,
  grant: z.infer<typeof grantSchema> | null,
  previous?: string | null,
  stillCurrent?: () => boolean,
): void {
  const unlock = acquireSqliteMutexSync(
    join(home, '.github-read-lock.sqlite'),
    githubReadMessages.changed,
    3_000,
  );
  try {
    if (stillCurrent && !stillCurrent()) throw new ReadError('changed');
    // The disconnect tombstone invalidates an in-flight connect even on a
    // previously disconnected Home. Hold the mutex across compare and replace.
    if (previous !== undefined && (loadState(home)?.revision ?? null) !== previous) {
      throw new ReadError('changed');
    }
    const revision = randomUUID();
    const temporary = join(home, `.${FILE}.${revision}`);
    try {
      writeFileSync(temporary, JSON.stringify({ schemaVersion: 1, revision, grant }), {
        mode: 0o600,
        flag: 'wx',
      });
      renameSync(temporary, join(home, FILE));
    } finally {
      rmSync(temporary, { force: true });
    }
  } finally {
    unlock();
  }
}

type ReadConnectionResult = { ok: true } | { ok: false; error: Failure };
type VerifiedConsent = {
  repositoryId: number;
  signal: AbortSignal;
  stillCurrent(): boolean;
};

/** Capture the grant revision when the owner starts consent, before waiting for the browser. */
export function prepareGithubReadGrant(home: string, repository: string) {
  const canonical = repositoryName.parse(repository);
  const previous = loadState(home)?.revision ?? null;
  const isCurrent = () => (loadState(home)?.revision ?? null) === previous;
  const connect = async (consent?: VerifiedConsent): Promise<ReadConnectionResult> => {
    try {
      if (!isCurrent() || (consent && !consent.stillCurrent())) throw new ReadError('changed');
      const { client, checkGrant } = adapter(home, undefined, consent?.signal);
      const repoId = await verifyRepo(client, canonical, consent?.repositoryId);
      checkGrant();
      storeGrant(home, { repository: canonical, repoId }, previous, consent?.stillCurrent);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: errorCode(error) };
    }
  };
  return { isCurrent, connect };
}

export async function connectGithubRead(
  home: string,
  repository: string,
): Promise<ReadConnectionResult> {
  try {
    return await prepareGithubReadGrant(home, repository).connect();
  } catch (error) {
    return { ok: false, error: errorCode(error) };
  }
}

export async function verifyGithubRead(
  home: string,
  signal?: AbortSignal,
  expectedRevision?: string,
): Promise<{ ok: true; repository: string } | { ok: false; error: Failure }> {
  try {
    const grant = requireGrant(home);
    if (expectedRevision !== undefined && grant.revision !== expectedRevision)
      return { ok: false, error: 'changed' };
    const { client, checkGrant } = adapter(home, grant, signal);
    await verifyRepo(client, grant.repository, grant.repoId);
    checkGrant();
    return { ok: true, repository: grant.repository };
  } catch (error) {
    return { ok: false, error: errorCode(error) };
  }
}

export function disconnectGithubRead(home: string): void {
  storeGrant(home, null);
}

type Clean = (value: string, max: number) => string;

function projectChecks(result: PromiseSettledResult<{ data: unknown }>, clean: Clean) {
  if (result.status === 'rejected') return { error: githubReadMessages[errorCode(result.reason)] };
  const parsed = checksSchema.safeParse(result.value.data);
  if (!parsed.success) return { error: githubReadMessages.response };
  const checks = parsed.data;
  return {
    total: checks.total_count,
    shown: checks.check_runs.slice(0, PAGE_SIZE).map((check) => ({
      name: clean(check.name, 200),
      status: clean(check.status, 50),
      conclusion: check.conclusion === null ? null : clean(check.conclusion, 50),
    })),
  };
}

function projectStatuses(result: PromiseSettledResult<{ data: unknown }>, clean: Clean) {
  if (result.status === 'rejected') return { error: githubReadMessages[errorCode(result.reason)] };
  const parsed = statusesSchema.safeParse(result.value.data);
  if (!parsed.success) return { error: githubReadMessages.response };
  const statuses = parsed.data;
  return {
    // GitHub returns pending for an empty set of commit statuses.
    state: statuses.total_count === 0 ? null : clean(statuses.state, 50),
    total: statuses.total_count,
    shown: statuses.statuses.slice(0, PAGE_SIZE).map((status) => ({
      context: clean(status.context, 200),
      state: clean(status.state, 50),
    })),
  };
}

export async function readGithub(
  home: string,
  input: { repository: string; kind: 'issue' | 'pull_request'; number: number },
  signal?: AbortSignal,
): Promise<{ ok: true; content: string } | { ok: false; error: Failure }> {
  try {
    const grant = requireGrant(home);
    if (repositoryName.parse(input.repository) !== grant.repository)
      throw new ReadError('repository');
    const number = id.parse(input.number);
    const { client, clean, checkGrant } = adapter(home, grant, signal);
    await verifyRepo(client, grant.repository, grant.repoId);
    const params = coordinates(grant.repository);
    const web = `https://github.com/${grant.repository}`;
    let content: Record<string, unknown>;
    if (input.kind === 'issue') {
      const { data } = await client('GET /repos/{owner}/{repo}/issues/{issue_number}', {
        ...params,
        issue_number: number,
      });
      const issue = issueSchema.parse(data);
      if (
        issue.number !== number ||
        issue.repository_url.toLowerCase() !== `${API}/repos/${grant.repository}`
      ) {
        throw new ReadError('response');
      }
      if (issue.pull_request !== undefined) throw new ReadError('missing');
      content = {
        source: `${web}/issues/${number}`,
        title: clean(issue.title, 300),
        state: issue.state,
        body: clean(issue.body ?? '', 5000),
      };
    } else {
      const { data } = await client('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        ...params,
        pull_number: number,
      });
      const pull = pullSchema.parse(data);
      if (pull.number !== number || pull.base.repo.id !== grant.repoId)
        throw new ReadError('response');
      const ref = { ...params, ref: pull.head.sha, per_page: PAGE_SIZE };
      const [checkResult, statusResult] = await Promise.allSettled([
        client('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', ref),
        client('GET /repos/{owner}/{repo}/commits/{ref}/status', ref),
      ]);
      content = {
        source: `${web}/pull/${number}`,
        title: clean(pull.title, 300),
        state: pull.merged ? 'merged' : pull.state,
        draft: pull.draft,
        head: pull.head.sha,
        ci_scope: `Check runs and commit statuses are for PR head ${pull.head.sha} only. Overall PR CI is undetermined by these reads.`,
        checks: projectChecks(checkResult, clean),
        commit_status: projectStatuses(statusResult, clean),
      };
    }
    // The published REST endpoints address a repo by its owner and name.
    // Recheck the saved ID before any of the fetched evidence leaves the sink.
    await verifyRepo(client, grant.repository, grant.repoId);
    checkGrant();
    return { ok: true, content: JSON.stringify(content) };
  } catch (error) {
    return { ok: false, error: errorCode(error) };
  }
}
