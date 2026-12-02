/**
 * Reads what a built APK/AAB actually contains: package, version, SDK levels,
 * permissions, debuggable flag, signature. Uses the SDK tools (aapt2, apksigner)
 * for APKs and decodes the protobuf manifest for AABs (aapt2 cannot read an AAB).
 */
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';

const run = promisify(execFile);

export interface SignatureInfo {
  verified: boolean;
  schemes: string[];
  signerSha256: string[];
  signerSubject: string[];
  detail?: string;
}

export interface ArtifactInfo {
  file: string;
  kind: 'apk' | 'aab';
  sizeBytes: number;
  sha256: string;
  zipIntegrity: boolean;
  packageName?: string;
  versionName?: string;
  versionCode?: string;
  minSdk?: string;
  targetSdk?: string;
  compileSdk?: string;
  permissions: string[];
  debuggable?: boolean;
  signature: SignatureInfo;
  /** server.url of a packaged Capacitor config (assets/capacitor.config.json), when present. */
  capacitorServerUrl?: string;
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    fs.createReadStream(file).on('data', (c) => hash.update(c)).on('end', () => resolve()).on('error', reject);
  });
  return hash.digest('hex');
}

/** Newest build-tools binary (aapt2/apksigner) under ANDROID_HOME. */
export function sdkTool(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const home of [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, '/opt/android-sdk']) {
    if (!home) continue;
    const dir = path.join(home, 'build-tools');
    let versions: string[] = [];
    try { versions = fs.readdirSync(dir); } catch { continue; }
    versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) {
      const bin = path.join(dir, v, name);
      if (fs.existsSync(bin)) return bin;
    }
  }
  return undefined;
}

async function tryRun(cmd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await run(cmd, args, { maxBuffer: 32 * 1024 * 1024 });
    return { ok: true, out: `${stdout}${stderr}` };
  } catch (err: any) {
    return { ok: false, out: `${err.stdout || ''}${err.stderr || ''}${err.message || ''}` };
  }
}

/** Fields of `aapt2 dump badging`. Exported for tests. */
export function parseBadging(out: string): Partial<ArtifactInfo> & { permissions: string[] } {
  const pkg = out.match(/^package: name='([^']*)' versionCode='([^']*)' versionName='([^']*)'(?:.*compileSdkVersion='([^']*)')?/m);
  const permissions = [...out.matchAll(/^uses-permission(?:-sdk-23)?: name='([^']+)'/gm)].map((m) => m[1]);
  return {
    packageName: pkg?.[1],
    versionCode: pkg?.[2],
    versionName: pkg?.[3],
    compileSdk: pkg?.[4],
    minSdk: out.match(/^(?:minSdkVersion|sdkVersion):'([^']+)'/m)?.[1],
    targetSdk: out.match(/^targetSdkVersion:'([^']+)'/m)?.[1],
    debuggable: /^application-debuggable/m.test(out),
    permissions: [...new Set(permissions)].sort(),
  };
}

/** Fields of `apksigner verify --print-certs -v`. Exported for tests. */
export function parseApksigner(out: string, ok: boolean): SignatureInfo {
  const schemes = [...out.matchAll(/Verified using (v[\d.]+) scheme \(([^)]*)\): true/g)].map((m) => m[1]);
  return {
    verified: ok && /^Verifies$/m.test(out),
    schemes,
    signerSha256: [...out.matchAll(/certificate SHA-256 digest: ([0-9a-f]+)/g)].map((m) => m[1]),
    signerSubject: [...out.matchAll(/certificate DN: (.+)$/gm)].map((m) => m[1].trim()),
    detail: ok ? undefined : out.split('\n').find((l) => /ERROR|DOES NOT VERIFY/.test(l)) || 'apksigner failed',
  };
}

// ── AAB protobuf manifest (aapt.pb.XmlNode) ──────────────────────────────────
function readVarint(buf: Buffer, pos: number): [number, number] {
  let result = 0, shift = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error('truncated varint');
    const b = buf[pos++];
    result += (b & 0x7f) * 2 ** shift;
    if (!(b & 0x80)) return [result, pos];
    shift += 7;
    if (shift > 63) throw new Error('varint too long');
  }
}

function fields(buf: Buffer): Map<number, Buffer[]> {
  const out = new Map<number, Buffer[]>();
  let pos = 0;
  while (pos < buf.length) {
    let tag: number; [tag, pos] = readVarint(buf, pos);
    const field = Math.floor(tag / 8), wire = tag % 8;
    if (wire === 0) { [, pos] = readVarint(buf, pos); }
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire === 2) {
      let len: number; [len, pos] = readVarint(buf, pos);
      if (pos + len > buf.length) throw new Error('truncated field');
      if (!out.has(field)) out.set(field, []);
      out.get(field)!.push(buf.subarray(pos, pos + len));
      pos += len;
    } else throw new Error(`unsupported wire type ${wire}`);
  }
  return out;
}

interface PbElement { name: string; attrs: Record<string, string>; children: PbElement[] }

function element(node: Buffer): PbElement | undefined {
  const el = fields(node).get(1)?.[0];
  if (!el) return undefined;
  const f = fields(el);
  const attrs: Record<string, string> = {};
  for (const a of f.get(4) || []) {
    const af = fields(a);
    const name = af.get(2)?.[0]?.toString('utf8');
    if (name) attrs[name] = af.get(3)?.[0]?.toString('utf8') ?? '';
  }
  const children = (f.get(5) || []).map(element).filter((c): c is PbElement => Boolean(c));
  return { name: f.get(3)?.[0]?.toString('utf8') || '', attrs, children };
}

/** package/version/SDK/permissions/debuggable from an AAB's base/manifest/AndroidManifest.xml. */
export function parseAabManifest(buf: Buffer): Partial<ArtifactInfo> & { permissions: string[] } {
  const root = element(buf);
  if (!root || root.name !== 'manifest') throw new Error('not an AAB manifest');
  const sdk = root.children.find((c) => c.name === 'uses-sdk');
  const app = root.children.find((c) => c.name === 'application');
  const permissions = root.children
    .filter((c) => c.name === 'uses-permission' || c.name === 'uses-permission-sdk-23')
    .map((c) => c.attrs.name)
    .filter(Boolean);
  return {
    packageName: root.attrs.package,
    versionName: root.attrs.versionName,
    versionCode: root.attrs.versionCode,
    compileSdk: root.attrs.compileSdkVersion,
    minSdk: sdk?.attrs.minSdkVersion,
    targetSdk: sdk?.attrs.targetSdkVersion,
    debuggable: app?.attrs.debuggable === 'true',
    permissions: [...new Set(permissions)].sort(),
  };
}

/**
 * `jarsigner -verify` verdict. Not `-strict`: Android upload keys are self-signed by
 * design and -strict fails every one of them. Only the exact "jar verified." line
 * counts ("jar verified, with signer errors." and "jar is unsigned." do not).
 */
export function jarsignerVerified(out: string, ok: boolean): boolean {
  return ok && /^jar verified\.$/m.test(out);
}

async function aabSignature(file: string): Promise<SignatureInfo> {
  const r = await tryRun('keytool', ['-printcert', '-jarfile', file]);
  const sha = [...r.out.matchAll(/SHA256: ([0-9A-F:]+)/g)].map((m) => m[1].replace(/:/g, '').toLowerCase());
  const subject = [...r.out.matchAll(/Owner: (.+)$/gm)].map((m) => m[1].trim());
  const v = await tryRun('jarsigner', ['-verify', file]);
  return {
    verified: r.ok && sha.length > 0 && jarsignerVerified(v.out, v.ok),
    schemes: sha.length ? ['jar'] : [],
    signerSha256: sha,
    signerSubject: subject,
    detail: sha.length ? undefined : 'AAB is not signed',
  };
}

function unzipEntry(file: string, entry: string): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    execFile('unzip', ['-p', file, entry], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => resolve(err ? undefined : (stdout as Buffer)));
  });
}

/** server.url from a packaged capacitor.config.json; undefined when absent or unreadable. Exported for tests. */
export function capacitorServerUrl(raw: Buffer | undefined): string | undefined {
  if (!raw || raw.length === 0) return undefined;
  try {
    const url = JSON.parse(raw.toString('utf8'))?.server?.url;
    return typeof url === 'string' ? url : undefined;
  } catch {
    return undefined;
  }
}

export async function inspectArtifact(file: string): Promise<ArtifactInfo> {
  const kind = file.toLowerCase().endsWith('.aab') ? 'aab' : 'apk';
  const stat = await fsp.stat(file);
  const zip = await tryRun('unzip', ['-tqq', file]);
  const base: ArtifactInfo = {
    file: path.basename(file),
    kind,
    sizeBytes: stat.size,
    sha256: await sha256File(file),
    zipIntegrity: zip.ok,
    permissions: [],
    signature: { verified: false, schemes: [], signerSha256: [], signerSubject: [] },
  };

  if (kind === 'apk') {
    const aapt2 = sdkTool('aapt2');
    if (aapt2) {
      const b = await tryRun(aapt2, ['dump', 'badging', file]);
      if (b.ok) Object.assign(base, parseBadging(b.out));
    }
    const apksigner = sdkTool('apksigner');
    if (apksigner) {
      const s = await tryRun(apksigner, ['verify', '--print-certs', '-v', file]);
      base.signature = parseApksigner(s.out, s.ok);
    } else {
      base.signature.detail = 'apksigner not found';
    }
  } else {
    const raw = await unzipEntry(file, 'base/manifest/AndroidManifest.xml');
    if (raw) Object.assign(base, parseAabManifest(raw));
    base.signature = await aabSignature(file);
  }
  base.capacitorServerUrl = capacitorServerUrl(await unzipEntry(file, kind === 'aab' ? 'base/assets/capacitor.config.json' : 'assets/capacitor.config.json'));
  return base;
}
