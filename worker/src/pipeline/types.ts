import { Framework, PackageManager, FrameworkVersions, BuildSystemInfo } from '../detection/types';

export type PipelineStage =
  | 'EXTRACTING'
  | 'DETECTING'
  | 'VALIDATING'
  | 'SCANNING'
  | 'BUILDING'
  | 'FIXING'
  | 'OUTPUTTING'
  | 'DONE';

export interface PipelineContext {
  // Identifiers
  buildId: string;
  projectId: string;
  userId: string;

  // Input
  sourceZipPath?: string;     // if ZIP upload
  sourceRepoPath?: string;    // if already cloned
  /** AAB_DEBUG (bundleDebug) is offered by the serverless engine only. */
  buildType: 'DEBUG' | 'RELEASE' | 'AAB' | 'AAB_DEBUG';
  /** Requested Android versionCode / versionName (validated; see versioning.ts). */
  versionCode?: number;
  versionName?: string;
  autoFix: boolean;

  // Computed during pipeline
  workspaceDir: string;       // host path of isolated workspace
  projectRoot: string;        // actual root with build.gradle (may differ from workspaceDir)
  gradleCommand: string;

  // Detection results
  // Legacy, Prisma-backed coarse type — derived from `framework` via mapFrameworkToProjectType().
  projectType?: 'ANDROID_NATIVE' | 'FLUTTER' | 'REACT_NATIVE' | 'UNKNOWN';
  gradleVersion?: string;
  sdkVersion?: number;
  kotlinVersion?: string;
  /** JDK major the build runs on (17 or 21), chosen in stage 2. */
  javaVersion?: 17 | 21;
  /** Explicit JDK request ('17', '21' or 'auto'); detection decides when absent. */
  requestedJava?: string;
  hasGradleWrapper: boolean;

  // Precise framework detection (worker/src/detection) — drives engine selection.
  framework?: Framework;
  frameworkConfidence?: number;
  frameworkSignals?: string[];
  packageManager?: PackageManager;
  frameworkVersions?: FrameworkVersions;
  buildSystemInfo?: BuildSystemInfo;
  /** Directory (relative to projectRoot) containing gradlew: '.' for Android native, 'android' for RN/Expo. */
  gradleRoot?: string;

  // Security scan
  scanClean: boolean;
  scanThreats: string[];

  // Build results
  apkHostPath?: string;
  apkUrl?: string;
  artifactCount?: number;
  apkSize?: number;
  autoFixAttempts: number;
  buildOutput: string;
  buildDurationMs?: number;
  runtime?: string;
  mavenCacheHit?: boolean;

  // Logging callback
  log: (level: 'info' | 'warn' | 'error' | 'debug', message: string) => Promise<void>;
  reportFix: (attempt: number, description: string, files: string[], summary: string, success: boolean, patches?: any[]) => Promise<void>;
  updateStatus: (status: string, extra?: Record<string, unknown>) => Promise<void>;
  updateProgress: (percent: number, phase: string) => Promise<void>;
  uploadApk: (apkPath: string, meta?: ArtifactUploadMeta) => Promise<{ apkUrl: string; apkSize: number; id?: string; sha256?: string }>;
}

export interface ArtifactUploadMeta {
  fileName: string;
  variant: string;
  abi: string;
  module: string;
  recommended: boolean;
  sha256: string;
}

export interface StageResult {
  ok: boolean;
  error?: string;
  fatal?: boolean;    // if true, skip remaining stages
}
