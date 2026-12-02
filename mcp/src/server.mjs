#!/usr/bin/env node
// APK/AAB Factory MCP server (stdio).
//
// Environment:
//   APK_FACTORY_MCP_CONFIG   registry JSON (agents, clients) — see config/mcp/registry.example.json
//   APK_FACTORY_AGENT_ID     this agent's id in the registry
//   APK_FACTORY_AGENT_KEY    this agent's key (only its SHA-256 is in the registry)
//   <client tokenEnv>        GitHub token per client (Actions read/write on its dispatch repository)
//   APK_FACTORY_MCP_AUDIT    audit log path (default ~/.apk-factory-mcp/audit.jsonl)
//
// The server refuses to start when the agent cannot be authenticated.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { AuditLog } from './audit.mjs';
import { authenticate, loadConfig } from './config.mjs';
import { createTools } from './tools.mjs';

const client = z.string().regex(/^[a-z0-9][a-z0-9-]{0,19}$/).describe('Client id from the registry');
const sha = z.string().regex(/^[0-9a-f]{40}$/).describe('Full 40-character commit SHA');
const ref = z.string().max(200).describe('Branch or tag');
const source = {
  client,
  repository: z.string().max(140).optional().describe('owner/name; defaults to the client\'s first repository'),
  ref: ref.optional(),
  commit: sha.optional(),
  source_dir: z.string().max(200).optional(),
  local_path: z.string().max(1000).optional().describe('Use an existing local checkout instead of fetching'),
  java: z.enum(['auto', '17', '21']).optional(),
};
const runId = z.number().int().positive().describe('GitHub Actions run id');

export function buildServer(tools) {
  const server = new McpServer({ name: 'apk-factory', version: '1.1.0' });
  const reply = (fn) => async (args) => {
    try {
      const result = await fn(args);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: `${e.constructor.name}: ${e.message}` }] };
    }
  };

  server.registerTool('detect_framework', {
    description: 'Detect the framework, Gradle/AGP/SDK versions and the JDK a project needs (no build).',
    inputSchema: source,
    annotations: { readOnlyHint: true },
  }, reply(tools.detect_framework));

  server.registerTool('validate_project', {
    description: 'Check that a project can be built by the factory: supported engine, JDK/Gradle compatibility, allow-list and request rules.',
    inputSchema: { ...source, framework: z.string().max(30).optional(), artifact: z.enum(['apk', 'aab']).optional(), mode: z.enum(['debug', 'release']).optional() },
    annotations: { readOnlyHint: true },
  }, reply(tools.validate_project));

  server.registerTool('request_build', {
    description: 'Start a build on GitHub Actions for one of the client\'s repositories. Subject to the client quota. Returns request_id and run_id.',
    inputSchema: {
      client,
      repository: z.string().max(140).optional(),
      ref: ref.optional(),
      commit: sha.optional(),
      framework: z.enum(['auto', 'ANDROID_NATIVE', 'REACT_NATIVE_CLI', 'EXPO_MANAGED', 'EXPO_BARE', 'CAPACITOR', 'CORDOVA', 'FLUTTER']).optional(),
      source_dir: z.string().max(200).optional(),
      artifact: z.enum(['apk', 'aab']).optional(),
      mode: z.enum(['debug', 'release']).optional(),
      java: z.enum(['auto', '17', '21']).optional(),
      android_sdk: z.number().int().min(30).max(39).optional(),
      backend_url: z.string().url().max(200).optional(),
      expect_package: z.string().max(150).optional(),
      require_permissions: z.string().max(500).optional(),
      expect_signer_sha256: z.string().max(100).optional(),
    },
  }, reply(tools.request_build));

  server.registerTool('get_build_status', {
    description: 'Status, jobs and artifacts of a build requested for this client.',
    inputSchema: { client, run_id: runId },
    annotations: { readOnlyHint: true },
  }, reply(tools.get_build_status));

  server.registerTool('cancel_build', {
    description: 'Cancel a running build requested for this client.',
    inputSchema: { client, run_id: runId },
    annotations: { destructiveHint: true },
  }, reply(tools.cancel_build));

  server.registerTool('get_build_artifacts', {
    description: 'List the verified artifacts of a build; with download=true, download them, check every .sha256 and return build-manifest.json.',
    inputSchema: { client, run_id: runId, download: z.boolean().optional(), download_dir: z.string().max(500).optional() },
  }, reply(tools.get_build_artifacts));

  server.registerTool('verify_artifact', {
    description: 'Inspect a local APK/AAB (package, version, SDKs, permissions, signature, packaged Capacitor URL, SHA-256) and check it against expectations.',
    inputSchema: {
      client,
      path: z.string().max(1000),
      artifact: z.enum(['apk', 'aab']).optional(),
      mode: z.enum(['debug', 'release']).optional(),
      expect_package: z.string().max(150).optional(),
      expect_signer_sha256: z.string().max(100).optional(),
      require_permissions: z.string().max(500).optional(),
      expect_target_sdk: z.number().int().optional(),
      expect_backend_origin: z.string().url().optional(),
      expect_sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
    },
    annotations: { readOnlyHint: true },
  }, reply(tools.verify_artifact));

  return server;
}

async function main() {
  const cfg = loadConfig(process.env.APK_FACTORY_MCP_CONFIG);
  const agent = authenticate(cfg, process.env.APK_FACTORY_AGENT_ID, process.env.APK_FACTORY_AGENT_KEY);
  const audit = new AuditLog(process.env.APK_FACTORY_MCP_AUDIT || join(homedir(), '.apk-factory-mcp', 'audit.jsonl'));
  if (!agent) {
    audit.record({ agent: process.env.APK_FACTORY_AGENT_ID || null, tool: 'startup', args: {}, outcome: 'denied', detail: 'authentication failed' });
    process.stderr.write('apk-factory-mcp: agent authentication failed (APK_FACTORY_AGENT_ID / APK_FACTORY_AGENT_KEY)\n');
    process.exit(1);
  }
  const server = buildServer(createTools({ cfg, agent, audit, pollMs: Number(process.env.APK_FACTORY_MCP_POLL_MS || 3000) }));
  await server.connect(new StdioServerTransport());
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { process.stderr.write(`apk-factory-mcp: ${e.message}\n`); process.exit(1); });
}
