// Keep the production adapter, URL templates, headers and fetch redirect behavior.
// Only the test process maps the known API host to its loopback fixture.
const upstream = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === 'https://api.github.com') {
    return upstream(new URL(url.pathname + url.search, process.env.MUFFIN_GITHUB_FIXTURE), init);
  }
  if (url.hostname.startsWith('127.') || url.hostname === '[::1]') return upstream(input, init);
  throw new Error('Non-fixture network access');
};
