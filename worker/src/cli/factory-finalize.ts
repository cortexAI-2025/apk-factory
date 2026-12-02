/**
 * Trusted finalization, run on a machine that never executed project code:
 * signs release artifacts with the supplied keystore, inspects every artifact,
 * runs the checks against expectations given on the command line (never read from
 * the build output), and writes build-manifest.json. build-report.json from the
 * build machine is copied into the manifest as untrusted information only.
 *
 *   KEYSTORE_PATH=… KEYSTORE_PASSWORD=… KEYSTORE_ALIAS=… [KEY_PASSWORD=…]
 *   node worker/dist/cli/factory-finalize.js --dir out --artifact aab --mode release
 *        [--expect-package id] [--expect-target-sdk 36] [--expect-signer-sha256 hex]
 *        [--require-permissions CAMERA,INTERNET] [--expect-backend-origin https://host]
 *        [--source-repo o/r --source-ref sha --source-dir d] [--allow-ephemeral-key true]
 *        [--expect-version-code 106] [--expect-version-name 1.0.0] [--min-version-code 105]
 *
 * A release is never signed with a generated key unless --allow-ephemeral-key true.
 */
import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { redact } from '../security/redact';
import { parseVersionCode, parseVersionName } from '../versioning';
import {
  BUILD_REPORT, MANIFEST, BuildType, Expectations, inspectAll, isRelease, normalizePermissions,
  normalizeSha256, parseArgs, toBuildType,
} from './finalize';

const run = promisify(execFile);

/** SHA-256 of the certificate behind KEYSTORE_ALIAS, read with keytool (password through the environment). */
export async function keystoreCertSha256(file: string, alias: string): Promise<string> {
  const { stdout } = await run('keytool', ['-list', '-v', '-keystore', file, '-alias', alias, '-storepass:env', 'KEYSTORE_PASSWORD'], { env: process.env });
  const m = stdout.match(/SHA256:\s*([0-9A-F:]{95})/);
  if (!m) throw new Error('could not read the keystore certificate fingerprint');
  return m[1].replace(/:/g, '').toLowerCase();
}

async function artifactFiles(dir: string, buildType: BuildType): Promise<string[]> {
  const ext = buildType === 'AAB' || buildType === 'AAB_DEBUG' ? '.aab' : '.apk';
  const names = (await fs.readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.endsWith(ext))
    .map((e) => path.join(dir, e.name))
    .sort();
  return names;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dir) throw new Error('usage: --dir <build output dir> --artifact apk|aab --mode debug|release');
  const dir = path.resolve(args.dir);
  const buildType = toBuildType(args.artifact || 'apk', args.mode || 'debug');
  const release = isRelease(buildType);
  const allowEphemeral = args['allow-ephemeral-key'] === 'true';
  const keystore = process.env.KEYSTORE_PATH || '';

  let report: any = null;
  try { report = JSON.parse(await fs.readFile(path.join(dir, BUILD_REPORT), 'utf8')); } catch { report = null; }

  const expect: Expectations = {
    packageName: args['expect-package'] || undefined,
    targetSdk: args['expect-target-sdk'] ? parseInt(args['expect-target-sdk'], 10) : undefined,
    signerSha256: normalizeSha256(args['expect-signer-sha256']),
    permissions: normalizePermissions(args['require-permissions']),
    backendOrigin: args['expect-backend-origin'] ? new URL(args['expect-backend-origin']).origin : undefined,
    versionCode: parseVersionCode(args['expect-version-code'], '--expect-version-code'),
    versionName: parseVersionName(args['expect-version-name']),
    minVersionCode: parseVersionCode(args['min-version-code'], '--min-version-code'),
  };
  if (expect.versionCode !== undefined && expect.minVersionCode !== undefined && expect.versionCode <= expect.minVersionCode) {
    throw new Error(`--expect-version-code ${expect.versionCode} must be greater than --min-version-code ${expect.minVersionCode}`);
  }

  let failure: string | undefined;
  // AGP does not sign a debug bundle: bundletool signs the APKs it extracts at install time.
  const unsignedDebugBundle = buildType === 'AAB_DEBUG';
  let signing: Record<string, unknown> = unsignedDebugBundle
    ? { kind: 'unsigned-debug-bundle', note: 'debug AAB: not signed by Gradle; bundletool signs the extracted APKs with the debug key at install time' }
    : { kind: 'debug-key', note: 'Android debug key: installable for testing, never accepted by Google Play' };
  let files: string[] = [];
  let throwAwayDir: string | undefined;

  try {
    if (!report || report.status !== 'BUILT') {
      failure = `BUILD: ${report?.failure || 'no successful build report'}`;
    } else {
      files = await artifactFiles(dir, buildType);
      if (files.length === 0) failure = `OUTPUT: no ${buildType} artifact in the build output`;
    }

    if (!failure && release) {
      if (!keystore && !allowEphemeral) {
        failure = 'SIGNING: no keystore supplied; a release is never signed with a generated key unless allow_ephemeral_key is set';
      } else {
        let keystoreSha: string | undefined;
        if (keystore) {
          keystoreSha = await keystoreCertSha256(keystore, process.env.KEYSTORE_ALIAS || 'apk-factory');
          if (expect.signerSha256 && expect.signerSha256 !== keystoreSha) {
            failure = `SIGNING: keystore certificate ${keystoreSha} is not the expected ${expect.signerSha256}`;
          }
          expect.signerSha256 = keystoreSha;
          signing = { kind: 'provided-keystore', keystoreCertSha256: keystoreSha, note: 'signed on the isolated signing machine with the keystore supplied as a secret' };
        } else {
          throwAwayDir = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-factory-sign-'));
          process.env.APK_FACTORY_KEY_DIR = throwAwayDir;
          signing = { kind: 'ephemeral-generated-key', note: 'explicitly allowed: throw-away key generated for this run and deleted; never upload to Google Play' };
        }
        if (!failure) {
          const { signReleaseArtifact } = await import('../signing/release-signing');
          const signed: string[] = [];
          for (const built of files) {
            const r = await signReleaseArtifact(built);
            const target = path.join(dir, path.basename(built).replace(/-unsigned(\.apk)$/, '$1'));
            if (r.path !== target) {
              await fs.copyFile(r.path, target);
              if (r.path !== built) await fs.rm(path.dirname(r.path), { recursive: true, force: true }).catch(() => {});
            }
            if (target !== built) await fs.rm(built, { force: true });
            process.stdout.write(`[sign] ${path.basename(target)}: ${r.action}\n`);
            signed.push(target);
          }
          files = signed;
        }
      }
    }
  } finally {
    if (throwAwayDir) await fs.rm(throwAwayDir, { recursive: true, force: true });
  }

  const inspected = failure ? [] : await inspectAll(files, buildType, expect, !unsignedDebugBundle);
  for (const a of inspected) {
    for (const c of a.checks) process.stdout.write(`[check] ${a.file} ${c.name}: ${c.ok ? 'PASS' : 'FAIL'} — ${c.detail}\n`);
    if (!failure && a.checks.some((c) => !c.ok)) failure = 'CHECKS: artifact failed verification';
  }

  const manifest = {
    schema: 'apk-factory/build-manifest@2',
    status: failure ? 'FAILED' : 'SUCCESS',
    failure,
    source: {
      repository: args['source-repo'] || null,
      commit: args['source-ref'] || null,
      directory: args['source-dir'] || null,
    },
    request: { artifact: (args.artifact || 'apk').toLowerCase(), mode: (args.mode || 'debug').toLowerCase(), buildType, expect },
    signing,
    artifacts: inspected,
    verifiedAt: new Date().toISOString(),
    verifiedOn: 'machine that did not run project code',
    buildReport: report,
    ci: process.env.GITHUB_ACTIONS ? {
      repository: process.env.GITHUB_REPOSITORY,
      workflowRef: process.env.GITHUB_WORKFLOW_REF,
      runId: process.env.GITHUB_RUN_ID,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      factorySha: process.env.APK_FACTORY_SHA || null,
    } : undefined,
  };
  await fs.writeFile(path.join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`${failure ? `FINALIZE FAILED — ${failure}` : `FINALIZE SUCCESS — ${inspected.map((a) => `${a.file} ${a.sha256}`).join(', ')}`}\n`);
  return failure ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    process.stderr.write(`factory-finalize: ${redact(err?.message || String(err))}\n`);
    process.exit(2);
  });
}
