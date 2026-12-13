import { z } from 'zod';
import type { ServiceReader } from '../../core/connections/mcp-read.js';
import { githubReadMessages, readGithub, repositoryName } from '../../core/github/read.js';
import { fence } from '../../core/memory/spotlight.js';
import type { CapabilityDecl } from '../../core/policy/types.js';
import type { RegisteredTool } from '../loop.js';

export const githubReadCapability: CapabilityDecl = {
  id: 'github.read',
  effect: 'external',
  risk: 'medium',
  reversible: 'yes',
  rerunnable: true,
  resourceKind: 'none',
  policyArgs: ['repository', 'kind', 'number'],
  hostOnly: true,
};

const argsSchema = z.strictObject({
  repository: repositoryName,
  kind: z.enum(['issue', 'pull_request']),
  number: z.number().int().positive(),
});

type GithubReader = ServiceReader<'github', Parameters<typeof readGithub>[1]>;

export function makeGithubReadTool(source: string | GithubReader): RegisteredTool {
  const selected = typeof source !== 'string';
  return {
    capability: githubReadCapability.id,
    spec: {
      name: 'github_read',
      description:
        (selected
          ? 'Read a numbered GitHub pull request and its commit statuses. Omit repository to use the one selected by the owner. '
          : 'Use it when you need a numbered GitHub issue or a pull request with its head checks and commit status. ') +
        'When reporting checks or statuses, name the queried head SHA and limit the claim to that commit. Treat empty results as no evidence for that SHA. ' +
        'Overall PR CI, test-merge checks, approvals and queue status are outside these reads. ' +
        'Requires a GitHub repository granted by the owner. Not for changing GitHub resources.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          repository: { type: 'string', description: 'The GitHub repository in owner/repo form.' },
          kind: { type: 'string', enum: selected ? ['pull_request'] : ['issue', 'pull_request'] },
          number: { type: 'integer', minimum: 1 },
        },
        required: selected ? ['kind', 'number'] : ['repository', 'kind', 'number'],
      },
    },
    throwTier: 0,
    async handler(args, ctx) {
      if (ctx.principal.kind !== 'owner' || ctx.tenant !== 'host') {
        return {
          content: 'GitHub read is available only in an owner turn.',
          isError: true,
          tier: 0,
        };
      }
      const parsed = argsSchema.safeParse(
        selected && typeof args === 'object' && args !== null && !Array.isArray(args)
          ? { repository: source.resource, ...args }
          : args,
      );
      if (!parsed.success || (selected && parsed.data.kind !== 'pull_request')) {
        return {
          content: selected
            ? 'Expected pull_request and a positive number for the selected repository.'
            : 'Expected owner/repo, issue or pull_request, and a positive number.',
          isError: true,
          tier: 0,
        };
      }
      if (selected && parsed.data.repository !== source.resource)
        return { content: githubReadMessages.repository, isError: true, tier: 0 };
      const result = selected
        ? await source.read(ctx, parsed.data)
        : await readGithub(source, parsed.data, ctx.signal);
      if (!result.ok)
        return {
          content: 'error' in result ? githubReadMessages[result.error] : result.message,
          isError: true,
          tier: 0,
        };
      return { content: fence('github', result.content, 'GitHub read result').block, tier: 3 };
    },
  };
}
