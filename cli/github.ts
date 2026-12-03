import {
  connectGithubRead,
  disconnectGithubRead,
  githubReadMessages,
  githubReadStatus,
  repositoryName,
  verifyGithubRead,
} from '../core/github/read.js';

export const GITHUB_USAGE = `usage:
  muffin github connect OWNER/REPO   verify and grant a single repository for reads
  muffin github status [--verify]   inspect the local setup or verify repository access
  muffin github disconnect          remove the local repository grant

In GitHub, select and verify a fine-grained credential for OWNER/REPO only, with read-only permissions.
Store it with muffin secret set github_read_token, then grant repository access locally with connect.
The GitHub API must be allowed by the Home's egress policy.
`;

export async function cmdGithub(home: string, args: string[]): Promise<number> {
  const [command, repository] = args;
  if ((args.length === 0 || args.length === 1) && (command === undefined || command === 'status')) {
    process.stdout.write(`${githubReadStatus(home, true).detail}\n`);
    return 0;
  }
  if (command === 'status' && args.length === 2 && repository === '--verify') {
    const result = await verifyGithubRead(home);
    if (!result.ok) {
      process.stderr.write(`${githubReadMessages[result.error]}\n`);
      return 1;
    }
    process.stdout.write(
      `GitHub repository access verified for ${result.repository}. Read permissions are checked per operation.\n`,
    );
    return 0;
  }
  if (command === 'connect' && args.length === 2) {
    const name = repositoryName.safeParse(repository);
    if (name.success) {
      const result = await connectGithubRead(home, name.data);
      if (!result.ok) {
        process.stderr.write(`${githubReadMessages[result.error]}\n`);
        return 1;
      }
      process.stdout.write(`GitHub read granted for ${name.data}. Repository access verified.\n`);
      return 0;
    }
  }
  if (command === 'disconnect' && args.length === 1) {
    try {
      disconnectGithubRead(home);
      process.stdout.write(
        'GitHub disconnected from this Muffin Home. Revoke the credential on GitHub to disable it at the provider.\n',
      );
      return 0;
    } catch {
      process.stderr.write('Could not remove the local GitHub read grant.\n');
      return 1;
    }
  }
  process.stderr.write(GITHUB_USAGE);
  return 78;
}
