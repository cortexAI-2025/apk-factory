/**
 * Isolated signing step: signs the release artifacts that factory-build left unsigned
 * (--defer-signing true), then re-inspects and re-checks them. Runs in a job that
 * never executes project code, so the keystore secret is never visible to a build.
 *
 *   KEYSTORE_PATH=… KEYSTORE_PASSWORD=… [KEYSTORE_ALIAS=…] [KEY_PASSWORD=…]
 *   node worker/dist/cli/factory-sign.js --dir <build output dir>
 *
 * Without KEYSTORE_PATH a throw-away key is generated and the manifest says so.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { redact } from '../security/redact';
import { MANIFEST, inspectAll, parseArgs, signingSummary, BuildType } from './finalize';

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dir) throw new Error('usage: --dir <build output dir>');
  const dir = path.resolve(args.dir);
  // No keystore secret: a key generated for this run only, deleted afterwards.
  const throwAwayDir = process.env.KEYSTORE_PATH ? undefined : await fs.mkdtemp(path.join(os.tmpdir(), 'apk-factory-sign-'));
  if (throwAwayDir) process.env.APK_FACTORY_KEY_DIR = throwAwayDir;
  try {
    return await signAll(dir);
  } finally {
    if (throwAwayDir) await fs.rm(throwAwayDir, { recursive: true, force: true });
  }
}

async function signAll(dir: string): Promise<number> {
  const { signReleaseArtifact } = await import('../signing/release-signing');

  const manifest = JSON.parse(await fs.readFile(path.join(dir, MANIFEST), 'utf8'));
  if (manifest.status !== 'BUILT_UNSIGNED') {
    throw new Error(`nothing to sign: manifest status is ${manifest.status}`);
  }
  const buildType: BuildType = manifest.request.buildType;
  const files: string[] = [];
  for (const a of manifest.artifacts as Array<{ file: string }>) {
    const built = path.join(dir, path.basename(a.file));
    const signed = await signReleaseArtifact(built);
    // AGP names an unsigned release "app-release-unsigned.apk": drop the suffix once signed.
    const file = path.join(dir, path.basename(built).replace(/-unsigned(\.apk)$/, '$1'));
    if (signed.path !== file) {
      await fs.copyFile(signed.path, file);
      if (signed.path !== built) await fs.rm(path.dirname(signed.path), { recursive: true, force: true }).catch(() => {});
    }
    if (file !== built) await fs.rm(built, { force: true });
    await fs.rm(`${built}.sha256`, { force: true });
    process.stdout.write(`[sign] ${path.basename(file)}: ${signed.action} (${signed.source})\n`);
    files.push(file);
  }

  const inspected = await inspectAll(files, buildType, manifest.request.expect || {}, true);
  let failure: string | undefined;
  for (const a of inspected) {
    for (const c of a.checks) process.stdout.write(`[check] ${a.file} ${c.name}: ${c.ok ? 'PASS' : 'FAIL'} — ${c.detail}\n`);
    if (a.checks.some((c) => !c.ok)) failure = 'CHECKS: signed artifact failed post-build checks';
  }
  manifest.status = failure ? 'FAILED' : 'SUCCESS';
  manifest.failure = failure;
  manifest.signing = signingSummary(buildType, Boolean(process.env.KEYSTORE_PATH));
  manifest.artifacts = inspected;
  manifest.signedAt = new Date().toISOString();
  await fs.writeFile(path.join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  return failure ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    process.stderr.write(`factory-sign: ${redact(err?.message || String(err))}\n`);
    process.exit(2);
  });
}
