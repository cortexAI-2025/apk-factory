/**
 * Serverless build step: runs the factory pipeline (extract → detect → validate →
 * scan → build → output) on a checked-out source directory, without the API, Redis
 * or a database. Project code runs here, so nothing this step writes is trusted:
 * it leaves the artifacts and build-report.json for factory-finalize, which signs
 * (release), inspects and checks them on a machine that never ran project code.
 *
 *   node worker/dist/cli/factory-build.js --source <dir> --out <dir>
 *        [--artifact apk|aab] [--mode debug|release] [--java auto|17|21]
 *        [--expect-framework CAPACITOR] [--version-code 106] [--version-name 1.0.0]
 *
 * APK_FACTORY_BACKEND_URL (optional): Capacitor projects are repointed to this
 * https origin after `cap sync` (generated copy only, never the sources).
 * Exit code 0 when an artifact was produced.
 */
import * as fs from 'fs/promises';
import { createWriteStream } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { PipelineContext, StageResult } from '../pipeline/types';
import { redact } from '../security/redact';
import { BUILD_REPORT, isRelease, parseArgs, toBuildType } from './finalize';
import { parseVersionCode, parseVersionName } from '../versioning';

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.source || !args.out) throw new Error('usage: --source <dir> --out <dir> [--artifact apk|aab] [--mode debug|release] [--java auto|17|21]');
  const buildType = toBuildType(args.artifact || 'apk', args.mode || 'debug');
  const versionCode = parseVersionCode(args['version-code']);
  const versionName = parseVersionName(args['version-name']);
  const source = path.resolve(args.source);
  const out = path.resolve(args.out);
  await fs.mkdir(out, { recursive: true });

  // Read by the stage modules at load time: set before they are required.
  process.env.RUNTIME = process.env.RUNTIME || 'local';
  process.env.WORKSPACE_DIR = process.env.WORKSPACE_DIR || path.join(os.tmpdir(), 'apk-factory-workspaces');
  // Release artifacts leave this machine unsigned; factory-finalize signs them.
  if (isRelease(buildType)) process.env.APK_FACTORY_DEFER_SIGNING = '1';
  const { stageExtract } = await import('../pipeline/stages/01-extract');
  const { stageDetect } = await import('../pipeline/stages/02-detect');
  const { stageValidate } = await import('../pipeline/stages/03-validate');
  const { stageScan } = await import('../pipeline/stages/04-scan');
  const { stageBuild } = await import('../pipeline/stages/05-build');
  const { stageOutput } = await import('../pipeline/stages/06-output');

  const logFile = createWriteStream(path.join(out, 'build.log'));
  const startedAt = new Date();
  const artifacts: string[] = [];

  const ctx: PipelineContext = {
    buildId: `cli-${Date.now()}`,
    projectId: 'serverless',
    userId: 'serverless',
    sourceRepoPath: source,
    buildType,
    autoFix: false,
    requestedJava: args.java || 'auto',
    versionCode,
    versionName,
    workspaceDir: '',
    projectRoot: '',
    gradleCommand: '',
    hasGradleWrapper: false,
    scanClean: true,
    scanThreats: [],
    autoFixAttempts: 0,
    buildOutput: '',
    log: async (level, raw) => {
      const line = `[${level}] ${redact(raw)}`;
      logFile.write(`${line}\n`);
      process.stdout.write(`${line}\n`);
    },
    reportFix: async () => {},
    updateStatus: async () => {},
    updateProgress: async () => {},
    uploadApk: async (file) => {
      const dest = path.join(out, path.basename(file));
      await fs.copyFile(file, dest);
      artifacts.push(dest);
      const stat = await fs.stat(dest);
      return { apkUrl: dest, apkSize: stat.size };
    },
  };

  const stages: Array<[string, () => Promise<StageResult>]> = [
    ['EXTRACT', () => stageExtract(ctx)],
    ['DETECT', () => stageDetect(ctx)],
    ['VALIDATE', () => stageValidate(ctx)],
    ['SCAN', () => stageScan(ctx)],
    ['BUILD', () => stageBuild(ctx)],
    ['OUTPUT', () => stageOutput(ctx)],
  ];

  let failure: string | undefined;
  for (const [name, fn] of stages) {
    const r = await fn();
    if (!r.ok) { failure = `${name}: ${r.error}`; break; }
    if (name === 'DETECT' && args['expect-framework'] && args['expect-framework'] !== 'auto' && ctx.framework !== args['expect-framework']) {
      failure = `DETECT: framework ${ctx.framework} does not match the requested ${args['expect-framework']}`;
      break;
    }
  }
  if (!failure && artifacts.length === 0) failure = 'OUTPUT: no artifact produced';

  const report = {
    schema: 'apk-factory/build-report@1',
    note: 'Written on the machine that ran the project build: informational, not trusted.',
    status: failure ? 'FAILED' : 'BUILT',
    failure,
    buildType,
    requestedVersion: { versionCode: versionCode ?? null, versionName: versionName ?? null },
    artifacts: artifacts.map((a) => path.basename(a)),
    toolchain: {
      framework: ctx.framework,
      frameworkVersions: ctx.frameworkVersions,
      java: ctx.javaVersion,
      runtime: ctx.runtime,
      node: process.version,
    },
    security: { sourceScanClean: ctx.scanClean, findings: ctx.scanThreats },
    backendUrl: process.env.APK_FACTORY_BACKEND_URL || null,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: ctx.buildDurationMs,
  };
  await fs.writeFile(path.join(out, BUILD_REPORT), `${JSON.stringify(report, null, 2)}\n`);
  await ctx.log(failure ? 'error' : 'info', failure ? `BUILD FAILED — ${failure}` : `BUILT — ${report.artifacts.join(', ')}`);
  await new Promise<void>((resolve) => logFile.end(resolve));
  if (ctx.workspaceDir && !process.env.KEEP_WORKSPACE) await fs.rm(ctx.workspaceDir, { recursive: true, force: true }).catch(() => {});
  return failure ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    process.stderr.write(`factory-build: ${redact(err?.message || String(err))}\n`);
    process.exit(2);
  });
}
