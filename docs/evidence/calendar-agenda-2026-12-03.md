# One calendar agenda for #872

Remote `dev` and the starting worktree matched
`8054b53ca90a8901529d8dd2b384f8b9c04dc9d3`. The runtime had local schedules and
IANA timezone validation, but no provider agenda. No open PR owned this
calendar read. This is a CRITICAL slice because the runtime crosses a credential
and private-data boundary. The GitHub read branch is independent.

| Option | What settles the choice |
| --- | --- |
| Google Calendar REST `events.list` | One documented GET on an explicitly identified calendar returns recurring instances, date ranges and source links. Muffin's existing DNS-pinned HTTPS transport can keep the credential at the fixed origin and reject redirects. The generated Google client also supports this call, but its auth and transport layers add no needed capability to this single-operation adapter. |
| CalDAV | Google's supported CalDAV path still needs OAuth. General CalDAV needs a chosen server and correct handling of REPORT/XML/iCalendar, including recurring components and timezone interpretation. No existing Muffin consumer owns those details. |
| Google Calendar MCP | Google provides an official MCP service. Muffin's current stdio bridge cannot connect to the remote service, and its generic catalog cannot enforce this local single-calendar grant. Remote transport and OAuth belong to #673. |

Use Google's REST contract and its events read-only authorization. The
operator stages a dedicated access credential outside the conversation and
selects one real calendar ID and its IANA timezone. The local capability
cannot list calendars or change that selection. A Google event-read grant
may cover more calendars at the provider, so Muffin enforces the narrower
resource at dispatch. The owner supplies an access credential manually for
this slice. Owner consent, renewal and provider revocation need real
verification later.

Google's time filters select events overlapping the interval. For all-day
events Google uses the calendar timezone for these filters. Use the selected
calendar's own IANA timezone and check the timezone in the response.
Calendar boundaries are civil midnights, including skipped or repeated
hours. The fixture must demonstrate short and long DST days, exact day
boundaries, all-day date ranges, a partial page, provider refusal and
revocation while a read is in flight. The tool projects only the agenda,
source references and observation time into tier-3 evidence.

**Event creation remains open.** The current tool approval API can bind a
scope, but this slice has no calendar write operation with a reviewed
approval card, deterministic provider event identity and recovery from a
lost response. The next slice should bind an owner approval to the selected
calendar revision and the exact title, start, end and timezone. Persist a
stable request/event ID before the one insert. Allow a payload with no
attendees or conference and with default reminders disabled. Set
`sendUpdates=none` and read the event by its stable ID after success, a
conflict or a lost response. Report unresolved state
if read-back cannot establish the outcome. Prove one stored event through a
timeout/restart and rejection of stale approvals on loopback before any live
test. Keep that credential and write policy separate from the read grant.

- [Google Calendar events.list](https://developers.google.com/workspace/calendar/api/v3/reference/events/list)
- [Google calendar and all-day semantics](https://developers.google.com/workspace/calendar/api/concepts/events-calendars)
- [Google Calendar authorization scopes](https://developers.google.com/workspace/calendar/api/auth)
- [Google CalDAV](https://developers.google.com/workspace/calendar/caldav/v2/guide)
- [Google Calendar client](https://googleapis.dev/nodejs/googleapis/latest/calendar/)
- [Google Calendar events.insert](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert)
