/** Shared by the serverless CLIs: request mapping, artifact checks, manifest helpers. */
import * as fs from 'fs/promises';
import * as path from 'path';
import { inspectArtifact, ArtifactInfo } from '../inspect/artifact-inspector';

export type BuildType = 'DEBUG' | 'RELEASE' | 'AAB' | 'AAB_DEBUG';
export interface Check { name: string; ok: boolean; detail: string }
export interface Expectations {
  packageName?: string;
  targetSdk?: number;
  /** SHA-256 of the signing certificate the artifact must carry (lowercase hex, no colons). */
  signerSha256?: string;
  /** Permissions that must be declared (android.permission.X or a full custom name). */
  permissions?: string[];
  /** Origin the packaged Capacitor config must point to (https://host[:port]). */
  backendOrigin?: string;
  /** Exact versionCode / versionName the artifact must carry. */
  versionCode?: number;
  versionName?: string;
  /** Last versionCode already released: the artifact must be strictly greater (Android refuses downgrades, Play refuses reuse). */
  minVersionCode?: number;
}
export type InspectedArtifact = ArtifactInfo & { checks: Check[] };

export const MANIFEST = 'build-manifest.json';
export const BUILD_REPORT = 'build-report.json';

export function toBuildType(artifact: string, mode: string): BuildType {
  const a = artifact.toLowerCase(), m = mode.toLowerCase();
  if (!['apk', 'aab'].includes(a)) throw new Error(`--artifact must be apk or aab (got "${artifact}")`);
  if (!['debug', 'release'].includes(m)) throw new Error(`--mode must be debug or release (got "${mode}")`);
  if (a === 'aab') return m === 'release' ? 'AAB' : 'AAB_DEBUG';
  return m === 'release' ? 'RELEASE' : 'DEBUG';
}

export const isRelease = (t: BuildType) => t === 'RELEASE' || t === 'AAB';

export function normalizeSha256(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const hex = v.replace(/[:\s]/g, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`not a SHA-256 certificate fingerprint: ${v}`);
  return hex;
}

export function normalizePermissions(list: string | undefined): string[] {
  return (list || '').split(',').map((p) => p.trim()).filter(Boolean)
    .map((p) => (p.includes('.') ? p : `android.permission.${p}`));
}

const ANDROID_DEBUG_SUBJECT = /CN=Android Debug\b/;

/** Post-build checks. Any failed check fails the build; nothing is downgraded to a warning. */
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
    if (isRelease(buildType)) {
      const debugKey = info.signature.signerSubject.some((s) => ANDROID_DEBUG_SUBJECT.test(s));
      checks.push({ name: 'not-debug-key', ok: !debugKey, detail: debugKey ? 'release signed with the Android debug key' : (info.signature.signerSubject[0] || 'no subject') });
    }
    if (expect.signerSha256) {
      const got = info.signature.signerSha256;
      checks.push({ name: 'expected-signer', ok: got.length === 1 && got[0] === expect.signerSha256, detail: `${got.join(',') || 'none'} vs ${expect.signerSha256}` });
    }
  }
  if (isRelease(buildType)) {
    checks.push({ name: 'not-debuggable', ok: info.debuggable === false, detail: info.debuggable ? 'release artifact is debuggable' : 'android:debuggable absent' });
  }
  if (expect.packageName) {
    checks.push({ name: 'expected-package', ok: info.packageName === expect.packageName, detail: `${info.packageName} vs ${expect.packageName}` });
  }
  if (expect.targetSdk) {
    checks.push({ name: 'expected-target-sdk', ok: info.targetSdk === String(expect.targetSdk), detail: `${info.targetSdk} vs ${expect.targetSdk}` });
  }
  if (expect.permissions && expect.permissions.length) {
    const missing = expect.permissions.filter((p) => !info.permissions.includes(p));
    checks.push({ name: 'required-permissions', ok: missing.length === 0, detail: missing.length ? `missing ${missing.join(', ')}` : expect.permissions.join(', ') });
  }
  if (expect.versionCode !== undefined) {
    checks.push({ name: 'expected-version-code', ok: info.versionCode === String(expect.versionCode), detail: `${info.versionCode ?? 'none'} vs ${expect.versionCode}` });
  }
  if (expect.versionName !== undefined) {
    checks.push({ name: 'expected-version-name', ok: info.versionName === expect.versionName, detail: `${info.versionName ?? 'none'} vs ${expect.versionName}` });
  }
  if (expect.minVersionCode !== undefined) {
    const got = Number(info.versionCode);
    checks.push({
      name: 'version-code-increases',
      ok: Number.isInteger(got) && got > expect.minVersionCode,
      detail: `${info.versionCode ?? 'none'} must be > ${expect.minVersionCode} (last released)`,
    });
  }
  if (expect.backendOrigin) {
    let origin = '';
    try { origin = info.capacitorServerUrl ? new URL(info.capacitorServerUrl).origin : ''; } catch { origin = ''; }
    checks.push({ name: 'backend-origin', ok: origin === expect.backendOrigin, detail: `${info.capacitorServerUrl || 'no packaged Capacitor server.url'} vs ${expect.backendOrigin}` });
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
