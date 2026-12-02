// Registry of agents and clients, and agent authentication.
//
// The registry (JSON, path in APK_FACTORY_MCP_CONFIG) never holds a secret: agent keys
// are stored as SHA-256 hashes and GitHub tokens are referenced by environment variable
// name. The real boundary is the GitHub token each client entry points to: give it
// "Actions: read and write" on that client's dispatch repository only.
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

const ID = /^[a-z0-9][a-z0-9-]{0,19}$/;
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const WORKFLOW = /^[A-Za-z0-9._-]+\.ya?ml$/;
export const TOOLS = ['detect_framework', 'validate_project', 'request_build', 'get_build_status', 'cancel_build', 'get_build_artifacts', 'verify_artifact'];

export class ConfigError extends Error {}

export function sha256Hex(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Validates a parsed registry and returns it frozen. Throws ConfigError on the first problem. */
export function validateConfig(cfg) {
  const fail = (m) => { throw new ConfigError(`registry: ${m}`); };
  if (!cfg || typeof cfg !== 'object') fail('not an object');
  const { agents, clients } = cfg;
  if (!agents || typeof agents !== 'object' || !clients || typeof clients !== 'object') fail('needs "agents" and "clients"');
  for (const [id, c] of Object.entries(clients)) {
    if (!ID.test(id)) fail(`client id "${id}" must match ${ID}`);
    if (!Array.isArray(c.repositories) || c.repositories.length === 0 || !c.repositories.every((r) => REPO.test(r))) fail(`client ${id}: repositories must be owner/name`);
    const d = c.dispatch || {};
    if (!REPO.test(d.repository || '') || !WORKFLOW.test(d.workflow || '') || !d.ref) fail(`client ${id}: dispatch needs repository, workflow and ref`);
    if (!['factory', 'client-caller'].includes(d.kind)) fail(`client ${id}: dispatch.kind must be "factory" or "client-caller"`);
    if (d.kind === 'client-caller' && !c.repositories.some((r) => r.toLowerCase() === d.repository.toLowerCase())) {
      fail(`client ${id}: a client-caller dispatch repository must be one of its own repositories`);
    }
    if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(c.tokenEnv || '')) fail(`client ${id}: tokenEnv must name an environment variable`);
    const q = c.quota || {};
    if (!Number.isInteger(q.buildsPerDay) || q.buildsPerDay < 1 || !Number.isInteger(q.concurrent) || q.concurrent < 1) fail(`client ${id}: quota needs buildsPerDay and concurrent (positive integers)`);
  }
  for (const [id, a] of Object.entries(agents)) {
    if (!ID.test(id)) fail(`agent id "${id}" must match ${ID}`);
    if (!/^[0-9a-f]{64}$/.test(a.keySha256 || '')) fail(`agent ${id}: keySha256 must be a hex SHA-256`);
    if (!Array.isArray(a.clients) || !a.clients.every((c) => clients[c])) fail(`agent ${id}: unknown client in "clients"`);
    if (!Array.isArray(a.tools) || !a.tools.every((t) => t === '*' || TOOLS.includes(t))) fail(`agent ${id}: unknown tool in "tools"`);
  }
  return Object.freeze(cfg);
}

export function loadConfig(path) {
  if (!path) throw new ConfigError('APK_FACTORY_MCP_CONFIG is not set');
  let parsed;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { throw new ConfigError(`cannot read registry ${path}: ${e.message}`); }
  return validateConfig(parsed);
}

/** Constant-time check of the agent key against the stored hash. Returns the agent or null. */
export function authenticate(cfg, agentId, key) {
  const agent = agentId && Object.prototype.hasOwnProperty.call(cfg.agents, agentId) ? cfg.agents[agentId] : null;
  const expected = Buffer.from(agent ? agent.keySha256 : '0'.repeat(64), 'hex');
  const got = Buffer.from(sha256Hex(key || ''), 'hex');
  const ok = timingSafeEqual(expected, got) && Boolean(agent) && Boolean(key);
  return ok ? { id: agentId, ...agent } : null;
}

export class AccessError extends Error {}

/** Throws AccessError unless the agent may use this tool for this client. Returns the client entry. */
export function authorize(cfg, agent, tool, clientId) {
  if (!agent) throw new AccessError('agent not authenticated');
  if (!agent.tools.includes('*') && !agent.tools.includes(tool)) throw new AccessError(`agent ${agent.id} may not use ${tool}`);
  if (clientId === undefined) return null;
  if (!agent.clients.includes(clientId)) throw new AccessError(`agent ${agent.id} has no access to client ${clientId}`);
  return { id: clientId, ...cfg.clients[clientId] };
}

export function ownsRepository(client, repo) {
  return client.repositories.some((r) => r.toLowerCase() === String(repo).toLowerCase());
}
