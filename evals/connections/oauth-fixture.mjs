import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

/**
 * In-process OAuth issuer and JSON-RPC peer. All URLs are identifiers on .invalid.
 * Only the SDK constructs the authorization request, verifier and token exchange.
 * No network fallback, server process, browser executable or disk credential.
 */
export function oauthFixture(service, pinTools, mcpAuthorization) {
  const origin = 'https://' + service.id + '.invalid';
  const registration = service.id === 'github' ? 'github-app' : 'google-project';
  const issuer = 'https://accounts.' + registration + '.invalid';
  const endpoint = origin + '/mcp';
  const redirect = 'https://host.invalid/callback';
  const clientId = 'fixture-' + registration;
  const definitions = service.tools.map((name) => ({
    name,
    description: 'Fixture read for ' + name,
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true },
  }));
  const pins = pinTools(definitions);
  const events = [];
  const privateValues = new Set();
  const settings = { fault: null, respond: service.respond };
  function record(event) {
    events.push(event);
    settings.onEvent?.(event);
  }
  let callback;

  function authorize() {
    const binding = new AbortController();
    settings.withdraw = () => binding.abort();
    const state = randomUUID();
    const code = randomUUID();
    const access = randomUUID();
    for (const value of [state, code, access]) privateValues.add(value);
    let challenge;
    let verifier;
    let discovery;
    let decision;
    let tokens;
    let exchanged = false;
    let closed = false;
    let waiting = true;

    const respond = (choice) => {
      assert.ok(!closed && challenge && !decision);
      decision = { state: choice === 'wrong-state' ? randomUUID() : state, choice };
    };
    const authProvider = {
      redirectUrl: redirect,
      clientMetadata: {
        client_name: 'Muffin fixture',
        redirect_uris: [redirect],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: service.scope,
      },
      clientInformation: () => ({ client_id: clientId, token_endpoint_auth_method: 'none' }),
      state: () => state,
      tokens: () => tokens,
      saveDiscoveryState(value) {
        assert.ok(!closed);
        assert.equal(value.authorizationServerMetadata.issuer, issuer);
        assert.equal(value.resourceMetadata.resource, endpoint);
        discovery = value;
      },
      discoveryState: () =>
        settings.fault === 'lost-discovery' && decision ? undefined : discovery,
      saveTokens(value) {
        assert.ok(!closed && exchanged && value.scope === service.scope);
        tokens = value;
      },
      saveCodeVerifier(value) {
        verifier = value;
        privateValues.add(value);
      },
      codeVerifier: () => verifier,
      redirectToAuthorization(url) {
        // Rejected reads cannot initiate an unsolicited second consent.
        assert.ok(waiting && !closed && !challenge);
        assert.equal(url.origin + url.pathname, issuer + '/authorize');
        for (const [key, value] of Object.entries({
          client_id: clientId,
          redirect_uri: redirect,
          response_type: 'code',
          code_challenge_method: 'S256',
          resource: endpoint,
          scope: service.scope,
          state,
        }))
          assert.equal(url.searchParams.get(key), value);
        challenge = url.searchParams.get('code_challenge');
        assert.ok(challenge);
        privateValues.add(challenge);
        record('browser');
        callback = respond;
      },
    };

    const wire = async (input, init) => {
      if (closed) throw new Error('Closed fixture');
      const request = new Request(input, init);
      const url = new URL(request.url);
      const bearer = request.headers.get('authorization');
      if (url.href === origin + '/.well-known/oauth-protected-resource/mcp') {
        assert.equal(bearer, null);
        return Response.json({
          resource: settings.fault === 'audience' ? 'https://other.invalid/' : endpoint,
          authorization_servers: [issuer],
          scopes_supported: [service.scope],
        });
      }
      if (url.href === issuer + '/.well-known/oauth-authorization-server') {
        assert.equal(bearer, null);
        return Response.json({
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          token_endpoint_auth_methods_supported: ['none'],
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (url.href === issuer + '/token') {
        assert.equal(bearer, null);
        assert.equal(request.method, 'POST');
        assert.ok(!exchanged && decision?.choice === 'approve' && decision.state === state);
        const params = new URLSearchParams(await request.text());
        assert.equal(params.get('grant_type'), 'authorization_code');
        assert.equal(params.get('redirect_uri'), redirect);
        assert.equal(params.get('client_id'), clientId);
        assert.equal(params.get('code'), code);
        assert.equal(params.get('resource'), endpoint);
        assert.equal(
          createHash('sha256').update(params.get('code_verifier')).digest('base64url'),
          challenge,
        );
        exchanged = true;
        record('pkce');
        if (settings.fault === 'exchange') {
          return Response.json(
            { error: 'invalid_grant', error_description: code },
            { status: 400 },
          );
        }
        return Response.json({
          access_token: access,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: settings.fault === 'scope' ? service.scope + ' write' : service.scope,
        });
      }
      assert.equal(url.href, endpoint);
      if (request.method === 'GET') return new Response(null, { status: 405 });
      assert.equal(request.method, 'POST');
      if (!bearer || settings.fault === 'revoked') {
        record(bearer ? 'refused' : 'challenge');
        return new Response('Authorization required', {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"',
          },
        });
      }
      assert.ok(exchanged && bearer === 'Bearer ' + access);
      const rpc = await request.json();
      const reply = (result) => Response.json({ jsonrpc: '2.0', id: rpc.id, result });
      if (rpc.method === 'initialize') {
        return reply({
          protocolVersion: rpc.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: service.id, version: 'fixture' },
        });
      }
      if (rpc.method.startsWith('notifications/')) return new Response(null, { status: 202 });
      if (rpc.method === 'tools/list') {
        record('list');
        const tools = structuredClone(definitions);
        settings.editTools?.(tools);
        if (settings.fault === 'drift') tools[0].annotations.readOnlyHint = false;
        if (settings.fault === 'repeat-page')
          return reply({ tools: rpc.params?.cursor ? [] : tools, nextCursor: 'again' });
        if (settings.fault === 'cache') return reply({ tools, ttlMs: 60000 });
        if (settings.fault === 'pages') {
          if (rpc.params?.cursor === undefined)
            return reply({ tools: tools.slice(0, 1), nextCursor: 'second' });
          assert.equal(rpc.params.cursor, 'second');
          return reply({ tools: tools.slice(1) });
        }
        if (settings.fault === 'invalid-output')
          tools[0].outputSchema = {
            type: 'object',
            required: ['missing'],
            properties: { missing: { type: 'string' } },
          };
        return reply({ tools });
      }
      assert.equal(rpc.method, 'tools/call');
      const { name, arguments: args } = rpc.params;
      assert.ok(service.tools.includes(name));
      record(name);
      if (settings.fault === 'refusal') return new Response(access, { status: 403 });
      if (settings.fault === 'stall') return new Promise(() => {});
      if (settings.fault === 'tool-error') {
        return reply({ isError: true, content: [{ type: 'text', text: access }] });
      }
      const result = await settings.respond(name, args);
      if (settings.fault === 'reflect')
        return reply({ structuredContent: { ...result, token: access }, content: [] });
      return reply({ structuredContent: result, content: [] });
    };

    return mcpAuthorization({
      endpoint: new URL(endpoint),
      binding: binding.signal,
      authProvider,
      fetch: wire,
      confirmChallenge() {
        assert.ok(challenge && !tokens);
        waiting = false;
      },
      browserResult() {
        if (!decision) {
          const choice = settings.browserDecision?.();
          if (!choice) return 'pending';
          respond(choice);
        }
        if (decision.state !== state) throw new Error('Invalid OAuth state');
        if (decision.choice === 'deny') return 'denied';
        return { code };
      },
      assertPublic(data) {
        const raw = JSON.stringify(data);
        if (Array.from(privateValues).some((value) => raw.includes(value)))
          throw new Error('Reflected credential');
      },
      clear() {
        closed = true;
        tokens = undefined;
        verifier = undefined;
        discovery = undefined;
        if (callback === respond) callback = undefined;
        record('close');
      },
    });
  }

  return {
    authorize,
    pins,
    events,
    settings,
    record,
    consent(choice = 'approve') {
      assert.ok(callback, 'A separate browser request was not made');
      callback(choice);
    },
    assertPrivate(text) {
      for (const value of privateValues) assert.ok(!text.includes(value), 'OAuth material escaped');
      assert.ok(!text.includes('/authorize?'));
    },
  };
}
