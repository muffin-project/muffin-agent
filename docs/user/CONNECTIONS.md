# Service connections

In a private Telegram chat paired to your Muffin Home, open `/connetti`
(or `/connettori`). Choose a service to see, in plain words, whether it is
connected, what Muffin may read, the exact permissions to grant, and how to
disconnect it. You can also ask Muffin in natural language ("connetti
Gmail", "scollega Calendar") to open the card. Only you, from that private
chat, can connect, verify or disconnect; Muffin cannot do it alone, and the card
does not exist in groups or other chats. Use **Aggiorna stato** after
changing the setup.

On the computer running Muffin, use the same Home as the gateway.

```sh
muffin connections
muffin connections status --json
```

The menu and the overview read local configuration. They do not call a
service, renew a token or start an MCP server. The overview omits account
identifiers, repository and server names, credential values and paths.
Individual terminal commands can display your local selection.

| Local result | Meaning | Next step |
| --- | --- | --- |
| `disconnected` | No selection or approved server | Calendar: one tap on the card (or its blocked line). Others: follow the guided steps on the card. |
| `needs-consent` | A credential is missing or authorization needs renewal | Restore the dedicated credential or reconnect at the provider. |
| `failed` | The selection cannot be read or a required host is blocked | Check the named service and your Home’s egress policy. |
| `configured` | A local selection exists. Access is unverified. | Tap **Verifica accesso** on the card. Calendar may need to renew its token. |

The JSON field `online` is false because the overview is offline.
The command returns 1 for a problem with a configured connection, 0 when
none is detected and 78 for a usage error. An unused service is optional.

## Check access from Telegram

In the paired private chat, tap **Verifica accesso** on a configured GitHub,
Gmail or Calendar card. Only this tap performs an online check. It uses the
same selected repository, profile or calendar as the terminal check below.
Muffin replies in that chat with the outcome. A successful profile check does
not prove access to all messages. No mail or event fields are requested.
Calendar may refresh an existing token. The check cannot grant new access.

A check button works once on the latest card for that service, for up to five
minutes. Use **Aggiorna stato** for a fresh button after a restart, a change
of selection or an expired check. The response is a point-in-time result.
If consent is required, restore it at the provider on the computer running
Muffin. If verification fails, check the selection, network and permissions.
MCP checks start programs and are available only in the terminal.

## Connect and disconnect from Telegram

**Google Calendar connects in one tap** (see [CALENDAR.md](CALENDAR.md)):
the disconnected card states what Muffin reads and the exact hosts the tap
allows (`www.googleapis.com` and `oauth2.googleapis.com`), and **Collega
Google Calendar** opens Google's consent screen in the browser of the
computer running Muffin. Saying yes there is the whole setup: primary
calendar and time zone are selected automatically, access is verified
immediately, and a receipt arrives in chat. The tap widening egress to
exactly those declared hosts, after consent, is part of the declared
effect; refusal or cancellation widens nothing and saves nothing. The
connect button is one-time, bound to that private message, and expires
after five minutes, like verify and disconnect. Muffin does not yet have
its own registered, Google-verified Desktop client: until it does (or an
operator saves an owner-provided client on the host), the card declares
the connection blocked in one line and offers no button, rather than
faking a consent screen or asking for secrets in chat.

GitHub and Gmail still show guided steps and a button to the provider's
official page, with the one manual step stated: saving the credential on
the computer running Muffin and allowing the service host in that Home's
egress policy (`api.github.com` for GitHub, `gmail.googleapis.com` for
Gmail). Muffin has no registered GitHub App yet, and Google offers no
device flow for the Gmail metadata scope, so a full in-chat connection
for those would require pasting a secret into chat. That is never asked.

A configured GitHub, Gmail or Calendar card offers **Scollega da Muffin**:
one tap asks, a second explicit tap on the confirmation message disconnects
the local selection, and Muffin sends a receipt stating what was removed and
what was not. The provider credential stays valid until you revoke it, and
the local secret stays saved on the computer running Muffin until you remove
it there; the card links to the official revoke page (GitHub token settings,
Google account permissions). For Calendar the receipt also states that the
two allowed hosts stay allowed until you remove them: disconnecting does
not narrow the network by surprise. Disconnect buttons are one-time, bound
to that private message, and expire after five minutes. A configured MCP
card offers none of this: it only shows the local registration, and
checking, adding or removing a server happens on the computer, followed by
a gateway restart.

## Set up and check one service

Keep credentials and authorization codes out of chat and command arguments.
Use `muffin secret set` on the computer running Muffin. Confirm the scope
and selected account with the provider. Only allow the hosts you need.

- **GitHub.** Create a fine-grained read-only credential limited to one
  repository with access to issues and pull requests. Allow `api.github.com`
  in the Home’s `rot/egress.json`. Store the credential with
  `muffin secret set github_read_token`, then run
  `muffin github connect OWNER/REPO`. Use `muffin github status --verify`
  to check the selected repository. Each operation still checks permissions.
- **[Gmail](GMAIL.md).** Supply a dedicated metadata token and select the
  primary account address. `muffin gmail status --verify` compares the
  profile address without listing messages. Token renewal is manual.
- **[Google Calendar](CALENDAR.md).** Connect in one tap from the card;
  the terminal commands are operator recovery. `muffin calendar status
  --verify` checks the role and time zone without requesting event fields.
  The check may refresh the saved authorization.
- **MCP.** Run `muffin mcp --help` to register a trusted local program.
  Review the executable and the tool definitions before approval. Use
  `--env KEY=secret://name` for a credential reference. A missing reference
  affects the overview even when another server is configured.
  `muffin mcp list --verify` starts the approved programs and compares their
  tool definitions. This checks the definitions, not access to each upstream
  service.

Each check applies to that moment. If access fails later, check the selection
and permissions again. No overview grants additional access.

## Disconnect

From Telegram, use **Scollega da Muffin** on the service card (above). In
the terminal, run `muffin github disconnect`, `muffin gmail disconnect`,
`muffin calendar disconnect` or `muffin mcp remove NAME` in the same Home.
This removes the local selection or registration. Restart the gateway after
changing an MCP registration to unload the running program and refresh the
available tools. Withdraw provider consent and retire credentials separately. Disconnecting cannot recall an operation
already sent.
