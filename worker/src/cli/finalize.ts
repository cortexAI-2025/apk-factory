/** Shared by factory-build and factory-sign: inspect artifacts, run checks, write manifest files. */
import * as fs from 'fs/promises';
import * as path from 'path';
import { inspectArtifact, ArtifactInfo } from '../inspect/artifact-inspector';

export type BuildType = 'DEBUG' | 'RELEASE' | 'AAB';
export interface Check { name: string; ok: boolean; detail: string }
export interface Expectations { packageName?: string; targetSdk?: number }
export type InspectedArtifact = ArtifactInfo & { checks: Check[] };

export const MANIFEST = 'build-manifest.json';

export function toBuildType(artifact: string, mode: string): BuildType {
  const a = artifact.toLowerCase(), m = mode.toLowerCase();
  if (!['apk', 'aab'].includes(a)) throw new Error(`--artifact must be apk or aab (got "${artifact}")`);
  if (!['debug', 'release'].includes(m)) throw new Error(`--mode must be debug or release (got "${mode}")`);
  if (a === 'aab' && m === 'debug') throw new Error('AAB is produced in release mode only (Play upload format)');
  if (a === 'aab') return 'AAB';
  return m === 'release' ? 'RELEASE' : 'DEBUG';
}

/** Post-build checks. A failed check fails the build; nothing is downgraded to a warning. */
export function artifactChecks(info: ArtifactInfo, buildType: BuildType, expect: Expectations, signed = true): Check[] {
  const checks: Check[] = [
    { name: 'non-empty', ok: info.sizeBytes > 0, detail: `${info.sizeBytes} bytes` },
    { name: 'zip-integrity', ok: info.zipIntegrity, detail: info.zipIntegrity ? 'unzip -t OK' : 'archive is corrupt' },
    { name: 'manifest-readable', ok: Boolean(info.packageName), detail: info.packageName || 'package name not readable' },
  ];
  if (signed) {
    checks.push({
      name: 'signature',
      ok: info.signature.verified,
      detail: info.signature.verified
        ? `${info.signature.schemes.join(',')} ${info.signature.signerSha256[0] || ''}`.trim()
        : (info.signature.detail || 'not verified'),
    });
  }
  if (buildType !== 'DEBUG') {
    checks.push({ name: 'not-debuggable', ok: info.debuggable === false, detail: info.debuggable ? 'release artifact is debuggable' : 'android:debuggable absent' });
  }
  if (expect.packageName) {
    checks.push({ name: 'expected-package', ok: info.packageName === expect.packageName, detail: `${info.packageName} vs ${expect.packageName}` });
  }
  if (expect.targetSdk) {
    checks.push({ name: 'expected-target-sdk', ok: info.targetSdk === String(expect.targetSdk), detail: `${info.targetSdk} vs ${expect.targetSdk}` });
  }
  return checks;
}

export async function inspectAll(files: string[], buildType: BuildType, expect: Expectations, signed: boolean): Promise<InspectedArtifact[]> {
  const out: InspectedArtifact[] = [];
  for (const file of files) {
    const info = await inspectArtifact(file);
    await fs.writeFile(`${file}.sha256`, `${info.sha256}  ${path.basename(file)}\n`);
    out.push({ ...info, checks: artifactChecks(info, buildType, expect, signed) });
  }
  return out;
}

export function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) throw new Error(`unexpected argument "${k}"`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`missing value for ${k}`);
    out[k.slice(2)] = v;
    i++;
  }
  return out;
}

export function signingSummary(buildType: BuildType, keystoreProvided: boolean) {
  if (buildType === 'DEBUG') {
    return { kind: 'debug-key', note: 'Android debug key: installable for testing, never accepted by Google Play' };
  }
  return keystoreProvided
    ? { kind: 'provided-keystore', note: 'signed in the isolated signing job with the keystore supplied as a secret' }
    : { kind: 'ephemeral-generated-key', note: 'no keystore secret: signed with a throw-away key generated for this run; do not upload to Google Play' };
}
