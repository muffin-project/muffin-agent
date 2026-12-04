# Browser consent for one Calendar agenda

CRITICAL. Remote dev verified at `8054b53ca90a8901529d8dd2b384f8b9c04dc9d3`.
This branch reuses the separate local agenda head `d332e607`. At that head
the private owner tool accepts a manually provisioned Google bearer and an
explicit calendar ID and time zone. The read adapter has no OAuth renewal.
Remote MCP and the write proposal are separate.

| Option | Official requirements and limits |
| --- | --- |
| GitHub CLI OAuth | The CLI requests broad repository permission in its OAuth login. That is unsuitable for a fine-grained repository read flow. [GitHub CLI login](https://cli.github.com/manual/gh_auth_login) |
| GitHub App device or web flow | Fine-grained permissions intersect the App installation and user access. An owner needs a registered App and a repository installation with the reviewed permissions. Device flow needs explicit enablement. [GitHub App user tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) |
| Gmail Desktop OAuth | The installed-app loopback avoids a hosted callback but Gmail metadata is classified as restricted. [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes) |
| Google Calendar Desktop OAuth | A Desktop client in the owner's project and the Calendar API, with consent on the same machine. Owned-events read-only is sufficient for the existing agenda endpoint and does not require installing an app on a repository. [Events list](https://developers.google.com/workspace/calendar/api/v3/reference/events/list) |
| Keep the manual bearer | Already supported. Its expiry forces periodic manual provisioning and therefore fails the connect-once goal. |

Use [Google Auth Library](https://github.com/googleapis/google-auth-library-nodejs)
for the authorization URL, PKCE, exchange and refresh. Reuse Muffin's browser
launcher, secret directory and SQLite mutex. Implement only the host-local
callback, consent UI, session authority, and agenda integration. Grant the
current concrete calendar in Muffin. Google’s scope is limited to events on
calendars owned by the authorizing account and may cover more than that one
calendar. The adapter only requests the locally selected calendar.

[Desktop authorization](https://developers.google.com/identity/protocols/oauth2/native-app)
supports a random loopback port. This fits a personal Mac where the browser
and CLI share the host. The connector offers no remote callback or paste-back
flow. Google requires owner-supplied Desktop client configuration and may
require consent verification, enablement by a Workspace admin, or test-user
setup. [External projects in Testing](https://developers.google.com/identity/protocols/oauth2#expiration)
have a seven-day refresh-token limit for these scopes.

The token exchange uses the shared pinned HTTPS transport for one fixed
hostname, with certificate verification, no redirect and no default proxy.
Native HTTP diagnostics that can dump malformed wire bytes are blocked for
the listener and credential-bearing requests. Form values enter the
request body after transport construction. A separate renewal lock covers
read, refresh and commit so token rotation can converge across processes.
Local selection and disconnect retain their short state lock.

The synthetic compiled proof must reject mismatched state, denied consent,
cancellation and scope drift. It must consume the authorization through the
existing agenda, refresh an expired access token, exercise concurrent token rotation, forbid private DNS answers, and suppress requests and
publication when local authorization is removed during a refresh or exchange.
The stub cannot verify Google registration, live consent, issuance or a real
Mac browser launch.
