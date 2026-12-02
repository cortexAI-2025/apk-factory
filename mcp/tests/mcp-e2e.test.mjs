// End to end over the MCP protocol: the official SDK client spawns the server on stdio,
// which talks to a fake GitHub API that enforces one token per repository.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { verifyAuditLog } from '../src/audit.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..', 'src', 'server.mjs');
const REFERENCE = join(HERE, '..', '..', 'examples', 'reference-android');
const sha = (s) => createHash('sha256').update(s).digest('hex');

const UFUS_REPO = 'AiWorkPay-SASU/afus-ma';
const OTHER_REPO = 'cortexAI-2025/other-client';
const TOKENS = { [UFUS_REPO.toLowerCase()]: 'tok-ufus-SECRET', [OTHER_REPO.toLowerCase()]: 'tok-other-SECRET', 'cortexai-2025/apk-factory': 'tok-factory-SECRET' };
const KEYS = { builder: 'key-builder-SECRET', qa: 'key-qa-SECRET' };

let gh, base, dir, registry, audit;
const state = { runs: [], dispatches: [], cancels: [], nextId: 1000, zip: null };

function addRun(repo, workflow, title, status = 'completed', conclusion = 'success') {
  const id = state.nextId++;
  state.runs.push({ id, repo: repo.toLowerCase(), path: `.github/workflows/${workflow}`, display_title: title, status, conclusion, html_url: `https://github.com/${repo}/actions/runs/${id}`, created_at: new Date().toISOString() });
  return id;
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-e2e-'));
  // artifact zip: an "apk", its checksum and a manifest
  const art = join(dir, 'art');
  execFileSync('mkdir', ['-p', art]);
  writeFileSync(join(art, 'app-debug.apk'), 'apk-bytes');
  writeFileSync(join(art, 'app-debug.apk.sha256'), `${sha('apk-bytes')}  app-debug.apk\n`);
  writeFileSync(join(art, 'build-manifest.json'), JSON.stringify({ status: 'SUCCESS' }));
  execFileSync('python3', ['-I', '-c', 'import sys,zipfile,os\nz=zipfile.ZipFile(sys.argv[1],"w")\n[z.write(os.path.join(sys.argv[2],f),f) for f in os.listdir(sys.argv[2])]', join(dir, 'a.zip'), art]);
  state.zip = readFileSync(join(dir, 'a.zip'));

  gh = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/actions\/(.*)$/);
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
    if (!m) return send(404, { message: 'not found' });
    const repo = m[1].toLowerCase(), rest = m[2];
    if (req.headers.authorization !== `Bearer ${TOKENS[repo]}`) return send(404, { message: 'Not Found' });
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let r;
      if (req.method === 'POST' && (r = rest.match(/^workflows\/([^/]+)\/dispatches$/))) {
        const payload = JSON.parse(body);
        state.dispatches.push({ repo, workflow: r[1], ...payload });
        addRun(repo, r[1], `build ${repo} x/y ${payload.inputs.request_id}`, 'queued', null);
        return send(204);
      }
      if (req.method === 'GET' && (r = rest.match(/^workflows\/([^/]+)\/runs$/))) {
        return send(200, { workflow_runs: state.runs.filter((x) => x.repo === repo && x.path.endsWith(r[1])).reverse() });
      }
      if ((r = rest.match(/^runs\/(\d+)(\/(jobs|artifacts|cancel))?$/))) {
        const run = state.runs.find((x) => x.id === Number(r[1]) && x.repo === repo);
        if (!run) return send(404, { message: 'Not Found' });
        if (!r[3]) return send(200, run);
        if (r[3] === 'jobs') return send(200, { jobs: [{ name: 'Build', status: 'completed', conclusion: 'success' }] });
        if (r[3] === 'artifacts') return send(200, { artifacts: [{ id: 77, name: `apk-factory-${run.id}-1`, size_in_bytes: state.zip.length, expired: false }, { id: 78, name: `apk-factory-${run.id}-1-build`, size_in_bytes: 1, expired: false }] });
        if (r[3] === 'cancel' && req.method === 'POST') { state.cancels.push(run.id); run.status = 'completed'; run.conclusion = 'cancelled'; return send(202, {}); }
      }
      if ((r = rest.match(/^artifacts\/(\d+)\/zip$/))) { res.writeHead(200, { 'content-type': 'application/zip' }); return res.end(state.zip); }
      return send(404, { message: 'not found' });
    });
  });
  await new Promise((r) => gh.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${gh.address().port}`;

  registry = join(dir, 'registry.json');
  audit = join(dir, 'audit.jsonl');
  writeFileSync(registry, JSON.stringify({
    clients: {
      ufus: { repositories: [UFUS_REPO], dispatch: { kind: 'client-caller', repository: UFUS_REPO, workflow: 'apk-factory.yml', ref: 'main' }, tokenEnv: 'TOKEN_UFUS', quota: { buildsPerDay: 5, concurrent: 2 }, defaults: { sourceDir: 'mobile', framework: 'CAPACITOR', expectPackage: 'pro.afusma.app' } },
      other: { repositories: [OTHER_REPO], dispatch: { kind: 'client-caller', repository: OTHER_REPO, workflow: 'apk-factory.yml', ref: 'main' }, tokenEnv: 'TOKEN_OTHER', quota: { buildsPerDay: 5, concurrent: 1 } },
      factory: { repositories: ['cortexAI-2025/apk-factory'], dispatch: { kind: 'factory', repository: 'cortexAI-2025/apk-factory', workflow: 'universal-build.yml', ref: 'main' }, tokenEnv: 'TOKEN_FACTORY', quota: { buildsPerDay: 5, concurrent: 1 } },
    },
    agents: {
      builder: { keySha256: sha(KEYS.builder), clients: ['ufus', 'factory'], tools: ['*'] },
      qa: { keySha256: sha(KEYS.qa), clients: ['ufus'], tools: ['get_build_status', 'verify_artifact', 'detect_framework'] },
    },
  }));
});

const open = [];
afterEach(async () => { while (open.length) await open.pop().close().catch(() => {}); });
after(() => { gh?.close(); rmSync(dir, { recursive: true, force: true }); });

async function connect(agent, key = KEYS[agent]) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      PATH: process.env.PATH, HOME: dir,
      APK_FACTORY_MCP_CONFIG: registry, APK_FACTORY_MCP_AUDIT: audit, APK_FACTORY_GITHUB_API: base,
      APK_FACTORY_AGENT_ID: agent, APK_FACTORY_AGENT_KEY: key, APK_FACTORY_MCP_POLL_MS: '20',
      TOKEN_UFUS: TOKENS[UFUS_REPO.toLowerCase()], TOKEN_OTHER: TOKENS[OTHER_REPO.toLowerCase()], TOKEN_FACTORY: TOKENS['cortexai-2025/apk-factory'],
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'e2e', version: '1.0.0' });
  await client.connect(transport);
  open.push(client);
  return client;
}

const call = async (c, name, args) => {
  const r = await c.callTool({ name, arguments: args });
  return { error: r.isError ? r.content[0].text : null, data: r.structuredContent };
};

test('a wrong agent key is refused at startup', async () => {
  await assert.rejects(connect('builder', 'wrong-key'));
  await assert.rejects(connect('nobody', 'x'));
});

test('the seven tools are exposed', async () => {
  const c = await connect('builder');
  const names = (await c.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['cancel_build', 'detect_framework', 'get_build_artifacts', 'get_build_status', 'request_build', 'validate_project', 'verify_artifact']);
  await c.close();
});

test('request_build dispatches to the client repository with a client-scoped request id', async () => {
  const c = await connect('builder');
  const r = await call(c, 'request_build', { client: 'ufus', commit: 'a'.repeat(40), artifact: 'aab', mode: 'release', require_permissions: 'CAMERA,ACCESS_FINE_LOCATION' });
  assert.equal(r.error, null);
  assert.match(r.data.request_id, /^mcp-ufus-builder-\d{14}-[0-9a-f]{4}$/);
  assert.ok(r.data.run_id > 0);
  const d = state.dispatches.at(-1);
  assert.equal(d.repo, UFUS_REPO.toLowerCase());
  assert.equal(d.workflow, 'apk-factory.yml');
  assert.equal(d.ref, 'main');
  assert.equal(d.inputs.commit, 'a'.repeat(40));
  assert.equal(d.inputs.source_dir, 'mobile');
  assert.equal(d.inputs.expect_package, 'pro.afusma.app');
  assert.equal(d.inputs.source_repository, undefined, 'a client caller builds its own repository');
  const s = await call(c, 'get_build_status', { client: 'ufus', run_id: r.data.run_id });
  assert.equal(s.data.status, 'queued');
  const k = await call(c, 'cancel_build', { client: 'ufus', run_id: r.data.run_id });
  assert.equal(k.data.cancelled, true);
  assert.ok(state.cancels.includes(r.data.run_id));
  await c.close();
});

test('the request rules of the workflow are applied before dispatch', async () => {
  const c = await connect('builder');
  const before = state.dispatches.length;
  const r = await call(c, 'request_build', { client: 'ufus', commit: 'a'.repeat(40), source_dir: '../etc' });
  assert.match(r.error, /request refused: source_dir/);
  assert.equal(state.dispatches.length, before);
  await c.close();
});

test('client isolation: other clients, foreign runs and unlisted tools are refused', async () => {
  const foreign = addRun(OTHER_REPO, 'apk-factory.yml', 'build x apk/debug mcp-other-builder-20261202000000-abcd');
  const notMcp = addRun(UFUS_REPO, 'apk-factory.yml', 'build manual run');
  const b = await connect('builder');
  assert.match((await call(b, 'request_build', { client: 'other' })).error, /no access to client other/);
  assert.match((await call(b, 'get_build_status', { client: 'ufus', run_id: foreign })).error, /404|Not Found/);
  assert.match((await call(b, 'get_build_status', { client: 'ufus', run_id: notMcp })).error, /not requested for client ufus/);
  assert.match((await call(b, 'detect_framework', { client: 'ufus', repository: OTHER_REPO })).error, /does not belong to client ufus/);
  await b.close();
  const q = await connect('qa');
  assert.match((await call(q, 'request_build', { client: 'ufus' })).error, /may not use request_build/);
  assert.match((await call(q, 'cancel_build', { client: 'ufus', run_id: notMcp })).error, /may not use cancel_build/);
  await q.close();
});

test('quotas: concurrent and daily limits come from GitHub, not from local state', async () => {
  const c = await connect('builder');
  addRun('cortexAI-2025/apk-factory', 'universal-build.yml', 'build x apk/debug mcp-factory-builder-20261202000000-0001', 'in_progress', null);
  const r = await call(c, 'request_build', { client: 'factory', ref: 'main', source_dir: 'examples/reference-android' });
  assert.match(r.error, /already running \(limit 1\)/);
  await c.close();
});

test('artifacts are downloaded and every sha256 is checked; build-only artifacts are not offered', async () => {
  const id = addRun(UFUS_REPO, 'apk-factory.yml', 'build x apk/debug mcp-ufus-builder-20261202000000-beef');
  const c = await connect('builder');
  const list = await call(c, 'get_build_artifacts', { client: 'ufus', run_id: id });
  assert.deepEqual(list.data.artifacts.map((a) => a.name), [`apk-factory-${id}-1`]);
  const dl = await call(c, 'get_build_artifacts', { client: 'ufus', run_id: id, download: true, download_dir: join(dir, 'dl') });
  assert.equal(dl.error, null);
  assert.equal(dl.data.all_sha256_ok, true);
  assert.equal(dl.data.downloaded[0].manifest_status, 'SUCCESS');
  await c.close();
});

test('detect_framework and validate_project reuse the factory detector on a local checkout', async () => {
  const c = await connect('builder');
  const d = await call(c, 'detect_framework', { client: 'factory', local_path: REFERENCE });
  assert.equal(d.error, null, d.error);
  assert.equal(d.data.framework, 'ANDROID_NATIVE');
  assert.equal(d.data.java, 17);
  const v = await call(c, 'validate_project', { client: 'factory', local_path: REFERENCE, java: '21' });
  assert.equal(v.data.ready, false);
  assert.ok(v.data.problems.some((p) => /Gradle 8.2.1 cannot run on JDK 21/.test(p)));
  const ok = await call(c, 'validate_project', { client: 'factory', local_path: REFERENCE });
  assert.equal(ok.data.ready, true, JSON.stringify(ok.data.problems));
  await c.close();
});

test('verify_artifact fails a file that is not a real APK', async () => {
  const c = await connect('qa');
  const f = join(dir, 'fake.apk');
  writeFileSync(f, 'not an apk');
  const r = await call(c, 'verify_artifact', { client: 'ufus', path: f, expect_package: 'pro.afusma.app' });
  assert.equal(r.data.ok, false);
  assert.ok(r.data.checks.some((x) => x.name === 'zip-integrity' && !x.ok));
  await c.close();
});

test('audit log: every call is recorded, chained, and holds no secret', async () => {
  assert.ok(existsSync(audit));
  const text = readFileSync(audit, 'utf8');
  for (const s of [...Object.values(TOKENS), ...Object.values(KEYS)]) assert.ok(!text.includes(s), `secret leaked: ${s}`);
  const entries = text.trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(entries.some((e) => e.outcome === 'denied' && e.tool === 'request_build' && e.agent === 'qa'));
  assert.ok(entries.some((e) => e.outcome === 'quota'));
  assert.ok(entries.some((e) => e.tool === 'startup' && e.outcome === 'denied'));
  assert.deepEqual(verifyAuditLog(audit), { ok: true, entries: entries.length, brokenAt: null });
  const lines = text.trim().split('\n');
  lines[1] = lines[1].replace('"outcome":"', '"outcome":"x');
  writeFileSync(audit, `${lines.join('\n')}\n`);
  assert.equal(verifyAuditLog(audit).brokenAt, 2, 'tampering is detected');
});
