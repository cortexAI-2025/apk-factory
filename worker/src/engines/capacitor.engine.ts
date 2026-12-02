/**
 * Capacitor engine (Ionic projects that ship a Capacitor config use this too).
 *
 * 1. Install JS dependencies (lockfile first, then a resolving install).
 * 2. `npx cap add android` only when android/gradlew is absent.
 * 3. `npx cap sync android` so the web assets and plugins match the native project.
 * 4. Gradle task from android/ (debug APK, release APK or AAB).
 */
import { BuildEngine, ComposedCommand, installCommand, resolveGradleTask } from './types';
import { PipelineContext } from '../pipeline/types';

/** The image ships one NDK and the SDK tree is read-only at build time. */
function alignNdk(gradleRoot: string): string {
  return [
    'const fs=require("fs");const path=require("path");',
    `const root=${JSON.stringify(gradleRoot)};`,
    'let installed=[];',
    'try{installed=fs.readdirSync("/opt/android-sdk/ndk").filter((n)=>fs.existsSync(path.join("/opt/android-sdk/ndk",n,"source.properties")));}catch(e){}',
    'installed.sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));',
    'const ndk=installed[installed.length-1];',
    'if(ndk){for(const name of ["build.gradle","build.gradle.kts"]){const f=path.join(root,name);if(!fs.existsSync(f))continue;const g=fs.readFileSync(f,"utf8");const next=g.replace(/ndkVersion\\s*=\\s*["\'][^"\']+["\']/g,"ndkVersion = \\""+ndk+"\\"");if(next!==g){fs.writeFileSync(f,next);console.log("[engine] ndkVersion aligned to image NDK "+ndk+" in "+f);}}}',
  ].join('');
}

/**
 * APK_FACTORY_BACKEND_URL repoints the app after `cap sync`, in the generated copy only
 * (android/app/src/main/assets), never in capacitor.config.*. A project that ships
 * scripts/set-server-url.mjs (CAP_SERVER_URL contract) does it itself, fallback pages
 * included; otherwise server.url and allowNavigation are rewritten here.
 */
export function backendRepoint(): string {
  const generic = [
    'const fs=require("fs");const u=new URL(process.env.APK_FACTORY_BACKEND_URL);',
    'if(u.protocol!=="https:"){console.error("[engine:capacitor] backend URL must be https");process.exit(1);}',
    'const f="android/app/src/main/assets/capacitor.config.json";',
    'const c=JSON.parse(fs.readFileSync(f,"utf8"));',
    'c.server=Object.assign({},c.server,{url:u.origin,allowNavigation:[u.host]});',
    'if(c.server.cleartext)delete c.server.cleartext;',
    'fs.writeFileSync(f,JSON.stringify(c,null,"\\t")+"\\n");',
    'console.log("[engine:capacitor] server.url -> "+u.origin);',
  ].join('');
  return [
    'if [ -n "${APK_FACTORY_BACKEND_URL:-}" ]; then',
    '  if [ -f scripts/set-server-url.mjs ]; then',
    '    echo "[engine:capacitor] backend via project hook scripts/set-server-url.mjs"',
    '    CAP_SERVER_URL="$APK_FACTORY_BACKEND_URL" node scripts/set-server-url.mjs',
    '  else',
    `    node -e ${JSON.stringify(generic)}`,
    '  fi',
    'fi',
  ].join('\n');
}

export const capacitorEngine: BuildEngine = {
  id: 'CAPACITOR',

  composeCommand(ctx: PipelineContext, extraGradleArgs?: string): ComposedCommand {
    const pm = ctx.packageManager || 'npm';
    const gradleRoot = ctx.gradleRoot || 'android';
    const task = resolveGradleTask(ctx.buildType);
    const gradleInvocation = [
      'bash', './gradlew', task, '--no-daemon', '--stacktrace', '--console=plain', extraGradleArgs,
    ].filter(Boolean).join(' ');

    const script = [
      'set -euo pipefail',
      `echo "[engine:capacitor] package manager: ${pm}"`,
      installCommand(pm),
      'if [ ! -f android/gradlew ]; then',
      '  echo "[engine:capacitor] android/ missing — npx cap add android"',
      '  npx cap add android',
      'fi',
      'npx cap sync android',
      backendRepoint(),
      `node -e ${JSON.stringify(alignNdk(gradleRoot))}`,
      `cd ${gradleRoot}`,
      'chmod +x ./gradlew 2>/dev/null || true',
      gradleInvocation,
    ].join('\n');

    return { command: script, shell: true };
  },
};
