// Use the same compiled entry point as "gateway run", with process-local test providers.
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { cmdGatewayRun } from '../../../dist/cli/gateway.js';
import { mcpAuthorization } from '../../../dist/core/connections/mcp-oauth.js';
import { mcpReadConnection } from '../../../dist/core/connections/mcp-read.js';
import { pinTools } from '../../../dist/core/mcp/registry.js';
import { redactText } from '../../../dist/core/tracing/redact.js';
import { makeSyntheticService } from '../../connections/service-fixtures.mjs';

const control = process.env.MUFFIN_FIXTURE_CONTROL;
const serviceReads = {};
for (const id of ['github', 'gmail', 'calendar']) {
  const { settings, connection } = makeSyntheticService(
    { mcpAuthorization, mcpReadConnection, pinTools, redactText },
    id,
  );
  const marked = (flag) => existsSync(join(control, id + '-' + flag));
  settings.onEvent = (event) => appendFileSync(join(control, 'events'), id + ' ' + event + '\n');
  settings.browserDecision = () => (marked('approved') ? 'approve' : undefined);
  const respond = settings.respond;
  let reads = 0;
  let revoked = false;
  settings.respond = (name, args) => {
    if (name === 'get_me' && marked('wrong-app')) settings.installation.app = 'other';
    if (name === 'get_me' && marked('wrong-owner')) return { id: 98 };
    if (name === 'search_repositories' && marked('wrong-repo')) return { items: [] };
    if (name === 'pull_request_read' && ++reads === 3) {
      if (marked('changed-repo')) settings.installation.repositoryId++;
      if (marked('late-revocation')) revoked = true;
    }
    return respond(name, args);
  };
  Object.defineProperty(settings, 'fault', {
    get() {
      if (marked('wrong-exchange')) return 'exchange';
      if (marked('wrong-cursor')) return 'repeat-page';
      if (revoked || marked('revoked')) return 'revoked';
      if (marked('drift')) return 'drift';
      return marked('cache') ? 'cache' : null;
    },
  });
  serviceReads[id] = connection;
}

process.exitCode = await cmdGatewayRun(undefined, { serviceReads });
