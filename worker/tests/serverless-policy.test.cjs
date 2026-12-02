const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { artifactChecks, normalizePermissions, normalizeSha256 } = require('../dist/cli/finalize');
const { capacitorServerUrl } = require('../dist/inspect/artifact-inspector');
const { backendRepoint } = require('../dist/engines/capacitor.engine');

const ROOT = path.join(__dirname, '..', '..');
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

// ── Confidentiality ──────────────────────────────────────────────────────────
const conf = (...a) => spawnSync('bash', [path.join(ROOT, 'scripts/serverless/check-confidentiality.sh'), ...a], { encoding: 'utf8' });

test('confidentiality: a private source builds only inside its own repository', () => {
  assert.equal(conf('private', 'AiWorkPay-SASU/afus-ma', 'AiWorkPay-SASU/afus-ma').status, 0);
  assert.equal(conf('private', 'AiWorkPay-SASU/afus-ma', 'aiworkpay-sasu/AFUS-MA').status, 0, 'case-insensitive');
  const r = conf('private', 'AiWorkPay-SASU/afus-ma', 'cortexAI-2025/apk-factory');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /workflow in AiWorkPay-SASU\/afus-ma/);
});

test('confidentiality: unreadable visibility fails closed; public sources build anywhere', () => {
  assert.equal(conf('unknown', 'x/private-or-missing', 'cortexAI-2025/apk-factory').status, 1);
  assert.equal(conf('public', 'cortexAI-2025/apk-factory', 'someone/else').status, 0);
  assert.equal(conf('weird', 'a/b', 'a/b').status, 1);
});

// ── Signing / verification checks ────────────────────────────────────────────
const OFFICIAL = 'a'.repeat(64);
const info = (over = {}) => ({
  sizeBytes: 10, zipIntegrity: true, packageName: 'pro.afusma.app', targetSdk: '36', debuggable: false,
  permissions: ['android.permission.CAMERA', 'android.permission.INTERNET'],
  capacitorServerUrl: 'https://ufus-recette-web.onrender.com',
  signature: { verified: true, schemes: ['v2'], signerSha256: [OFFICIAL], signerSubject: ['CN=AFUS, O=AFUS, L=Casablanca, C=MA'] },
  ...over,
});
const failed = (checks) => checks.filter((c) => !c.ok).map((c) => c.name).sort();

test('official signer: exact certificate match is required', () => {
  assert.deepEqual(failed(artifactChecks(info(), 'AAB', { signerSha256: OFFICIAL })), []);
  const other = info({ signature: { ...info().signature, signerSha256: ['b'.repeat(64)] } });
  assert.deepEqual(failed(artifactChecks(other, 'AAB', { signerSha256: OFFICIAL })), ['expected-signer']);
  const two = info({ signature: { ...info().signature, signerSha256: [OFFICIAL, 'b'.repeat(64)] } });
  assert.deepEqual(failed(artifactChecks(two, 'AAB', { signerSha256: OFFICIAL })), ['expected-signer'], 'a second signer is refused');
});

test('a release signed with the Android debug key is refused', () => {
  const dbg = info({ signature: { verified: true, schemes: ['v2'], signerSha256: ['c'.repeat(64)], signerSubject: ['C=US, O=Android, CN=Android Debug'] } });
  assert.deepEqual(failed(artifactChecks(dbg, 'RELEASE', {})), ['not-debug-key']);
  assert.deepEqual(failed(artifactChecks(dbg, 'DEBUG', {})), [], 'debug builds may use it');
});

test('required permissions and packaged backend origin', () => {
  const perms = normalizePermissions('CAMERA, ACCESS_FINE_LOCATION');
  assert.deepEqual(perms, ['android.permission.CAMERA', 'android.permission.ACCESS_FINE_LOCATION']);
  assert.deepEqual(failed(artifactChecks(info(), 'DEBUG', { permissions: perms })), ['required-permissions']);
  assert.deepEqual(failed(artifactChecks(info(), 'DEBUG', { backendOrigin: 'https://ufus-recette-web.onrender.com' })), []);
  assert.deepEqual(failed(artifactChecks(info(), 'DEBUG', { backendOrigin: 'https://afus-ma.pro' })), ['backend-origin']);
  assert.deepEqual(failed(artifactChecks(info({ capacitorServerUrl: undefined }), 'DEBUG', { backendOrigin: 'https://afus-ma.pro' })), ['backend-origin']);
});

test('fingerprints and packaged Capacitor config are parsed strictly', () => {
  assert.equal(normalizeSha256('AB:'.repeat(31) + 'AB'), 'ab'.repeat(32));
  assert.throws(() => normalizeSha256('1234'), /not a SHA-256/);
  assert.equal(capacitorServerUrl(Buffer.from('{"server":{"url":"https://x.example"}}')), 'https://x.example');
  assert.equal(capacitorServerUrl(Buffer.from('not json')), undefined);
  assert.equal(capacitorServerUrl(undefined), undefined);
});

// ── factory-finalize policy (end to end on the CLI) ──────────────────────────
function finalize(dir, args, env = {}) {
  const clean = { PATH: process.env.PATH, HOME: process.env.HOME, ...env };
  return spawnSync(process.execPath, [path.join(__dirname, '..', 'dist', 'cli', 'factory-finalize.js'), '--dir', dir, ...args], { encoding: 'utf8', env: clean });
}

test('finalize: a release is never signed with a generated key unless explicitly allowed', (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'build-report.json'), JSON.stringify({ status: 'BUILT', artifacts: ['app-release.aab'] }));
  fs.writeFileSync(path.join(dir, 'app-release.aab'), 'not really a bundle');
  const r = finalize(dir, ['--artifact', 'aab', '--mode', 'release']);
  assert.equal(r.status, 1, r.stderr);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'build-manifest.json'), 'utf8'));
  assert.equal(m.status, 'FAILED');
  assert.match(m.failure, /never signed with a generated key/);
  assert.equal(m.artifacts.length, 0);
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.sha256')), 'nothing is certified');
});

test('finalize: a failed or missing build report is never certified', (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'app-debug.apk'), 'x');
  let r = finalize(dir, ['--artifact', 'apk', '--mode', 'debug']);
  assert.equal(r.status, 1);
  assert.match(JSON.parse(fs.readFileSync(path.join(dir, 'build-manifest.json'), 'utf8')).failure, /no successful build report/);
  fs.writeFileSync(path.join(dir, 'build-report.json'), JSON.stringify({ status: 'FAILED', failure: 'BUILD: gradle' }));
  r = finalize(dir, ['--artifact', 'apk', '--mode', 'debug']);
  assert.equal(r.status, 1);
});

test('finalize: an unreadable artifact fails its checks (debug)', (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'build-report.json'), JSON.stringify({ status: 'BUILT', artifacts: ['app-debug.apk'] }));
  fs.writeFileSync(path.join(dir, 'app-debug.apk'), 'forged by the project');
  const r = finalize(dir, ['--artifact', 'apk', '--mode', 'debug']);
  assert.equal(r.status, 1);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'build-manifest.json'), 'utf8'));
  assert.equal(m.status, 'FAILED');
  const names = m.artifacts[0].checks.filter((c) => !c.ok).map((c) => c.name);
  assert.ok(names.includes('zip-integrity') && names.includes('signature'), names.join());
});

// ── Capacitor backend repointing ─────────────────────────────────────────────
function repoint(dir, url, hook) {
  fs.mkdirSync(path.join(dir, 'android/app/src/main/assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'android/app/src/main/assets/capacitor.config.json'),
    JSON.stringify({ appId: 'pro.afusma.app', server: { url: 'https://afus-ma.pro', allowNavigation: ['afus-ma.pro'], cleartext: true } }));
  if (hook) {
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts/set-server-url.mjs'), "import fs from 'node:fs'; fs.writeFileSync('hook-ran', process.env.CAP_SERVER_URL);");
  }
  return spawnSync('bash', ['-euo', 'pipefail', '-c', backendRepoint()], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, ...(url ? { APK_FACTORY_BACKEND_URL: url } : {}) } });
}
const cfg = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'android/app/src/main/assets/capacitor.config.json'), 'utf8'));

test('backend repoint: generic rewrite of the generated config only', (t) => {
  const dir = tmp(t);
  const r = repoint(dir, 'https://staging.example.org/path');
  assert.equal(r.status, 0, r.stderr);
  const c = cfg(dir);
  assert.equal(c.server.url, 'https://staging.example.org');
  assert.deepEqual(c.server.allowNavigation, ['staging.example.org']);
  assert.equal(c.server.cleartext, undefined);
});

test('backend repoint: plain http refused, nothing set means nothing changes, project hook wins', (t) => {
  assert.notEqual(repoint(tmp(t), 'http://staging.example.org').status, 0);
  const untouched = tmp(t);
  assert.equal(repoint(untouched, '').status, 0);
  assert.equal(cfg(untouched).server.url, 'https://afus-ma.pro');
  const hooked = tmp(t);
  assert.equal(repoint(hooked, 'https://staging.example.org', true).status, 0);
  assert.equal(fs.readFileSync(path.join(hooked, 'hook-ran'), 'utf8'), 'https://staging.example.org');
});

// ── Workflow isolation ───────────────────────────────────────────────────────
test('workflow: verify and sign jobs never check out or run the project; only sign sees the keystore', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github/workflows/universal-build.yml'), 'utf8');
  const job = (name) => {
    const start = yml.indexOf(`\n  ${name}:\n`);
    const next = yml.slice(start + 1).search(/\n  [a-z]+:\n/);
    return next < 0 ? yml.slice(start) : yml.slice(start, start + 1 + next);
  };
  const build = job('build'), verify = job('verify'), sign = job('sign');
  assert.ok(build.includes('path: source'));
  for (const j of [verify, sign]) {
    assert.ok(!/path: source|factory-build|npm (ci|install)[^\n]*source/.test(j), 'project code in a trusted job');
    assert.ok(/needs\.build\.outputs\.factory_sha/.test(j), 'trusted job pins the factory revision');
  }
  assert.ok(!/SIGNING_|KEYSTORE/.test(build) && !/SIGNING_|KEYSTORE/.test(verify), 'keystore outside the sign job');
  assert.ok(/environment: release-signing/.test(sign));
  assert.ok(/gradle\/actions\/wrapper-validation@[0-9a-f]{40}/.test(build), 'Gradle wrapper validated before building');
  assert.ok(build.indexOf('wrapper-validation') < build.indexOf('factory-build.js'));
  assert.ok(build.indexOf('check-confidentiality.sh') < build.indexOf('Checkout source'), 'confidentiality before checkout');
});

// Regression (self-test on debb649): Maven Central 429 failed a release build on the
// serverless path, which had none of the retry budget the Docker sandbox sets.
test('local runtime gives Gradle the same 429 retry budget as the Docker sandbox, once', async (t) => {
  const { ensureGradleRetries } = require('../dist/runtimes/local.runtime');
  const home = tmp(t);
  fs.writeFileSync(path.join(home, 'gradle.properties'), 'org.gradle.caching=true');
  await ensureGradleRetries(home);
  await ensureGradleRetries(home);
  const props = fs.readFileSync(path.join(home, 'gradle.properties'), 'utf8');
  assert.equal(props.match(/max\.tentatives=8/g).length, 1);
  assert.match(props, /^org\.gradle\.caching=true\nsystemProp\.org\.gradle\.internal\.repository\.max\.tentatives=8\nsystemProp\.org\.gradle\.internal\.repository\.initial\.backoff=1000\n$/);
});

// Regression (self-test on 0f7b9e0 and a local fresh-cache build): Maven Central answered
// 429 and 404 for existing files under load, even with 8 retries.
test('local runtime resolves Maven Central through the mirror, plugin portal kept, opt-out honoured', () => {
  const { mavenMirrorInitScript, MAVEN_CENTRAL_MIRROR } = require('../dist/runtimes/local.runtime');
  const s = mavenMirrorInitScript();
  assert.equal(MAVEN_CENTRAL_MIRROR, 'https://maven-central.storage-download.googleapis.com/maven2/');
  assert.match(s, /CENTRAL_HOSTS = \['repo\.maven\.apache\.org', 'repo1\.maven\.org'\]/);
  for (const scope of ['settings.pluginManagement.repositories.all(redirect)', 'settings.dependencyResolutionManagement.repositories.all(redirect)', 'buildscript.repositories.all(redirect)', '    repositories.all(redirect)']) {
    assert.ok(s.includes(scope), scope);
  }
  assert.ok(s.indexOf("name = 'ApkFactoryMavenCentralMirror'") < s.indexOf('settingsEvaluated'), 'mirror registered before the settings script runs');
  assert.match(s, /repos\.gradlePluginPortal\(\)/, 'default plugin portal kept when the project declares none');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'runtimes', 'local.runtime.ts'), 'utf8');
  assert.match(src, /APK_FACTORY_MAVEN_MIRROR === 'off'/);
});

// Regression (self-test on dc7c239): AGP does not sign bundleDebug output, so a debug AAB
// failed "signature". A debug bundle is checked for everything except the signature.
test('debug AAB: no signature requirement, every other check still applies', () => {
  const unsigned = info({ signature: { verified: false, schemes: [], signerSha256: [], signerSubject: [], detail: 'AAB is not signed' } });
  assert.deepEqual(failed(artifactChecks(unsigned, 'AAB_DEBUG', { packageName: 'pro.afusma.app' }, false)), []);
  assert.deepEqual(failed(artifactChecks(unsigned, 'AAB_DEBUG', { packageName: 'other.app' }, false)), ['expected-package']);
  assert.deepEqual(failed(artifactChecks(unsigned, 'AAB', {})), ['signature'], 'a release bundle still needs one');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli', 'factory-finalize.ts'), 'utf8');
  assert.match(src, /inspectAll\(files, buildType, expect, !unsignedDebugBundle\)/);
});
