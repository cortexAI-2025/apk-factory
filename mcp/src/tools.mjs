// The seven factory tools. Every call: authorize (agent → tool → client), act within the
// client's own repositories and token, record the outcome in the audit log.
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { authorize, ownsRepository, AccessError } from './config.mjs';
import { GitHub } from './github.mjs';
import { checkout, plan, readJson, validateRequest, verifyFile } from './factory.mjs';

const run = promisify(execFile);
const ACTIVE = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);

export class QuotaError extends Error {}

export function requestId(clientId, agentId, now = new Date()) {
  const ts = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `mcp-${clientId}-${agentId}-${ts}-${randomBytes(2).toString('hex')}`.slice(0, 64);
}

const titleOwnedBy = (title, clientId) => typeof title === 'string' && title.includes(` mcp-${clientId}-`);

export function createTools({ cfg, agent, audit, env = process.env, github = (client) => new GitHub({ token: env[client.tokenEnv] }), now = () => new Date(), pollMs = 3000, workdir }) {
  const call = (tool, handler) => async (args) => {
    let client = null;
    try {
      client = authorize(cfg, agent, tool, args.client);
      const result = await handler(client, args);
      audit.record({ agent: agent?.id, client: client?.id, tool, args, outcome: 'ok', detail: result.summary || null });
      return result;
    } catch (e) {
      const outcome = e instanceof AccessError ? 'denied' : e instanceof QuotaError ? 'quota' : 'error';
      audit.record({ agent: agent?.id, client: client?.id || args.client, tool, args, outcome, detail: e.message });
      throw e;
    }
  };

  const ownRun = async (client, gh, runId) => {
    const r = await gh.run(client.dispatch.repository, runId);
    const path = r.path || '';
    if (!path.endsWith(`.github/workflows/${client.dispatch.workflow}`) || !titleOwnedBy(r.display_title || r.name, client.id)) {
      throw new AccessError(`run ${runId} was not requested for client ${client.id}`);
    }
    return r;
  };

  const sourceFor = async (client, args) => {
    if (args.local_path) {
      const p = resolve(args.local_path);
      return { dir: p, commit: null, cleanup: async () => {} };
    }
    const repo = args.repository || client.repositories[0];
    if (!ownsRepository(client, repo)) throw new AccessError(`repository ${repo} does not belong to client ${client.id}`);
    return checkout(repo, args.commit || args.ref || client.dispatch.ref, env[client.tokenEnv]);
  };

  const subdir = (root, dir) => {
    const p = resolve(root, dir || '.');
    if (p !== root && !p.startsWith(root + sep)) throw new Error('source_dir escapes the repository');
    return p;
  };

  return {
    detect_framework: call('detect_framework', async (client, args) => {
      const src = await sourceFor(client, args);
      try {
        const p = await plan(subdir(src.dir, args.source_dir ?? client.defaults?.sourceDir), args.java || 'auto');
        return { commit: src.commit, ...p, summary: `${p.framework} java=${p.java}` };
      } finally { await src.cleanup(); }
    }),

    validate_project: call('validate_project', async (client, args) => {
      const src = await sourceFor(client, args);
      try {
        const dir = args.source_dir ?? client.defaults?.sourceDir ?? '.';
        const p = await plan(subdir(src.dir, dir), args.java || 'auto');
        const req = await validateRequest({
          repository: args.repository || client.repositories[0], ref: args.ref || client.dispatch.ref, commit: args.commit,
          framework: args.framework || client.defaults?.framework || 'auto', source_dir: dir,
          artifact: args.artifact || 'apk', mode: args.mode || 'debug', java: args.java || 'auto',
        });
        const problems = [];
        if (!['ANDROID_NATIVE', 'REACT_NATIVE_CLI', 'EXPO_MANAGED', 'EXPO_BARE', 'CAPACITOR', 'CORDOVA', 'FLUTTER'].includes(p.framework)) problems.push(`no build engine for ${p.framework}`);
        if (p.javaConflict) problems.push(p.javaConflict);
        if (!req.ok) problems.push(`request refused: ${req.reason}`);
        const wanted = args.framework || client.defaults?.framework;
        if (wanted && wanted !== 'auto' && wanted !== p.framework) problems.push(`detected ${p.framework}, expected ${wanted}`);
        if (p.framework === 'EXPO_MANAGED' || p.framework === 'EXPO_BARE') problems.push('Expo is experimental: builds are not certified');
        return { commit: src.commit, ready: problems.length === 0, problems, plan: p, summary: problems.length ? `not ready: ${problems[0]}` : 'ready' };
      } finally { await src.cleanup(); }
    }),

    request_build: call('request_build', async (client, args) => {
      const gh = github(client);
      const d = client.dispatch;
      const since = new Date(now().getTime() - 24 * 3600 * 1000).toISOString();
      const runs = (await gh.workflowRuns(d.repository, d.workflow, { createdSince: since })).filter((r) => titleOwnedBy(r.display_title, client.id));
      if (runs.length >= client.quota.buildsPerDay) throw new QuotaError(`client ${client.id}: ${runs.length}/${client.quota.buildsPerDay} builds in the last 24 h`);
      const active = runs.filter((r) => ACTIVE.has(r.status)).length;
      if (active >= client.quota.concurrent) throw new QuotaError(`client ${client.id}: ${active} build(s) already running (limit ${client.quota.concurrent})`);

      const rid = requestId(client.id, agent.id, now());
      const repository = d.kind === 'client-caller' ? d.repository : (args.repository || client.repositories[0]);
      if (!ownsRepository(client, repository)) throw new AccessError(`repository ${repository} does not belong to client ${client.id}`);
      const req = {
        repository, ref: args.commit ? '' : (args.ref || d.ref), commit: args.commit || '',
        framework: args.framework || client.defaults?.framework || 'auto',
        source_dir: args.source_dir ?? client.defaults?.sourceDir ?? '.',
        artifact: args.artifact || 'apk', mode: args.mode || 'debug', java: args.java || 'auto',
        android_sdk: String(args.android_sdk || 36), backend_url: args.backend_url || '',
        expect_package: args.expect_package || client.defaults?.expectPackage || '',
        require_permissions: args.require_permissions || client.defaults?.requirePermissions || '',
        expect_signer_sha256: args.expect_signer_sha256 || client.defaults?.expectSignerSha256 || '',
        request_id: rid,
      };
      const v = await validateRequest(req);
      if (!v.ok) throw new Error(`request refused: ${v.reason}`);

      const inputs = { ...req };
      if (d.kind === 'client-caller') delete inputs.repository; else { inputs.source_repository = inputs.repository; delete inputs.repository; }
      for (const k of Object.keys(inputs)) if (inputs[k] === '') delete inputs[k];
      await gh.dispatch(d.repository, d.workflow, d.ref, inputs);

      let found = null;
      for (let i = 0; i < 20 && !found; i++) {
        if (i) await new Promise((r) => setTimeout(r, pollMs));
        const recent = await gh.workflowRuns(d.repository, d.workflow, { createdSince: new Date(now().getTime() - 3600 * 1000).toISOString(), perPage: 30 });
        found = recent.find((r) => (r.display_title || '').endsWith(` ${rid}`)) || null;
      }
      return {
        request_id: rid,
        run_id: found ? found.id : null,
        run_url: found ? found.html_url : null,
        dispatched_to: `${d.repository}/${d.workflow}@${d.ref}`,
        quota: { used_24h: runs.length + 1, per_day: client.quota.buildsPerDay },
        summary: `dispatched ${rid}${found ? ` run ${found.id}` : ' (run not visible yet)'}`,
      };
    }),

    get_build_status: call('get_build_status', async (client, args) => {
      const gh = github(client);
      const r = await ownRun(client, gh, args.run_id);
      const jobs = await gh.jobs(client.dispatch.repository, r.id);
      const arts = await gh.artifacts(client.dispatch.repository, r.id);
      return {
        run_id: r.id, url: r.html_url, status: r.status, conclusion: r.conclusion, title: r.display_title,
        jobs: jobs.map((j) => ({ name: j.name, status: j.status, conclusion: j.conclusion })),
        artifacts: arts.map((a) => ({ id: a.id, name: a.name, size: a.size_in_bytes, expired: a.expired })),
        summary: `${r.status}/${r.conclusion || '-'}`,
      };
    }),

    cancel_build: call('cancel_build', async (client, args) => {
      const gh = github(client);
      const r = await ownRun(client, gh, args.run_id);
      if (r.status === 'completed') return { run_id: r.id, cancelled: false, reason: 'already completed', summary: 'already completed' };
      await gh.cancel(client.dispatch.repository, r.id);
      return { run_id: r.id, cancelled: true, summary: 'cancel requested' };
    }),

    get_build_artifacts: call('get_build_artifacts', async (client, args) => {
      const gh = github(client);
      const r = await ownRun(client, gh, args.run_id);
      const arts = (await gh.artifacts(client.dispatch.repository, r.id)).filter((a) => !a.name.endsWith('-build') && !a.expired);
      if (!args.download) return { run_id: r.id, artifacts: arts.map((a) => ({ id: a.id, name: a.name, size: a.size_in_bytes })), summary: `${arts.length} artifact(s)` };
      const base = resolve(workdir || process.cwd(), args.download_dir || 'apk-factory-artifacts');
      const results = [];
      for (const a of arts) {
        const dir = join(base, a.name);
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir, { recursive: true });
        const zip = join(dir, '.download.zip');
        await writeFile(zip, await gh.artifactZip(client.dispatch.repository, a.id));
        await run('unzip', ['-q', '-o', zip, '-d', dir]);
        await rm(zip, { force: true });
        const files = await readdir(dir);
        for (const f of files) if (isAbsolute(f) || f.includes('..')) throw new Error(`unsafe path in artifact: ${f}`);
        const sums = [];
        for (const f of files.filter((n) => n.endsWith('.sha256'))) {
          try { await run('sha256sum', ['-c', f], { cwd: dir }); sums.push({ file: f, ok: true }); } catch { sums.push({ file: f, ok: false }); }
        }
        let manifest = null;
        try { manifest = await readJson(join(dir, 'build-manifest.json')); } catch { manifest = null; }
        results.push({ name: a.name, dir, files, sha256_verified: sums, manifest_status: manifest?.status ?? null, manifest });
      }
      const ok = results.every((x) => x.sha256_verified.every((s) => s.ok));
      return { run_id: r.id, downloaded: results, all_sha256_ok: ok, summary: `${results.length} artifact(s), sha256 ${ok ? 'ok' : 'MISMATCH'}` };
    }),

    verify_artifact: call('verify_artifact', async (_client, args) => {
      const file = resolve(args.path);
      const res = await verifyFile(file, {
        artifact: args.artifact, mode: args.mode,
        expect: { package: args.expect_package, signer_sha256: args.expect_signer_sha256, permissions: args.require_permissions, target_sdk: args.expect_target_sdk, backend_origin: args.expect_backend_origin, sha256: args.expect_sha256 },
      });
      return { ...res, summary: `${res.ok ? 'PASS' : 'FAIL'} ${res.file} ${res.sha256}` };
    }),
  };
}
