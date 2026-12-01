/**
 * Serverless entry point: runs the factory pipeline (extract → detect → validate
 * → scan → build → output) on a checked-out source directory, without the API,
 * Redis or a database. Used by .github/workflows/universal-build.yml and runnable
 * on any host that has the Android SDK and a JDK.
 *
 *   node worker/dist/cli/factory-build.js --source <dir> --out <dir>
 *        [--artifact apk|aab] [--mode debug|release] [--java auto|17|21]
 *        [--expect-framework CAPACITOR] [--expect-package id] [--expect-target-sdk 36]
 *        [--defer-signing true] [--source-repo owner/name --source-ref <sha> --source-dir <dir>]
 *
 * Writes into --out: the artifact, <artifact>.sha256, build-manifest.json and build.log.
 * Exit code 0 only when an artifact was produced and passed the checks.
 */
import * as fs from 'fs/promises';
import { createWriteStream } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { PipelineContext, StageResult } from '../pipeline/types';
import { redact } from '../security/redact';
import { MANIFEST, inspectAll, parseArgs, signingSummary, toBuildType } from './finalize';

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.source || !args.out) throw new Error('usage: --source <dir> --out <dir> [--artifact apk|aab] [--mode debug|release] [--java auto|17|21]');
  const buildType = toBuildType(args.artifact || 'apk', args.mode || 'debug');
  const deferSigning = args['defer-signing'] === 'true' && buildType !== 'DEBUG';
  const source = path.resolve(args.source);
  const out = path.resolve(args.out);
  await fs.mkdir(out, { recursive: true });

  // Read by the stage modules at load time: set before they are required.
  process.env.RUNTIME = process.env.RUNTIME || 'local';
  process.env.WORKSPACE_DIR = process.env.WORKSPACE_DIR || path.join(os.tmpdir(), 'apk-factory-workspaces');
  process.env.APK_FACTORY_KEY_DIR = process.env.APK_FACTORY_KEY_DIR || path.join(os.tmpdir(), 'apk-factory-keys');
  if (deferSigning) process.env.APK_FACTORY_DEFER_SIGNING = '1';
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
    projectId: args['source-repo'] || 'local',
    userId: 'serverless',
    sourceRepoPath: source,
    buildType,
    autoFix: false,
    requestedJava: args.java || 'auto',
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

  const expect = {
    packageName: args['expect-package'] || undefined,
    targetSdk: args['expect-target-sdk'] ? parseInt(args['expect-target-sdk'], 10) : undefined,
  };
  const inspected = await inspectAll(artifacts, buildType, expect, !deferSigning);
  for (const a of inspected) {
    for (const c of a.checks) await ctx.log(c.ok ? 'info' : 'error', `check ${a.file} ${c.name}: ${c.ok ? 'PASS' : 'FAIL'} — ${c.detail}`);
  }
  if (!failure && artifacts.length === 0) failure = 'OUTPUT: no artifact produced';
  if (!failure && inspected.some((a) => a.checks.some((c) => !c.ok))) failure = 'CHECKS: artifact failed post-build checks';

  const manifest = {
    schema: 'apk-factory/build-manifest@1',
    status: failure ? 'FAILED' : deferSigning ? 'BUILT_UNSIGNED' : 'SUCCESS',
    failure,
    source: {
      repository: args['source-repo'] || null,
      commit: args['source-ref'] || null,
      directory: args['source-dir'] || null,
    },
    request: { artifact: (args.artifact || 'apk').toLowerCase(), mode: (args.mode || 'debug').toLowerCase(), java: args.java || 'auto', buildType, expect },
    toolchain: {
      framework: ctx.framework,
      frameworkVersions: ctx.frameworkVersions,
      java: ctx.javaVersion,
      runtime: ctx.runtime,
      node: process.version,
    },
    security: { sourceScanClean: ctx.scanClean, findings: ctx.scanThreats },
    signing: deferSigning ? { kind: 'pending', note: 'signed by the isolated signing job' } : signingSummary(buildType, Boolean(process.env.KEYSTORE_PATH)),
    artifacts: inspected,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: ctx.buildDurationMs,
    ci: process.env.GITHUB_ACTIONS ? {
      repository: process.env.GITHUB_REPOSITORY,
      workflowRef: process.env.GITHUB_WORKFLOW_REF,
      runId: process.env.GITHUB_RUN_ID,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      factorySha: process.env.GITHUB_SHA,
    } : undefined,
  };
  await fs.writeFile(path.join(out, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  await ctx.log(failure ? 'error' : 'info', failure ? `BUILD FAILED — ${failure}` : `BUILD ${manifest.status} — ${artifacts.map((a) => path.basename(a)).join(', ')}`);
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
