# Serverless build engine (V1.1)

Build an Android APK or AAB from an allow-listed GitHub repository on fresh
GitHub-hosted runners. No permanent server, no Docker host, no database, no
subscription. The same pipeline code as the Docker worker runs:
`worker/dist/cli/factory-build.js` calls the existing stages (extract → detect →
validate → scan → build → output) with `RUNTIME=local`.

The Docker architecture (`docker/`, `backend/`, `worker/`) is unchanged and remains
the path for the hosted SaaS. Agents use the MCP server (`MCP_SERVER.md`). Risks and
mitigations: `SECURITY_AUDIT_SERVERLESS.md`.

## How a build runs

| Job | Machine | Runs project code | Secrets | Output |
|---|---|---|---|---|
| `build` | fresh runner | yes (npm scripts, Gradle plugins, Flutter) | read-only checkout token, not persisted | artifacts + `build-report.json`, **untrusted** |
| `verify` (debug) | new runner | no (checks out apk-factory only) | none | verified artifacts + `build-manifest.json` |
| `sign` (release) | new runner, environment `release-signing` | no | signing keystore | signed + verified artifacts + `build-manifest.json` |

`build` validates the request, enforces confidentiality, checks out the exact
commit, validates Gradle wrapper JARs against Gradle's official checksums,
detects the framework and JDK, installs only the toolchains needed (Flutter only
for Flutter projects), builds. Release artifacts leave it unsigned.

`verify`/`sign` never trust the build machine: they download the artifacts, sign
(release), inspect them again (aapt2, apksigner, jarsigner, protobuf manifest for
AAB), run the checks with expectations taken from the validated request, and
write the manifest. A project that forges an artifact or a report fails there.

## Rules

- **Allow-list:** `config/serverless-sources.txt` (`owner/repo` or `owner/*`),
  read at the factory commit being run.
- **Confidentiality:** a private source is built only by a workflow run that
  belongs to that same repository (`workflow_call` from the client repository), so
  logs and artifacts keep the code's visibility. If the visibility cannot be
  read, the source is treated as private. The public apk-factory therefore never
  builds a private client project.
- **Signing:** a release is signed only with the keystore given as secrets, and
  the artifact must carry exactly that keystore's certificate (plus
  `expect_signer_sha256` when given). No keystore → the release fails. A
  throw-away key is possible only with `allow_ephemeral_key: true`
  (`workflow_call` only, used by the self-test on the sample project); the
  manifest then says `ephemeral-generated-key`. A release signed with the Android
  debug key fails.
- **JDK:** `auto` picks 21 for Capacitor ≥ 7 or Gradle sources targeting Java 21,
  else 17. JDK 21 with a Gradle wrapper older than 8.5 is refused before Gradle runs.

## Triggering

1. **Client repository (private projects)** — a caller workflow pinned to a factory
   commit, e.g. `AiWorkPay-SASU/afus-ma:.github/workflows/apk-factory.yml`:

   ```yaml
   jobs:
     android:
       uses: cortexAI-2025/apk-factory/.github/workflows/universal-build.yml@<factory sha>
       with:
         factory_ref: <same factory sha>
         source_repository: ${{ github.repository }}
         commit: <40-char sha>
         source_dir: mobile
         artifact: aab
         mode: release
         expect_package: pro.afusma.app
       secrets:
         SIGNING_KEYSTORE_BASE64: ${{ secrets.AFUS_KEYSTORE_BASE64 }}
         SIGNING_KEYSTORE_PASSWORD: ${{ secrets.AFUS_KEYSTORE_PASSWORD }}
         SIGNING_KEY_ALIAS: ${{ secrets.AFUS_KEY_ALIAS }}
         SIGNING_KEY_PASSWORD: ${{ secrets.AFUS_KEY_PASSWORD }}
   ```

2. **Public projects** — Actions → Universal build → Run workflow, or REST
   `POST /repos/cortexAI-2025/apk-factory/actions/workflows/universal-build.yml/dispatches`
   (the workflow must be on `main` for dispatch to exist).
3. **Agents** — MCP `request_build` (`MCP_SERVER.md`) or `scripts/serverless/request-build.sh`.

## Inputs

| Input | Values | Notes |
|---|---|---|
| `source_repository` | `owner/name` | allow-listed |
| `ref` / `commit` | branch or tag / 40-hex SHA | `commit` wins; the checkout is verified |
| `framework` | `auto`, `ANDROID_NATIVE`, `REACT_NATIVE_CLI`, `EXPO_MANAGED`, `EXPO_BARE`, `CAPACITOR`, `CORDOVA`, `FLUTTER` | not `auto` → fails if detection disagrees. Expo stays experimental. |
| `source_dir` | relative path | must stay inside the repository |
| `artifact` / `mode` | `apk`/`aab` × `debug`/`release` | debug AAB = `bundleDebug` |
| `java` | `auto`, `17`, `21` | |
| `android_sdk` | 30–39 (default 36) | the project's own `compileSdk` is installed too |
| `backend_url` | `https://…` | Capacitor: repoints the generated copy after `cap sync` (project hook `scripts/set-server-url.mjs` with `CAP_SERVER_URL` when present, else `server.url`/`allowNavigation`), then the packaged URL is checked |
| `expect_package` | applicationId | checked |
| `require_permissions` | comma list (`CAMERA,ACCESS_FINE_LOCATION`) | each must be declared |
| `expect_signer_sha256` | certificate SHA-256 | release: must match the keystore and the artifact |
| `request_id` | `[A-Za-z0-9._:-]{1,64}` | ends the run name; used by the MCP server |
| `allow_ephemeral_key` | boolean, `workflow_call` only | tests only |
| `factory_ref` | 40-hex SHA, `workflow_call` | required when called from another repository |

Secrets (`workflow_call`): `SOURCE_REPO_TOKEN` (build job, checkout only),
`SIGNING_KEYSTORE_BASE64`, `SIGNING_KEYSTORE_PASSWORD`, `SIGNING_KEY_ALIAS`,
`SIGNING_KEY_PASSWORD` (sign job only).

## Outputs

Artifact `apk-factory-<run>-<attempt>[-<request_id>]` (14 days), in the repository
that ran the workflow: the APK/AAB, `<file>.sha256`, `build-manifest.json`,
`build.log`. The untrusted build output (`…-build`, 3 days) is kept for diagnosis
only.

`build-manifest.json` (`apk-factory/build-manifest@2`): `status`
(`SUCCESS`/`FAILED`), `failure`, `source` (repository, commit, directory),
`request` (artifact, mode, expectations), `signing` (`debug-key`,
`unsigned-debug-bundle` — Gradle does not sign `bundleDebug`; bundletool signs the
extracted APKs at install time, so a debug AAB has no signature check —
`provided-keystore` + certificate SHA-256, or `ephemeral-generated-key`),
`artifacts[]` (file, size, SHA-256, ZIP integrity, package, versionName,
versionCode, min/target/compile SDK, permissions, debuggable, signature schemes,
signer SHA-256 and subject, packaged Capacitor URL, checks), `buildReport`
(copied from the build machine, untrusted: framework, versions, JDK, source scan),
`ci`.

Checks (any failure fails the run): non-empty, ZIP integrity, manifest readable,
signature verified; release: not debuggable, not the Android debug key, signer =
keystore certificate; plus expected package, target SDK, permissions, backend.

## Consolidation with `android-on-demand.yml`

`work/apk-factory-serverless:.github/workflows/android-on-demand.yml` (PR #8) is
covered as follows; nothing of it is lost:

| android-on-demand | universal-build |
|---|---|
| allow-list `cortexAI-2025/apk-factory`, `AiWorkPay-SASU/AFUS-MA` | `config/serverless-sources.txt` (same entries + owner wildcards) |
| private UFUS builds only inside AFUS-MA | general rule for every private source, fail closed |
| UFUS: full SHA, Java 21, SDK 36 | the UFUS caller pins the commit, Java 21, SDK 36; JDK auto-detection refuses JDK 17 for Capacitor 8 |
| `staging_origin` rewrite of `capacitor.config.json` + fallback pages, production host refused | `backend_url`: generated copy only (sources untouched), project hook first (UFUS `set-server-url.mjs` also handles the fallback pages' `data-server`), packaged URL checked. Refusing a given host is a per-project policy, not hard-coded |
| debug APK / debug AAB | debug and release, APK and AAB |
| application id, location permissions, debug signer, v2 scheme checks | `expect_package`, `require_permissions`, signature checks, on a clean machine |
| `SHA256SUMS` + `manifest.json` | per-file `.sha256` + `build-manifest.json` (superset) |
| retention 3 days | 14 days for verified artifacts, 3 for the untrusted build output |

The Python tests of that branch are superseded by `worker/tests/serverless-*.test.cjs`
(same cases: refused refs/dirs/hosts, missing output, staging check, checksums).
PR #8 can be closed once this branch is merged.

## Local use (no GitHub)

```bash
cd worker && npm ci && npm run build && cd ..
node worker/dist/cli/factory-plan.js --source ../afus-ma/mobile
ANDROID_HOME=… node worker/dist/cli/factory-build.js --source ../afus-ma/mobile --out out --artifact aab --mode release
KEYSTORE_PATH=… KEYSTORE_PASSWORD=… KEYSTORE_ALIAS=… node worker/dist/cli/factory-finalize.js \
  --dir out --artifact aab --mode release --expect-package pro.afusma.app
```

`RUNTIME=local` has no container isolation: use a disposable machine, and run
`factory-finalize` (with the keystore) on a different machine from `factory-build`.

## Cost

- apk-factory is public: its own runs (self-test, public projects) use free
  standard runners.
- Private projects run in their own repository and use that account's minutes
  (GitHub Free: 2,000 min/month). A UFUS set (debug APK + release AAB + release
  APK) is three build jobs plus three short verify/sign jobs.
- Nothing runs on a schedule. `universal-build-selftest.yml` runs on changes to the
  engine only.
