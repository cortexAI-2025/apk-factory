# Security audit — serverless build engine and MCP server (V1.1)

Scope: `.github/workflows/universal-build.yml`, `worker/src/cli/*`, the shared
pipeline stages and engines it runs, `scripts/serverless/*`, `mcp/`. Audit date:
2026-12-02. Status of each mitigation: **implemented + tested** (regression test
named), **implemented** (no automated test), or **residual** (accepted or open).

## Trust boundaries

```
 caller (Actions UI, REST, MCP agent)
        │ inputs (untrusted strings)
        ▼
 build job ─ fresh VM ─ runs PROJECT CODE (npm scripts, Gradle plugins, Flutter tooling)
        │ holds: read-only checkout token (not persisted). No signing secret.
        │ output: artifacts + build-report.json  → treated as UNTRUSTED
        ▼
 verify / sign job ─ new VM ─ never checks out or runs the project
        │ holds: signing secrets (sign job only, environment "release-signing")
        │ output: signed + inspected artifacts, build-manifest.json → TRUSTED
        ▼
 artifact (14 days) in the repository that ran the workflow
```

## Risks and mitigations

### 1. Untrusted repositories

| Risk | Mitigation | Status |
|---|---|---|
| Build of an arbitrary repository | `config/serverless-sources.txt` allow-list, read at the factory commit being run (never from the caller) | implemented + tested (`validate-request: owner wildcard…`) |
| Shell injection through inputs | inputs reach shell only via `env:`; regex validation of every input before checkout; no `${{ }}` inside `run:` | implemented + tested (`injection and traversal attempts are refused`, `workflow: no ${{ }} expression…`) |
| `source_dir` traversal / symlink escape | regex + `realpath` containment after checkout; the extract stage refuses symlinks | implemented + tested |
| Wrong revision built | full-SHA `commit` input; checkout verified equal | implemented |
| Malicious Gradle wrapper JAR | `gradle/actions/wrapper-validation` (official checksums) before any build step | implemented + tested (`workflow isolation…` asserts order) |
| Project forges the result (fake APK, fake manifest, fake checks) | the build VM's output is untrusted; the verify/sign VM recomputes everything (inspection with aapt2/apksigner/jarsigner, SHA-256, checks); expectations come from validated job outputs set before project code runs | implemented + tested (`finalize: an unreadable artifact fails its checks`) |
| Project persists a process into later steps | trusted steps run on a different VM | implemented |
| Malicious code inside the produced app | **residual**: the factory compiles what the project contains. The source scan (`04-scan`) only flags obvious patterns (critical/high block). Review of application code stays the client's responsibility. |
| Exfiltration from the build VM (network is open on GitHub runners) | **residual**: the build VM only holds the read-only source token and the client's own code. The Docker worker path keeps its egress proxy; GitHub runners have no egress filter. |

### 2. Secrets

| Risk | Mitigation | Status |
|---|---|---|
| Keystore visible to project code | keystore only in the `sign` job, which never checks out or runs the project; decoded with `umask 077` to `$RUNNER_TEMP`, deleted after use; passwords go to keytool/apksigner through env/files, never argv | implemented + tested (`workflow: verify and sign jobs never check out…`) |
| Release signed with another identity | a release is signed only with the supplied keystore; a generated key needs `allow_ephemeral_key` (workflow_call only, not offered to dispatch); the artifact's signer must be exactly that keystore's certificate (and the optional `expect_signer_sha256`); a release signed with the Android debug key fails | implemented + tested (`finalize: a release is never signed with a generated key…`, `official signer…`, `debug key is refused`) |
| Project self-signs its release with its own key | `expected-signer` check against the keystore certificate | implemented + tested |
| Source token leak | `persist-credentials: false`; MCP clones pass the token through `GIT_CONFIG_*` env (not argv) and redact it from errors | implemented |
| Secrets in logs | `redact()` on pipeline logs; GitHub masks secrets; MCP audit log redacts token/key/password arguments | implemented + tested (`audit log: … holds no secret`) |
| Agent keys | stored as SHA-256 in the registry; constant-time comparison | implemented + tested (`a wrong agent key is refused at startup`) |

### 3. Confidentiality of client projects

| Risk | Mitigation | Status |
|---|---|---|
| Private source built in the public factory → public logs/artifacts | a private source is built only by a run belonging to the same repository; unreadable visibility = private (fail closed) | implemented + tested (`confidentiality: …`) |
| Artifacts readable by others | artifacts live in the repository that ran the workflow, with its visibility; retention 14 days (unverified build output: 3 days) | implemented |
| Cross-client access through the MCP server | per-client token (GitHub enforces repository scope), ownership check of every run (workflow path + client-scoped request id), repositories checked against the client entry | implemented + tested (`client isolation…`) |

### 4. Gradle scripts and dependencies

| Risk | Mitigation | Status |
|---|---|---|
| Gradle plugins/scripts run arbitrary code | they run only on the untrusted build VM (see 1) | implemented |
| Dependency confusion / poisoned artifacts from public repositories | **residual**: Gradle and npm resolve from the repositories the project declares. Lockfiles are honoured (`npm ci`) when present. No dependency verification metadata is enforced (Gradle `verification-metadata.xml` is used only if the project ships one). |
| Factory's own dependencies | actions pinned to commit SHAs; `npm ci` from committed lockfiles (worker, mcp) | implemented + tested (`actions pinned to SHAs`) |
| Maven Central throttling (429, and 404 for existing files) on shared runner IPs | serverless runtime: Gradle retry budget (8 tries, exponential backoff) and Maven Central resolved through Google's mirror `maven-central.storage-download.googleapis.com` via a Gradle init script; `APK_FACTORY_MAVEN_MIRROR=off` restores Central | implemented + tested (`local runtime resolves Maven Central through the mirror…`) |
| Trust moved to the mirror | the mirror is a byte-identical copy of Central operated by Google; Gradle checks the checksums it serves (same trust level as Central without verification metadata). New releases can appear on the mirror with a short delay | residual (accepted) |

### 5. Quotas and abuse

| Risk | Mitigation | Status |
|---|---|---|
| An agent floods builds | per-client daily and concurrent quotas counted from GitHub's own run list (cannot be reset locally) | implemented + tested (`quotas…`) |
| An agent bypasses the MCP server with its token | **residual by design**: the GitHub token is the real capability. Give each client token only "Actions: read and write" on that client's dispatch repository; the workflow's allow-list and confidentiality rule still apply server-side. |
| Audit log tampering | hash chain; `mcp/scripts/verify-audit.mjs` | implemented + tested (`tampering is detected`) |

## Findings fixed during this audit

1. Debug artifacts were inspected on the same VM that ran project code (a project
   could forge its own manifest). Fixed: verification moved to a clean VM for every mode.
2. Releases fell back to a generated key when no keystore secret existed. Fixed:
   refused unless `allow_ephemeral_key`.
3. The public factory could build private sources into public logs. Fixed:
   confidentiality rule.
4. `validate-request.sh` wrote to `/dev/stdout`, which fails when stdout is a socket
   (MCP). Fixed.
5. Workflow-level concurrency keyed on the run id would cancel matrix calls of the
   reusable workflow. Fixed.

## Open items for the founder

- Confirm the official upload certificate fingerprint from Play Console (App
  integrity) and pass it as `expect_signer_sha256` for every release.
- Scope each agent's GitHub token to one dispatch repository.
- Add required reviewers to the `release-signing` environment in each client repository.
