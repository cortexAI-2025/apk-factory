// Version handling: request validation, per-engine flags, finalization checks.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const v = require('../dist/versioning');
const { artifactChecks } = require('../dist/cli/finalize');

test('versionCode: positive integer up to the Play maximum', () => {
  assert.equal(v.parseVersionCode('106'), 106);
  assert.equal(v.parseVersionCode(''), undefined);
  assert.equal(v.parseVersionCode(undefined), undefined);
  assert.equal(v.parseVersionCode('2100000000'), 2100000000);
  for (const bad of ['0', '-1', '1.5', '106 ', '01', '2100000001', '1e3', '106;rm -rf /', '$(id)']) {
    assert.throws(() => v.parseVersionCode(bad), /version code/, bad);
  }
});

test('versionName: safe characters only (no shell or Gradle injection)', () => {
  assert.equal(v.parseVersionName('1.0.0-rc.6'), '1.0.0-rc.6');
  assert.equal(v.parseVersionName('2.1+build.7'), '2.1+build.7');
  for (const bad of ['', ' 1.0', '1.0 -Pfoo=bar', '1;id', '$(id)', '`id`', '.1', 'a'.repeat(65)]) {
    if (bad === '') { assert.equal(v.parseVersionName(bad), undefined); continue; }
    assert.throws(() => v.parseVersionName(bad), /version name/, bad);
  }
});

test('Gradle engines: factory init script through the Variant API (APK and AAB)', () => {
  const s = v.versionInitScript(106, '1.0.0-rc.6');
  assert.match(s, /def apkFactoryVersionCode = 106\n/);
  assert.match(s, /def apkFactoryVersionName = '1\.0\.0-rc\.6'\n/);
  assert.match(s, /plugins\.withId\('com\.android\.application'\)/);
  assert.match(s, /onVariants\(components\.selector\(\)\.all\(\)\)/);
  assert.match(s, /output\.versionCode\.set\(apkFactoryVersionCode\)/);
  assert.match(v.versionInitScript(7, undefined), /def apkFactoryVersionName = null/);
  assert.equal(v.versionInitScript(undefined, undefined), undefined);
  assert.throws(() => v.versionInitScript(1, "1.0'); println('x"), /version name/);
  assert.throws(() => v.versionInitScript(0, undefined), /version code/);
});

test('Flutter uses its own flags', () => {
  assert.deepEqual(v.flutterVersionArgs(106, '1.0.0'), ['--build-number=106', '--build-name=1.0.0']);
  assert.deepEqual(v.flutterVersionArgs(undefined, undefined), []);
});

const info = (over = {}) => ({
  sizeBytes: 10, zipIntegrity: true, packageName: 'pro.afusma.app', versionCode: '106', versionName: '1.0.0-rc.6',
  targetSdk: '36', debuggable: false, permissions: [],
  signature: { verified: true, schemes: ['v2'], signerSha256: ['a'.repeat(64)], signerSubject: ['CN=UFUS'] },
  ...over,
});
const failed = (checks) => checks.filter((c) => !c.ok).map((c) => c.name);

test('finalization: expected version code and name', () => {
  assert.deepEqual(failed(artifactChecks(info(), 'AAB', { versionCode: 106, versionName: '1.0.0-rc.6' })), []);
  assert.deepEqual(failed(artifactChecks(info({ versionCode: '1' }), 'AAB', { versionCode: 106 })), ['expected-version-code']);
  assert.deepEqual(failed(artifactChecks(info({ versionName: '1.0.0' }), 'AAB', { versionName: '1.0.0-rc.6' })), ['expected-version-name']);
});

test('finalization: no version regression (Android refuses downgrades, Play refuses reuse)', () => {
  assert.deepEqual(failed(artifactChecks(info(), 'RELEASE', { minVersionCode: 105 })), []);
  assert.deepEqual(failed(artifactChecks(info({ versionCode: '105' }), 'RELEASE', { minVersionCode: 105 })), ['version-code-increases']);
  assert.deepEqual(failed(artifactChecks(info({ versionCode: '1' }), 'RELEASE', { minVersionCode: 105 })), ['version-code-increases']);
  assert.deepEqual(failed(artifactChecks(info({ versionCode: undefined }), 'RELEASE', { minVersionCode: 105 })), ['version-code-increases']);
});

test('finalization: official package and signer are enforced together with the version', () => {
  const expect = { packageName: 'pro.afusma.app', signerSha256: 'a'.repeat(64), minVersionCode: 105 };
  assert.deepEqual(failed(artifactChecks(info(), 'AAB', expect)), []);
  assert.deepEqual(failed(artifactChecks(info({ packageName: 'com.other' }), 'AAB', expect)), ['expected-package']);
  const otherKey = info({ signature: { verified: true, schemes: ['v2'], signerSha256: ['b'.repeat(64)], signerSubject: ['CN=X'] } });
  assert.deepEqual(failed(artifactChecks(otherKey, 'AAB', expect)), ['expected-signer']);
});
