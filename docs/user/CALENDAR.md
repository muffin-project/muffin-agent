# Today's calendar agenda

Muffin reads the events of your primary Google Calendar, in read-only mode,
when you ask for today's agenda in a private owner turn. Google's
`calendar.events.owned.readonly` scope permits reading events on calendars
owned by the consenting account; Muffin limits each read to the selected
calendar. [Google Calendar scopes](https://developers.google.com/workspace/calendar/api/auth)

## Connect in one tap

In the paired private Telegram chat, open `/connetti` and choose **Google
Calendar**. The card states what Muffin reads and the only two hosts the tap
allows: `www.googleapis.com` and `oauth2.googleapis.com`. Tap **Collega
Google Calendar**: Google's consent screen opens in the browser of the
computer running Muffin, you say yes there, and that is the whole setup.
Muffin then selects your primary calendar and its time zone automatically,
verifies access immediately without reading events, and sends a receipt in
chat: what it reads, since when, which hosts were allowed, how to
disconnect, and the Google revoke link.

Refusing, cancelling or letting the screen expire saves nothing and allows
no new host. If Google grants different permissions than the declared
read-only scope, Muffin refuses the whole grant and saves nothing. Every
failure arrives in chat with a **Riprova** button; no step asks for a
terminal, a code or a secret in chat.

**Honest prerequisite:** Muffin does not yet have its own registered,
Google-verified Desktop OAuth client, so on a fresh install the card
declares the connection blocked in one line instead of offering a button
that cannot open a real consent screen. The one-tap flow runs as soon as a
client exists — Muffin's shipped public client once registered and
verified, or an owner-provided Desktop client already saved on the host by
an operator (recovery below). Google treats Desktop clients as public
clients that cannot keep a secret; PKCE is the protection, and no client
value is ever collected in chat.

The consent screen appears on the computer running Muffin, not on the
phone: the callback listens on a temporary IPv4 loopback port on that host.
A browser on another machine does not reach it. The provider owns sign-in,
the account picker and consent.

## Read, renew and disconnect

Ask Muffin for today's agenda in a private owner turn. The result covers the
calendar's civil day, including all-day events and overlaps, and carries
event sources and an observation time. Pagination or unusable entries is
reported as partial. The model has no calendar, date or filter arguments.

Status on the card is local; **Verifica accesso** checks the selected
calendar's role and time zone with Google and requests no event fields. It
may renew the saved access token, just like an agenda read. A saved Google
authorization is bound to the selected calendar and the installed Desktop
client. If Google rejects renewal because the grant is invalid, reconnect
from the card.

Disconnect from the card (**Scollega da Muffin**, with confirmation and
receipt) or with `muffin calendar disconnect`: both remove the local
selection and the saved OAuth session. The two allowed hosts stay allowed
in the Home's network policy until you remove them yourself; disconnecting
does not narrow the network by surprise, and the receipt says so. To
withdraw the provider grant too, revoke it in your Google account settings.

The legacy static `google_calendar_read_token` setup is dead: a leftover
file with that name reads nothing and configures nothing. The OAuth session
from the consent screen is the only Calendar credential, stored in the
current Home's private secret directory.

## Operator recovery (terminal)

This path exists for operators and for installing an owner-provided Desktop
client; it is not the owner setup and does not appear on the card. Enable
the Google Calendar API in your own Google Cloud project, configure its
OAuth consent audience, and obtain the **Desktop app** client JSON. Google
may require test-user setup, Workspace administrator approval or app
verification. An External project in Testing normally issues Calendar
refresh tokens that expire after seven days.
[Google Desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app) ·
[Google token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)

On the machine running Muffin, store the downloaded client config with
`muffin secret set google_calendar_desktop_client < /path/to/client.json`.
Once that client is saved, the one-tap card can use it. The fully manual
variant also selects a calendar and allows the hosts by hand:

```sh
muffin calendar select CALENDAR_ID --timezone Europe/Rome
muffin calendar connect
muffin calendar status
```

Selecting a calendar again clears the local OAuth session. `primary` is
written only by the one-tap connect after consent; the terminal `select`
requires an explicit owned calendar ID.

Loopback testing exercises the compiled CLI, a synthetic consent browser,
token renewal and the compiled agenda gateway. The one-tap card is covered
by unit tests with a simulated consent; the live tap on a real install,
with a real Google screen and receipt, is the L3 check and is `NOT_RUN`
until the owner does it.
