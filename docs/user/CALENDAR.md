# Today's calendar agenda

On a personal Mac, Muffin can open Google consent in your browser and renew
its authorization when you ask for today's agenda. Muffin reads one explicitly
selected calendar. Google’s `calendar.events.owned.readonly` scope permits
reading events on calendars owned by the consenting account. Muffin limits
each read to the local selection. [Google Calendar scopes](https://developers.google.com/workspace/calendar/api/auth)

## Set up an owner-provided Desktop client

Enable the Google Calendar API in your own Google Cloud project, configure
its OAuth consent audience, and obtain the **Desktop app** client JSON.
Google may require test-user setup, Workspace administrator approval or app
verification. An External project in Testing normally issues Calendar refresh
tokens that expire after seven days. [Google Desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app) · [Google token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)

On the machine running Muffin, store the downloaded client config with
`muffin secret set google_calendar_desktop_client < /path/to/client.json`.
Add `oauth2.googleapis.com` and `www.googleapis.com` to the Home’s existing
`rot/egress.json` allowlist. Select the exact ID and IANA time zone shown in
the calendar's settings, then confirm browser consent.

```sh
muffin calendar select CALENDAR_ID --timezone Europe/Rome
muffin calendar connect
muffin calendar status
```

Use a browser on the same machine. The callback listens on a temporary
IPv4 loopback port. A browser on your laptop does not reach the callback of
a Muffin CLI running on a headless VPS over SSH. This slice targets the
desktop and does not expose a remote callback. The provider owns sign-in,
the account picker and consent.

## Read, renew and disconnect

Ask Muffin for today's agenda in a private owner turn. The result covers the
calendar’s civil day, including all-day events and overlaps, and carries
event sources and an observation time. Pagination or unusable entries is
reported as partial. The model has no calendar, date or filter arguments.

Status is local. Run `muffin calendar status --verify` to check the selected
calendar’s role and time zone with Google. The check requests no event fields.
It may renew the saved access token, just like an agenda read.

A saved Google authorization is bound to the selected
calendar and the installed Desktop client. The agenda checks access at Google
and attempts renewal when the stored access token is close to expiry. If
Google rejects renewal because the grant is invalid, reconnect in the
browser. Selecting a calendar again clears the local OAuth session.

`muffin calendar disconnect` removes the local selection and the saved
OAuth session. A refresh or exchange already sent may complete at Google.
Muffin checks its local authorization before accepting the result. To
withdraw the provider grant too, revoke it in your Google account settings.

The older operator setup with a dedicated `google_calendar_read_token`
remains available for a selected calendar without a saved OAuth session.
The browser flow stores the renewable session in the current Home’s
existing private secret directory.

Loopback testing exercises the compiled CLI, a synthetic consent browser,
token renewal and the compiled agenda gateway. Actual Google setup and
browser consent are documented for a later owner-authorized verification.
