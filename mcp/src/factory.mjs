// Bridge to the factory's own code: the MCP server reuses the worker's detector,
// JDK resolver, artifact inspector and checks, and the workflow's request validator,
// so an agent gets the same verdicts the build pipeline applies.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKER_DIST = process.env.APK_FACTORY_WORKER_DIST || join(REPO_ROOT, 'worker', 'dist');
const require = createRequire(import.meta.url);

function worker(mod) {
  try {
    return require(join(WORKER_DIST, mod));
  } catch (e) {
    throw new Error(`factory worker not built (${WORKER_DIST}): run "npm ci && npm run build" in worker/ — ${e.message}`);
  }
}

/** Framework, versions and JDK decision for a local project directory. */
export async function plan(projectDir, java = 'auto') {
  const { detectFramework } = worker('detection/framework-detector.js');
  const { resolveJava, readGradleSources } = worker('detection/java-version.js');
  const d = await detectFramework(projectDir);
  let javaPlan;
  try {
    javaPlan = resolveJava(d.versions, await readGradleSources(projectDir, d.buildSystem.gradleRoot), java);
  } catch (e) {
    javaPlan = { java: null, reasons: [], conflict: e.message };
  }
  return {
    framework: d.framework,
    confidence: d.confidence,
    ambiguousWith: d.ambiguousWith,
    gradleRoot: d.buildSystem.gradleRoot || null,
    packageManager: d.packageManager,
    versions: d.versions,
    java: javaPlan.java,
    javaReasons: javaPlan.reasons,
    javaConflict: javaPlan.conflict || null,
    diagnosis: d.diagnosis,
  };
}

/** Runs scripts/serverless/validate-request.sh: the exact checks the workflow applies. */
export async function validateRequest(req) {
  const env = { PATH: process.env.PATH };
  const map = {
    REQ_REPOSITORY: req.repository, REQ_REF: req.ref, REQ_COMMIT: req.commit, REQ_FRAMEWORK: req.framework,
    REQ_SOURCE_DIR: req.source_dir, REQ_ARTIFACT: req.artifact, REQ_MODE: req.mode, REQ_JAVA: req.java,
    REQ_ANDROID_SDK: req.android_sdk, REQ_BACKEND_URL: req.backend_url, REQ_EXPECT_PACKAGE: req.expect_package,
    REQ_REQUIRE_PERMISSIONS: req.require_permissions, REQ_EXPECT_SIGNER_SHA256: req.expect_signer_sha256,
    REQ_REQUEST_ID: req.request_id,
  };
  for (const [k, v] of Object.entries(map)) if (v !== undefined && v !== null) env[k] = String(v);
  try {
    const { stdout } = await run('bash', [join(REPO_ROOT, 'scripts/serverless/validate-request.sh'), join(REPO_ROOT, 'config/serverless-sources.txt')], { env });
    const outputs = Object.fromEntries(stdout.trim().split('\n').filter((l) => /^[a-z_]+=/.test(l)).map((l) => {
      const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)];
    }));
    return { ok: true, outputs };
  } catch (e) {
    const reason = (e.stderr || '').split('\n').find((l) => l.startsWith('REFUSED:')) || e.message;
    return { ok: false, reason: reason.replace(/^REFUSED:\s*/, '') };
  }
}

/**
 * Shallow checkout of repo@ref into a temporary directory with the client's token.
 * The token goes through GIT_CONFIG_* environment variables, never the command line.
 */
export async function checkout(repo, ref, token) {
  const dir = await mkdtemp(join(tmpdir(), 'apk-factory-mcp-src-'));
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (token) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  }
  try {
    await run('git', ['init', '-q', dir], { env });
    await run('git', ['-C', dir, 'fetch', '-q', '--depth=1', `https://github.com/${repo}.git`, ref], { env, timeout: 300000 });
    await run('git', ['-C', dir, 'checkout', '-q', 'FETCH_HEAD'], { env });
    const { stdout } = await run('git', ['-C', dir, 'rev-parse', 'HEAD'], { env });
    return { dir, commit: stdout.trim(), cleanup: () => rm(dir, { recursive: true, force: true }) };
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw new Error(`cannot fetch ${repo}@${ref}: ${String(e.stderr || e.message).replace(/AUTHORIZATION:[^\n]*/gi, '[redacted]').slice(0, 300)}`);
  }
}

/** Inspects a local APK/AAB and runs the factory checks against the given expectations. */
export async function verifyFile(file, { artifact, mode, expect }) {
  const { inspectArtifact } = worker('inspect/artifact-inspector.js');
  const { artifactChecks, toBuildType, normalizePermissions, normalizeSha256 } = worker('cli/finalize.js');
  const kind = artifact || (file.toLowerCase().endsWith('.aab') ? 'aab' : 'apk');
  const buildType = toBuildType(kind, mode || 'debug');
  const info = await inspectArtifact(file);
  const checks = artifactChecks(info, buildType, {
    packageName: expect.package || undefined,
    targetSdk: expect.target_sdk || undefined,
    signerSha256: normalizeSha256(expect.signer_sha256),
    permissions: normalizePermissions(expect.permissions),
    backendOrigin: expect.backend_origin ? new URL(expect.backend_origin).origin : undefined,
  }, buildType !== 'AAB_DEBUG');
  if (expect.sha256) {
    checks.push({ name: 'expected-sha256', ok: info.sha256 === expect.sha256.toLowerCase(), detail: `${info.sha256} vs ${expect.sha256}` });
  }
  return { ...info, checks, ok: checks.every((c) => c.ok) };
}

export async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}
