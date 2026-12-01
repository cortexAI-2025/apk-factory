/**
 * Prints what the factory would build, without building: framework, Gradle root,
 * versions and the JDK it needs. The workflow uses it to install only the
 * toolchains a project needs; agents can call it to validate a request.
 *
 *   node worker/dist/cli/factory-plan.js --source <dir> [--java auto|17|21] [--github-output <file>]
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { detectFramework } from '../detection/framework-detector';
import { resolveJava, readGradleSources } from '../detection/java-version';
import { parseArgs } from './finalize';

const SUPPORTED = new Set(['ANDROID_NATIVE', 'REACT_NATIVE_CLI', 'EXPO_MANAGED', 'EXPO_BARE', 'CAPACITOR', 'CORDOVA', 'FLUTTER']);

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.source) throw new Error('usage: --source <dir> [--java auto|17|21]');
  const root = path.resolve(args.source);
  const d = await detectFramework(root);
  const java = resolveJava(d.versions, await readGradleSources(root, d.buildSystem.gradleRoot), args.java || 'auto');
  const plan = {
    framework: d.framework,
    supported: SUPPORTED.has(d.framework),
    confidence: d.confidence,
    ambiguousWith: d.ambiguousWith,
    gradleRoot: d.buildSystem.gradleRoot || null,
    packageManager: d.packageManager,
    versions: d.versions,
    java: java.java,
    javaReasons: java.reasons,
    javaConflict: java.conflict || null,
    diagnosis: d.diagnosis,
  };
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  if (args['github-output']) {
    await fs.appendFile(args['github-output'], [
      `framework=${plan.framework}`,
      `java=${plan.java}`,
      `compile_sdk=${plan.versions.compileSdk ?? ''}`,
      `target_sdk=${plan.versions.targetSdk ?? ''}`,
      `needs_flutter=${plan.framework === 'FLUTTER'}`,
      '',
    ].join('\n'));
  }
  if (!plan.supported) { process.stderr.write(`factory-plan: ${plan.framework} has no build engine\n`); return 1; }
  if (plan.javaConflict) { process.stderr.write(`factory-plan: ${plan.javaConflict}\n`); return 1; }
  return 0;
}

if (require.main === module) {
  main().then((c) => process.exit(c), (e) => { process.stderr.write(`factory-plan: ${e?.message || e}\n`); process.exit(2); });
}
