/**
 * Stage 5 — BUILD
 *
 * Runs the Gradle command inside a sandboxed container via the
 * selected IRuntime (Docker or gVisor).
 *
 * Before the first run:
 *   - Maven cache init script is injected (offline mode)
 *
 * On failure (autoFix=true):
 *   - Parse Gradle errors
 *   - Generate AI/rule-based patch
 *   - Rebuild — up to MAX_FIX_ATTEMPTS times
 */
import { Job } from 'bullmq';
import { PipelineContext, StageResult } from '../types';
import { getRuntime } from '../../runtimes/runtime-factory';
import { MavenCacheInjector } from '../../maven/cache-injector';
import { LogParser } from '../../log-parser';
import { AiFixer } from '../../ai-fixer';
import { STAGE_TIMEOUTS } from '../../security/sandbox-config';
import { diagnoseFailure, formatDiagnosis } from '../../diagnose';
import { getEngine } from '../../engines/engine-factory';
import * as fs from 'fs/promises';
import * as path from 'path';
import { versionInitScript, VERSION_INIT_SCRIPT } from '../../versioning';

const parser  = new LogParser();
const fixer   = new AiFixer();
const maven   = new MavenCacheInjector();

const MAX_FIX_ATTEMPTS = 3;

export async function stageBuild(ctx: PipelineContext, job?: Job): Promise<StageResult> {
  await ctx.log('info', '─── Stage 5/6: BUILD ───────────────────────────────');

  // ── Select runtime ────────────────────────────────────────────────────────
  let runtime;
  try {
    runtime = await getRuntime();
    ctx.runtime = runtime.name;
    await ctx.log('info', `Runtime: ${runtime.name} (isolation=${runtime.securityLevel})`);
  } catch (err: any) {
    return { ok: false, fatal: true, error: `Runtime unavailable: ${err.message}` };
  }

  // ── Maven offline cache ───────────────────────────────────────────────────
  const cacheAvailable = await maven.isCacheAvailable();
  ctx.mavenCacheHit = cacheAvailable;
  if (cacheAvailable) {
    await ctx.log('info', 'Maven offline cache: available — injecting init script');
    await maven.inject(ctx.projectRoot);
  } else {
    await ctx.log('warn', 'Maven offline cache: not found — builds require network access (disable --network=none)');
  }

  // Extra volume mount for Maven cache
  const extraVolumes = cacheAvailable ? maven.volumeMount() : [];
  // Gradle does not auto-load project-level init.d scripts: pass it explicitly.
  // The engine decides WHERE in the command this flag belongs (appended
  // directly for Android Native, or to the final gradlew line inside a
  // multi-step script for React Native CLI / Expo).
  // Requested versionCode / versionName: a factory-owned Gradle init script (see
  // versioning.ts), written next to the project in the workspace, never into its
  // sources. Flutter takes its own flags instead (see its engine).
  const versionScript = ctx.framework === 'FLUTTER' ? undefined : versionInitScript(ctx.versionCode, ctx.versionName);
  let versionInitArg = '';
  if (ctx.versionCode !== undefined || ctx.versionName !== undefined) {
    await ctx.log('info', `Requested version: versionCode=${ctx.versionCode ?? '(project)'} versionName=${ctx.versionName ?? '(project)'}`);
  }
  if (versionScript) {
    const dir = path.join(ctx.projectRoot, '.apk-factory');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, VERSION_INIT_SCRIPT), versionScript);
    const scriptPath = runtime.name === 'local'
      ? path.join(dir, VERSION_INIT_SCRIPT)
      : `/workspace/.apk-factory/${VERSION_INIT_SCRIPT}`;
    versionInitArg = ctx.framework === 'CORDOVA' ? `--gradleArg=--init-script=${scriptPath}` : `--init-script ${scriptPath}`;
  }
  const extraGradleArgs = [
    cacheAvailable ? '--init-script /workspace/.gradle/init.d/apk-factory-offline.gradle' : '',
    versionInitArg,
  ].filter(Boolean).join(' ') || undefined;
  if (ctx.buildType === 'RELEASE' || ctx.buildType === 'AAB') {
    await ctx.log('info', 'Release signing runs after the sandbox exits. The upload key is not visible to project code.');
  }
  const engine = getEngine(ctx.framework);
  await ctx.log('info', `Engine: ${engine.id}`);

  let attempt = 0;

  try {
    while (true) {
      if (attempt > 0) {
        await ctx.updateStatus('FIXING');
        await ctx.log('info', `────── Auto-fix attempt ${attempt}/${MAX_FIX_ATTEMPTS} ──────`);
      }

      const { command: gradleCommand, shell } = engine.composeCommand(ctx, extraGradleArgs);

      const result = await runtime.run({
        buildId:      ctx.buildId,
        projectPath:  ctx.projectRoot,
        gradleCommand,
        shell,
        extraVolumes,
        extraEnv:     ['--env', `JAVA_VERSION=${ctx.javaVersion ?? 17}`],
        timeoutMs:    STAGE_TIMEOUTS.BUILD,
        onLog: async (line) => {
          const level = parser.classifyLogLevel(line);
          await ctx.log(level as any, line);
        },
        onProgress: async (percent, phase) => {
          await ctx.updateProgress(percent, phase);
          if (job) await job.updateProgress(percent).catch(() => {});
        },
      });

      // ── Success ────────────────────────────────────────────────────────
      if (result.success) {
        await ctx.log('info', `BUILD SUCCESSFUL (${(result.durationMs / 1000).toFixed(1)}s, runtime=${result.runtime})`);
        ctx.autoFixAttempts = attempt;
        ctx.buildOutput = result.output;
        ctx.buildDurationMs = (ctx.buildDurationMs || 0) + result.durationMs;
        return { ok: true };
      }

      // ── Timeout ───────────────────────────────────────────────────────
      if (result.exitCode === 124) {
        return { ok: false, fatal: true, error: 'Build timed out' };
      }
      if (result.stoppedBy === 'disk') {
        return { ok: false, fatal: true, error: formatDiagnosis(diagnoseFailure(result.output, result.exitCode, 'disk')) };
      }
      if (result.exitCode === 125 && !result.stoppedBy) {
        // docker run failed before/without starting the build: not fixable by the AI, not the user's fault
        return { ok: false, fatal: true, error: formatDiagnosis(diagnoseFailure(result.output, 125)) };
      }

      ctx.buildDurationMs = (ctx.buildDurationMs || 0) + result.durationMs;
      await ctx.log('error', `BUILD FAILED (exit=${result.exitCode})`);

      // ── No more fix attempts ──────────────────────────────────────────
      if (!ctx.autoFix || attempt >= MAX_FIX_ATTEMPTS) {
        ctx.autoFixAttempts = attempt;
        ctx.buildOutput = result.output;
        return { ok: false, error: formatDiagnosis(diagnoseFailure(result.output, result.exitCode)) };
      }

      // ── Parse errors & fix ────────────────────────────────────────────
      const errors = parser.parseErrors(result.output);
      if (errors.length === 0) {
        ctx.autoFixAttempts = attempt;
        return { ok: false, error: formatDiagnosis(diagnoseFailure(result.output, result.exitCode)) };
      }

      await ctx.log('info', `Detected ${errors.length} error(s):`);
      for (const e of errors) {
        await ctx.log('warn', `  [${e.type}] ${e.message}`);
      }
      await ctx.log('info', 'Running AI AutoFix...');

      attempt++;
      const fixResult = await fixer.fix(ctx.projectRoot, errors, attempt);

      await ctx.reportFix(
        attempt,
        fixResult.description,
        fixResult.filesModified,
        fixResult.errorSummary,
        fixResult.success,
        (fixResult as any).patches,
      );

      if (!fixResult.success || fixResult.filesModified.length === 0) {
        ctx.autoFixAttempts = attempt;
        return { ok: false, error: formatDiagnosis(diagnoseFailure(result.output, result.exitCode)) };
      }

      await ctx.log('info', `Fix applied: ${fixResult.description}`);
      for (const f of fixResult.filesModified) {
        await ctx.log('info', `  ✏  ${f}`);
      }
      await ctx.log('info', 'Rebuilding...');
    }
  } finally {
    // Always clean up injected Maven script
    if (cacheAvailable) await maven.cleanup(ctx.projectRoot);
  }
}
