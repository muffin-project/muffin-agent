import {
  disconnectGmail,
  gmailAddress,
  loadGmailGrant,
  selectGmailAccount,
} from '../core/gmail/grant.js';
import { gmailMetadataStatus, verifyGmailProfile } from '../core/gmail/metadata.js';

export const GMAIL_USAGE = `usage:
  muffin gmail select EMAIL
  muffin gmail status [--verify]     verify the selected profile without listing mail
  muffin gmail disconnect

Select the exact address of the authorized Gmail account. Google consent and
credential provisioning are manual. Use a gmail.metadata access token with
muffin secret set gmail_metadata_token. Allow gmail.googleapis.com in the
Home’s egress policy.
`;

export async function cmdGmail(home: string, args: string[]): Promise<number> {
  const [command, address] = args;
  if (args.length === 2 && command === 'status' && args[1] === '--verify') {
    const result = await verifyGmailProfile(home);
    if (!result.ok) {
      process.stderr.write(result.message + '\n');
      return 1;
    }
    process.stdout.write(result.content + '\n');
    return 0;
  }
  if (args.length === 0 || (command === 'status' && args.length === 1)) {
    process.stdout.write(`${gmailMetadataStatus(home).detail}\n`);
    try {
      const grant = loadGmailGrant(home);
      if (grant) process.stdout.write(`Selected Gmail account ${grant.account}\n`);
    } catch {
      // The status diagnostic already reports an unreadable grant.
    }
    return 0;
  }
  try {
    if (command === 'select' && args.length === 2) {
      const parsed = gmailAddress.safeParse(address);
      if (!parsed.success) {
        process.stderr.write('Provide the explicit email address of the Gmail account.\n');
        return 78;
      }
      selectGmailAccount(home, parsed.data);
      process.stdout.write('Gmail account selected locally. Access is checked on read.\n');
      return 0;
    }
    if (command === 'disconnect' && args.length === 1) {
      disconnectGmail(home);
      process.stdout.write(
        'Gmail metadata disconnected from this Muffin Home. Revoke provider access at Google.\n',
      );
      return 0;
    }
  } catch {
    process.stderr.write('Could not update the local Gmail account selection.\n');
    return 1;
  }
  process.stderr.write(GMAIL_USAGE);
  return 78;
}
