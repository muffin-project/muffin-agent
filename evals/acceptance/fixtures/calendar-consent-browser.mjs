const authorize = new URL(process.argv[2]);
if (
  authorize.origin !== 'https://accounts.google.com' ||
  authorize.pathname !== '/o/oauth2/v2/auth'
) {
  process.exit(1);
}
const fixture = new URL(process.env.MUFFIN_CALENDAR_OAUTH_FIXTURE);
const instructions = await fetch(new URL('/authorize', fixture), {
  method: 'POST',
  body: authorize.searchParams,
}).then((response) => response.json());
if (instructions === null) process.exit(0);
const callback = new URL(authorize.searchParams.get('redirect_uri'));
if (callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || !callback.port) {
  process.exit(1);
}
callback.search = new URLSearchParams(instructions).toString();
const response = await fetch(callback, { redirect: 'error', signal: AbortSignal.timeout(3_000) });
await response.body?.cancel();
await fetch(new URL('/callback-status', fixture), {
  method: 'POST',
  body: String(response.status),
});
