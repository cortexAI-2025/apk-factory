const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { resolveJava, javaTargetFromGradle, readGradleSources } = require('../dist/detection/java-version');
const { detectFramework } = require('../dist/detection/framework-detector');

async function project(t, files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'java-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [f, c] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await fs.writeFile(path.join(root, f), c);
  }
  return root;
}

test('plain AGP 8 project keeps JDK 17 (non-regression)', () => {
  const r = resolveJava({ agp: '8.7.0', gradle: '8.9' });
  assert.equal(r.java, 17);
  assert.equal(r.conflict, undefined);
});

test('Capacitor 8 selects JDK 21', () => {
  const r = resolveJava({ capacitorAndroid: '8.5.2', agp: '8.13.0', gradle: '8.14.3' });
  assert.equal(r.java, 21);
  assert.match(r.reasons.join(), /Capacitor 8/);
  assert.equal(r.conflict, undefined);
});

test('Capacitor 6 stays on JDK 17', () => {
  assert.equal(resolveJava({ capacitorAndroid: '^6.1.0' }).java, 17);
});

test('JavaVersion.VERSION_21 / jvmToolchain(21) in Gradle sources select JDK 21', () => {
  assert.equal(javaTargetFromGradle(['compileOptions { sourceCompatibility JavaVersion.VERSION_21 }']), 21);
  assert.equal(javaTargetFromGradle(['kotlin { jvmToolchain(21) }']), 21);
  assert.equal(resolveJava({}, ['kotlin { jvmToolchain(21) }']).java, 21);
  assert.equal(resolveJava({}, ['sourceCompatibility JavaVersion.VERSION_17']).java, 17);
});

test('explicit request is honoured and validated', () => {
  assert.equal(resolveJava({ agp: '8.7.0' }, [], '21').java, 21);
  assert.equal(resolveJava({ agp: '8.7.0' }, [], 'auto').java, 17);
  assert.throws(() => resolveJava({}, [], '11'), /Unsupported Java version/);
});

test('forcing JDK 17 on a Capacitor 8 project is reported as a conflict', () => {
  const r = resolveJava({ capacitorAndroid: '8.5.2' }, [], '17');
  assert.equal(r.java, 17);
  assert.match(r.conflict, /below the project's requirement/);
});

test('JDK 21 on a Gradle wrapper older than 8.5 is a conflict', () => {
  const r = resolveJava({ capacitorAndroid: '8.0.0', gradle: '8.4' });
  assert.equal(r.java, 21);
  assert.match(r.conflict, /Gradle 8.4 cannot run on JDK 21/);
});

test('Capacitor variables.gradle feeds compile/target/min SDK (UFUS layout)', async (t) => {
  const root = await project(t, {
    'package.json': JSON.stringify({ dependencies: { '@capacitor/android': '8.5.2', '@capacitor/core': '8.5.2' }, devDependencies: { '@capacitor/cli': '8.5.2' } }),
    'capacitor.config.json': JSON.stringify({ appId: 'pro.example.app', webDir: 'www' }),
    'www/index.html': '<html></html>',
    'android/gradlew': '#!/bin/sh',
    'android/settings.gradle': "include ':app'",
    'android/build.gradle': "buildscript { dependencies { classpath 'com.android.tools.build:gradle:8.13.0' } }\napply from: \"variables.gradle\"",
    'android/variables.gradle': 'ext {\n    minSdkVersion = 24\n    compileSdkVersion = 36\n    targetSdkVersion = 36\n}',
    'android/app/build.gradle': "android {\n compileSdk = rootProject.ext.compileSdkVersion\n defaultConfig { targetSdkVersion rootProject.ext.targetSdkVersion }\n}",
    'android/gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=https\\://services.gradle.org/distributions/gradle-8.14.3-all.zip',
  });
  const r = await detectFramework(root);
  assert.equal(r.framework, 'CAPACITOR');
  assert.equal(r.versions.compileSdk, 36);
  assert.equal(r.versions.targetSdk, 36);
  assert.equal(r.versions.minSdk, 24);
  assert.equal(r.versions.agp, '8.13.0');
  assert.equal(r.versions.gradle, '8.14.3');
  const j = resolveJava(r.versions, await readGradleSources(root, r.buildSystem.gradleRoot));
  assert.equal(j.java, 21);
  assert.equal(j.conflict, undefined);
});
