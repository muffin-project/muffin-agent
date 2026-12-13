import { mcpAuthorization } from '../../core/connections/mcp-oauth.js';
import { mcpReadConnection } from '../../core/connections/mcp-read.js';
import { pinTools } from '../../core/mcp/registry.js';
import { redactText } from '../../core/tracing/redact.js';
import { makeSyntheticService } from './service-fixtures.mjs';

export { head, repository } from './service-fixtures.mjs';
export function syntheticService(id, options) {
  return makeSyntheticService(
    { mcpAuthorization, mcpReadConnection, pinTools, redactText },
    id,
    options,
  );
}
