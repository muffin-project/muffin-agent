import { z } from 'zod';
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

export function makeGithubReadTool(home: string): RegisteredTool {
  return {
    capability: githubReadCapability.id,
    spec: {
      name: 'github_read',
      description:
        'Use it when you need a numbered GitHub issue or a pull request with its head checks and commit status. ' +
        'When reporting checks or statuses, name the queried head SHA and limit the claim to that commit. Treat empty results as no evidence for that SHA. ' +
        'Overall PR CI, test-merge checks, approvals and queue status are outside these reads. ' +
        'Requires a GitHub repository granted by the owner. Not for changing GitHub resources.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          repository: { type: 'string', description: 'The GitHub repository in owner/repo form.' },
          kind: { type: 'string', enum: ['issue', 'pull_request'] },
          number: { type: 'integer', minimum: 1 },
        },
        required: ['repository', 'kind', 'number'],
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
      const parsed = argsSchema.safeParse(args);
      if (!parsed.success) {
        return {
          content: 'Expected owner/repo, issue or pull_request, and a positive number.',
          isError: true,
          tier: 0,
        };
      }
      const result = await readGithub(home, parsed.data, ctx.signal);
      if (!result.ok) return { content: githubReadMessages[result.error], isError: true, tier: 0 };
      return { content: fence('github', result.content, 'GitHub read result').block, tier: 3 };
    },
  };
}
