# Serverless build engine (V1.1)

Build an Android APK or AAB from an allow-listed GitHub repository on a fresh
GitHub-hosted runner. No permanent server, no Docker host, no database. The same
pipeline code as the Docker worker runs: `worker/dist/cli/factory-build.js`
calls the existing stages (extract → detect → validate → scan → build → output)
with `RUNTIME=local` on the runner VM.

The Docker architecture (`docker/`, `backend/`, `worker/`) is unchanged and still
the path for the hosted SaaS.

## What changed in V1.1

| Area | Change |
|---|---|
| JDK | Builder image ships JDK 17 **and** JDK 21 (`JAVA_HOME_17`, `JAVA_HOME_21`). JDK 17 stays the default. The entrypoint selects one from `JAVA_VERSION=17\|21` and refuses anything else. |
| Detection | `worker/src/detection/java-version.ts` picks the JDK: Capacitor ≥ 7 → 21; `JavaVersion.VERSION_21`, `jvmToolchain(21)`, `JavaLanguageVersion.of(21)`, `jvmTarget 21` → 21; otherwise 17. An explicit `17`/`21` wins. JDK 21 on a Gradle wrapper older than 8.5, or JDK 17 on a Capacitor 8 project, is reported as a conflict and the build stops before Gradle runs. |
| SDK levels | `variables.gradle` (Capacitor, Cordova) is read for `compileSdkVersion`, `targetSdkVersion`, `minSdkVersion`. `targetSdk` is a new detected field. |
| Android SDK 36 | Already in the image (`platforms;android-36`, `build-tools;36.0.0`); the image build now fails if either is missing. |
| Serverless | `.github/workflows/universal-build.yml`, CLIs `factory-plan`, `factory-build`, `factory-sign`, `scripts/serverless/*`. |
| Artifacts | APK/AAB + `.sha256` + `build-manifest.json` + `build.log`, inspected with aapt2/apksigner (APK) or the protobuf manifest + jarsigner (AAB). |

Engines (Android native Java/Kotlin, React Native CLI, Expo managed/bare,
Capacitor, Cordova, Flutter) are unchanged.

## Triggering a build

### 1. Actions tab

Actions → **Universal build** → *Run workflow*. The workflow file must be on the
default branch (`main`) for the button and the REST endpoint to exist: GitHub only
lists `workflow_dispatch` workflows that are on the default branch.

### 2. REST API (agents, scripts)

```bash
gh api -X POST repos/cortexAI-2025/apk-factory/actions/workflows/universal-build.yml/dispatches \
  -f ref=main \
  -f 'inputs[source_repository]=AiWorkPay-SASU/AFUS-MA' \
  -f 'inputs[commit]=<40-char sha>' \
  -f 'inputs[source_dir]=mobile' \
  -f 'inputs[framework]=CAPACITOR' \
  -f 'inputs[artifact]=apk' -f 'inputs[mode]=debug' -f 'inputs[java]=auto' \
  -f 'inputs[expect_package]=pro.afusma.app' \
  -f 'inputs[request_id]=qa-2026-12-01-1'
```

The token needs `actions: write` on `cortexAI-2025/apk-factory`. GitHub returns
`204` without a run id; find the run by the request id, which ends the run name
(`build <repo> <artifact>/<mode> <request_id>`).

`scripts/serverless/request-build.sh` does all of it (dispatch, find the run,
wait, download, verify every `.sha256`, print the manifest, exit 0 only on
`SUCCESS`):

```bash
scripts/serverless/request-build.sh --repo AiWorkPay-SASU/AFUS-MA --commit <sha> \
  --dir mobile --framework CAPACITOR --artifact aab --mode release --out ./dist
```

### 3. From another workflow (`workflow_call`)

```yaml
jobs:
  android:
    uses: cortexAI-2025/apk-factory/.github/workflows/universal-build.yml@<factory sha>
    with:
      factory_ref: <same factory sha>     # required when called from another repository
      source_repository: ${{ github.repository }}
      commit: ${{ github.sha }}
      source_dir: mobile
      artifact: apk
      mode: debug
    secrets: inherit                      # SOURCE_REPO_TOKEN, SIGNING_* if the caller has them
```

Called this way the run belongs to the **caller's** repository: a private caller
keeps logs and artifacts private, and the minutes count against the caller's
account.

## Inputs

| Input | Values | Default | Notes |
|---|---|---|---|
| `source_repository` | `owner/name` | — | Must match `config/serverless-sources.txt` (`owner/repo` or `owner/*`). |
| `ref` | branch or tag | `main` | Ignored when `commit` is set. |
| `commit` | 40-hex SHA | empty | The checkout is verified to be exactly this commit. |
| `framework` | `auto`, `ANDROID_NATIVE`, `REACT_NATIVE_CLI`, `EXPO_MANAGED`, `EXPO_BARE`, `CAPACITOR`, `CORDOVA`, `FLUTTER` | `auto` | Not `auto` → the build fails if detection disagrees. Flutter SDK is installed only for Flutter projects. |
| `source_dir` | relative path | `.` | Must stay inside the repository (checked after checkout with `realpath`). |
| `artifact` | `apk`, `aab` | `apk` | AAB is release-only. |
| `mode` | `debug`, `release` | `debug` | |
| `java` | `auto`, `17`, `21` | `auto` | |
| `android_sdk` | 30–39 | `36` | Installed with `sdkmanager`; the project's own `compileSdk` is installed too. |
| `backend_url` | `https://…` | empty | Exposed to the build as `APK_FACTORY_BACKEND_URL`. The project decides whether to read it; the factory never edits project code. |
| `expect_package` | applicationId | empty | Fails the build when the artifact has another package. |
| `request_id` | `[A-Za-z0-9._:-]{1,64}` | empty | Correlation id for the caller. |

Every input is validated by `scripts/serverless/validate-request.sh` before any
checkout. Inputs reach shell steps only through `env:`; no `${{ }}` expression
appears inside a `run:` block (enforced by a unit test).

## Secrets

| Secret | Used by | Purpose |
|---|---|---|
| `SOURCE_REPO_TOKEN` | build job, checkout only | Fine-grained token with **Contents: read** on the private source repositories. Not needed for public sources. `persist-credentials: false`: it is not left in `.git/config`. |
| `SIGNING_KEYSTORE_BASE64` | sign job only | Upload keystore, base64. |
| `SIGNING_KEYSTORE_PASSWORD`, `SIGNING_KEY_ALIAS`, `SIGNING_KEY_PASSWORD` | sign job only | |

Signing secrets are never visible to project code:

1. The **build** job runs the project (npm scripts, Gradle plugins) and holds no
   signing secret. Release artifacts leave it unsigned (`--defer-signing true`).
2. The **sign** job runs on a new VM, checks out only apk-factory, downloads the
   unsigned artifact, signs it (`factory-sign`), re-inspects it and re-runs every
   check. It is bound to the `release-signing` environment, so the founder can add
   required reviewers or scope the secrets there.

Without `SIGNING_KEYSTORE_BASE64` the sign job signs with a key generated for that
run and deleted afterwards; the manifest says `ephemeral-generated-key` and the
artifact must not be uploaded to Google Play.

## Outputs

One workflow artifact, `apk-factory-<run id>-<attempt>[-<request id>]`, kept 14 days:

```
app-debug.apk | app-release.apk | app-release.aab
<artifact>.sha256          sha256sum -c compatible
build-manifest.json        see below
build.log                  pipeline log, secrets redacted
```

Release runs also leave `…-unsigned` (the build job output) for diagnosis.

`build-manifest.json` (`schema: apk-factory/build-manifest@1`):

- `status`: `SUCCESS`, `FAILED`, or `BUILT_UNSIGNED` (only between the two jobs).
- `source`: repository, exact commit, directory.
- `request`: artifact, mode, java, build type, expectations.
- `toolchain`: detected framework and versions (Gradle, AGP, Kotlin, Capacitor,
  compile/target/min SDK…), JDK used, Node version.
- `security`: source scan result and findings (critical/high block the build).
- `signing`: `debug-key`, `provided-keystore` or `ephemeral-generated-key`.
- `artifacts[]`: file, size, SHA-256, ZIP integrity, package, versionName,
  versionCode, min/target/compile SDK, permissions, debuggable, signature
  (verified, schemes, signer SHA-256, subject), and the list of checks.
- `ci`: factory commit, workflow ref, run id.

Checks (any failure fails the run): non-empty, ZIP integrity, manifest readable,
signature verified, not debuggable (release), expected package, expected target SDK.

## Running the same thing without GitHub

On any Linux host with Node 22, the JDK(s) and an Android SDK:

```bash
cd worker && npm ci && npm run build && cd ..
node worker/dist/cli/factory-plan.js --source ../afus-ma/mobile
ANDROID_HOME=… node worker/dist/cli/factory-build.js --source ../afus-ma/mobile --out out \
  --artifact aab --mode release --defer-signing true --expect-package pro.afusma.app
KEYSTORE_PATH=… KEYSTORE_PASSWORD=… node worker/dist/cli/factory-sign.js --dir out
```

`RUNTIME=local` means no container isolation: use it on a disposable VM (as on
GitHub runners), never on a host that holds other secrets.

## Cost and quotas

- `apk-factory` is public: standard GitHub-hosted runners are free with no minute
  quota. Logs and artifacts of its runs are **public** (artifacts are downloadable
  by any signed-in GitHub user).
- For a private or confidential project, call the workflow with `workflow_call`
  from the private repository: logs and artifacts stay private, and minutes count
  against that account's plan (2,000 min/month on GitHub Free). A UFUS debug build
  took about 3 minutes on the validation host (npm install + Gradle); the time on
  GitHub runners, including toolchain setup, has not been measured yet.
- Nothing runs on a schedule or on push, except `universal-build-selftest.yml`,
  which builds this repository's own reference project when the engine changes.

## Agent interface (CTO AIWORKPAY, Open Cortex Code, Builder, QA, REDLAC, ACDA)

Available and tested mechanism: **GitHub REST `workflow_dispatch`**, through
`scripts/serverless/request-build.sh` or the equivalent HTTP calls:

| Step | Call |
|---|---|
| Submit | `POST /repos/cortexAI-2025/apk-factory/actions/workflows/universal-build.yml/dispatches` |
| Find run | `GET /repos/cortexAI-2025/apk-factory/actions/workflows/universal-build.yml/runs?event=workflow_dispatch` → match `display_title` ending with the request id |
| Status | `GET /repos/cortexAI-2025/apk-factory/actions/runs/{run_id}` |
| Artifact | `GET /repos/cortexAI-2025/apk-factory/actions/runs/{run_id}/artifacts` → `GET …/artifacts/{id}/zip` |

Each agent needs its own token with `actions: write` on apk-factory (and nothing
else); the allow-list decides which sources it may build. A standard request is
the JSON of the inputs table above; a standard response is `build-manifest.json`.

**MCP:** no MCP server for the factory exists in this repository, and none has been
tested. An agent that has a GitHub MCP connector able to call
`workflow_dispatch` can use the REST flow above through it; that path has not been
verified here.

## Validation record (2026-12-01)

Run on a disposable Linux host with the serverless CLI (`RUNTIME=local`), JDK 17
and 21, Android SDK platform 36 / build-tools 36.0.0:

| Project | Request | Result |
|---|---|---|
| UFUS `AiWorkPay-SASU/AFUS-MA@1d17226` `mobile/` (Capacitor 8.5.2, AGP 8.13.0, Gradle 8.14.3) | apk / debug / auto → JDK 21 | SUCCESS, `app-debug.apk` 4,567,305 B, SHA-256 `3675bb52b09fe1fd15a3ed16a8d8f026478035fea037289e6b41d7dda1701373`, `pro.afusma.app` 1.0.0 (1), min 24 / target 36 / compile 36, v2 debug signature verified |
| same, second clean build | apk / debug | identical SHA-256 (byte-reproducible) |
| same | aab / release, isolated signing, no keystore | SUCCESS, 3,479,570 B, jar signature verified, not debuggable, target 36 |
| same | apk / release, isolated signing, no keystore | SUCCESS, `app-release.apk`, v2+v3 verified, not debuggable |
| `examples/reference-android` (AGP 8.2.2, Gradle 8.2.1) | apk / debug / auto → JDK 17 (with `JAVA_HOME` on 21) | SUCCESS, v2 verified |
| same | `--java 21` | refused before Gradle: "Gradle 8.2.1 cannot run on JDK 21" |

UFUS source was built from an isolated copy; no file of the UFUS repository was
modified. Permissions declared by UFUS: `CAMERA`, `INTERNET`, and the AndroidX
`DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`.

Builder image: built up to the new JDK/SDK gate; inside it JDK 17.0.21 and
21.0.13 are present, `JAVA_VERSION=17|21` switches `JAVA_HOME`, `JAVA_VERSION=11`
exits 2, platforms 29–37 and build-tools 36.0.0 are present.

On GitHub-hosted runners (branch `feature/serverless-build-engine` @ `4743f43`):

| Run | Result |
|---|---|
| Universal build self-test 46741782638 — debug APK, JDK auto | SUCCESS: JDK 17 selected, v2 signature verified, all checks PASS |
| same — release AAB, isolated signing | SUCCESS: build job produced an unsigned AAB without any secret; sign job (new VM, no project checkout) signed it, jar signature verified, not debuggable |
| CI 46741782515 — typecheck/unit, ZIP → APK + emulator, Docker native, webview (Capacitor/Cordova), flutter | SUCCESS with the rebuilt builder image (JDK 17 + 21) |
| CI 46741782515 — Docker react-native | first attempt FAILED on Maven Central HTTP 429 (rate limit while resolving `gson-2.9.1.pom`); re-run of the job: SUCCESS |
| CI 46741782515 — Docker expo (experimental, non-blocking) | FAILED: `CXX1210 expo-modules-core … No compatible library found` (native CMake/prefab). Same error on run 46511397680, which does not contain these changes: pre-existing, not a regression |

Not yet run: UFUS through the workflow itself. AFUS-MA is private, so the
workflow needs a `SOURCE_REPO_TOKEN` secret (Contents: read on AFUS-MA), and
`workflow_dispatch` is only available once `universal-build.yml` is on `main`.
Until then UFUS can go through `workflow_call` from AFUS-MA (see above).
