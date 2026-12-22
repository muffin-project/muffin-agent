# Gmail metadata

In a private owner turn, ask Muffin for a sample of Gmail sender addresses and
declared dates. Muffin reads one page of up to five messages from one selected
account. The result includes Gmail message IDs for reference, the dates declared
in the messages, and an indication if the sample is partial or more messages
are available. The From and Date headers are sender-provided and can be absent or unverified.

## Manual setup

Keep Google consent and the local Muffin selection separate. An OAuth client
authorized to use the Gmail API must obtain a short-lived access token for the
selected account with only `https://www.googleapis.com/auth/gmail.metadata`.
Google classifies this as a restricted scope. It covers labels and headers,
and excludes message bodies and attachments. Google’s text query parameter
(`q`) is unavailable with this scope. The page limit and field selection are
local restrictions on the adapter’s requests and results. [Google’s scope
table](https://developers.google.com/workspace/gmail/api/auth/scopes) and
[message listing reference](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list).

On an installation authorized for this use, the operator adds
`gmail.googleapis.com` to the existing `allow` array in the Home’s
`rot/egress.json`, stores the dedicated access token with
`muffin secret set gmail_metadata_token` through its hidden input, and runs
`muffin gmail select EMAIL` with the mailbox’s primary email address. Use
`muffin gmail status` to inspect the local selection, egress configuration
and credential presence offline. Run `muffin gmail status --verify` to
check the primary address at Google without listing mail. The check cannot
prove permission to read individual messages. The first profile request on each read
verifies that the credential represents the selected account before asking
for any message metadata.

Google sign-in, consent, issuance, token refresh and provider-side revocation
are manual. `muffin gmail disconnect` removes local authorization and stops
using the stored token for subsequent reads. The adapter discards in-flight
results if it observes the removal before returning them. The command has no
effect on Google consent
or results from earlier turns. Revoke access in Google and remove the token
from its secret store to retire the credential as well.

The loopback verification uses a synthetic mailbox and a dummy bearer.
It exercises the compiled owner CLI and gateway. It does not establish
provider OAuth, scope issuance or production connectivity.
