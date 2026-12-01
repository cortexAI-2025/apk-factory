/**
 * Picks the JDK a project needs. The builder image ships JDK 17 and JDK 21.
 *
 * Order: an explicit request wins, then hard requirements (Capacitor >= 7,
 * a Gradle toolchain or JavaVersion 21 in the build files), then the default 17. Gradle older than 8.5 cannot run on JDK 21, so a project
 * that needs 21 on such a wrapper is reported as a conflict, not silently built.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { FrameworkVersions } from './types';

export type JavaMajor = 17 | 21;
export const SUPPORTED_JAVA: readonly JavaMajor[] = [17, 21];

export interface JavaRequirement {
  java: JavaMajor;
  reasons: string[];
  /** Set when the requested/required JDK cannot run this project's Gradle wrapper. */
  conflict?: string;
}

function major(version: string | undefined): number | undefined {
  const m = version?.replace(/^[\^~>=<\s]+/, '').match(/^(\d+)(?:\.(\d+))?/);
  return m ? parseInt(m[1], 10) : undefined;
}

function minor(version: string | undefined): number {
  const m = version?.replace(/^[\^~>=<\s]+/, '').match(/^\d+\.(\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}

/** Highest Java major explicitly targeted by the Gradle sources (toolchain or JavaVersion). */
export function javaTargetFromGradle(sources: string[]): number | undefined {
  let best: number | undefined;
  const patterns = [
    /JavaVersion\.VERSION_(\d+)/g,
    /jvmToolchain\s*\(\s*(\d+)\s*\)/g,
    /JavaLanguageVersion\.of\s*\(\s*(\d+)\s*\)/g,
    /jvmTarget\s*=\s*["'](\d+)["']/g,
    /JvmTarget\.JVM_(\d+)/g,
  ];
  for (const src of sources) {
    for (const re of patterns) {
      for (const m of src.matchAll(re)) {
        const v = parseInt(m[1], 10);
        if (!Number.isNaN(v) && (best === undefined || v > best)) best = v;
      }
    }
  }
  return best;
}

export function resolveJava(
  versions: FrameworkVersions,
  gradleSources: string[] = [],
  requested?: string,
): JavaRequirement {
  const reasons: string[] = [];
  let java: JavaMajor = 17;

  const cap = major(versions.capacitorAndroid) ?? major(versions.capacitorCore);
  const agp = major(versions.agp);
  const target = javaTargetFromGradle(gradleSources);

  if (cap !== undefined && cap >= 7) {
    java = 21;
    reasons.push(`Capacitor ${cap} requires JDK 21`);
  }
  if (target !== undefined && target >= 21) {
    java = 21;
    reasons.push(`Gradle sources target Java ${target}`);
  }
  if (target !== undefined && target > 21) {
    reasons.push(`Gradle sources target Java ${target}: not available in the image (max 21)`);
  }
  if (reasons.length === 0) {
    reasons.push(agp !== undefined ? `AGP ${versions.agp} needs JDK 17+` : 'default JDK 17');
  }

  if (requested && requested !== 'auto') {
    const r = parseInt(requested, 10) as JavaMajor;
    if (!SUPPORTED_JAVA.includes(r)) {
      throw new Error(`Unsupported Java version "${requested}" (supported: ${SUPPORTED_JAVA.join(', ')}, auto)`);
    }
    if (r < java) {
      reasons.push(`requested JDK ${r} is lower than the detected requirement ${java}`);
    } else {
      reasons.push(`JDK ${r} requested explicitly`);
    }
    java = r;
  }

  const result: JavaRequirement = { java, reasons };
  const g = versions.gradle;
  if (java === 21 && g && (major(g)! < 8 || (major(g) === 8 && minor(g) < 5))) {
    result.conflict = `Gradle ${g} cannot run on JDK 21 (needs Gradle 8.5+)`;
  }
  if (r17Mismatch(java, cap, target)) {
    result.conflict = result.conflict
      || `JDK ${java} is below the project's requirement (${cap !== undefined && cap >= 7 ? `Capacitor ${cap}` : `Java ${target}`})`;
  }
  return result;
}

function r17Mismatch(java: JavaMajor, cap: number | undefined, target: number | undefined): boolean {
  return java === 17 && ((cap !== undefined && cap >= 7) || (target !== undefined && target >= 21));
}

async function read(file: string): Promise<string | undefined> {
  try { return await fs.readFile(file, 'utf8'); } catch { return undefined; }
}

/** Gradle files that may pin a Java level: root, app module, and Capacitor's capacitor-android module. */
export async function readGradleSources(projectRoot: string, gradleRoot = '.'): Promise<string[]> {
  const base = path.join(projectRoot, gradleRoot);
  const files = [
    'build.gradle', 'build.gradle.kts', 'app/build.gradle', 'app/build.gradle.kts', 'variables.gradle',
    'gradle.properties',
  ].map((f) => path.join(base, f));
  files.push(path.join(projectRoot, 'node_modules', '@capacitor', 'android', 'capacitor', 'build.gradle'));
  const out: string[] = [];
  for (const f of files) {
    const c = await read(f);
    if (c) out.push(c);
  }
  return out;
}
