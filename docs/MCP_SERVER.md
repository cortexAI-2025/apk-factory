# APK Factory MCP server

`mcp/` is a stdio MCP server that lets authorised agents (CTO AIWORKPAY, Open
Cortex Code, Builder, QA, REDLAC, ACDA) request, follow and verify Android builds.
It runs on the agent's own machine, next to the agent: no server to host, no
subscription. Builds run on GitHub Actions through
`.github/workflows/universal-build.yml` (see `SERVERLESS_BUILD.md`).

## Tools

| Tool | What it does | GitHub access |
|---|---|---|
| `detect_framework` | Framework, Gradle/AGP/Kotlin/Capacitor versions, compile/target/min SDK, JDK decision | read (shallow fetch) or `local_path` |
| `validate_project` | Ready or not, with reasons: engine exists, JDK/Gradle compatible, request accepted by the workflow rules, framework as expected. Expo is reported as experimental | read or `local_path` |
| `request_build` | Checks quotas, validates with the workflow's own script, dispatches, returns `request_id`, `run_id`, `run_url` | Actions write |
| `get_build_status` | Run status, job results, artifacts | Actions read |
| `cancel_build` | Cancels a running build | Actions write |
| `get_build_artifacts` | Lists verified artifacts; with `download: true`, downloads them, checks every `.sha256`, returns `build-manifest.json` | Actions read |
| `verify_artifact` | Inspects a local APK/AAB (package, version, SDKs, permissions, signer, packaged Capacitor URL, SHA-256) against expectations | none |

The verdicts come from the factory's own code (detector, JDK resolver, request
validator, artifact checks), so an agent sees exactly what the pipeline applies.

## Access control

| Layer | Mechanism |
|---|---|
| Authentication | `APK_FACTORY_AGENT_ID` + `APK_FACTORY_AGENT_KEY`; the registry stores only `sha256(key)`, compared in constant time. A wrong key stops the server at startup. |
| Authorisation | per agent: allowed clients and allowed tools (`"*"` or a list) |
| Client isolation | per client: its repositories, its dispatch repository/workflow, its own GitHub token (`tokenEnv`). A run is accepted only if it belongs to the client's workflow **and** its name carries a request id `mcp-<client>-…`. Repositories outside the client entry are refused. |
| Quotas | per client: builds per 24 h and concurrent builds, counted from GitHub's run list (cannot be reset locally) |
| Audit | every call (allowed, denied, quota, error) appended to a hash-chained JSON-lines log; secrets redacted. `node mcp/scripts/verify-audit.mjs <log>` checks the chain. |

The GitHub token is the real boundary: give each client token only
**Actions: read and write** (fine-grained token) on that client's dispatch
repository, plus **Contents: read** if agents use `detect_framework` without
`local_path`. The workflow's allow-list and confidentiality rule still apply
server side, whatever the agent does with the token.

## Setup

```bash
cd worker && npm ci && npm run build && cd ..        # the MCP server reuses worker/dist
cd mcp && npm ci && cd ..
node mcp/scripts/new-agent-key.mjs                    # prints the key (for the agent) and its sha256 (for the registry)
cp config/mcp/registry.example.json ~/.apk-factory-mcp/registry.json   # fill keySha256, adjust clients/quotas
```

Agent host configuration (any MCP client):

```json
{
  "mcpServers": {
    "apk-factory": {
      "command": "node",
      "args": ["/path/to/apk-factory/mcp/src/server.mjs"],
      "env": {
        "APK_FACTORY_MCP_CONFIG": "/home/agent/.apk-factory-mcp/registry.json",
        "APK_FACTORY_AGENT_ID": "qa",
        "APK_FACTORY_AGENT_KEY": "<key printed by new-agent-key>",
        "APK_FACTORY_TOKEN_UFUS": "<fine-grained token for AiWorkPay-SASU/afus-ma>"
      }
    }
  }
}
```

## Client kinds

- `client-caller` (private projects, e.g. UFUS): the client repository holds a
  small caller workflow (`.github/workflows/apk-factory.yml`) that calls the
  factory's reusable workflow pinned to a commit. Builds, logs and artifacts stay
  in the private repository; the official keystore stays in its secrets.
- `factory` (public projects): dispatches `universal-build.yml` in apk-factory.
  Refused for private sources by the workflow itself.

`request_build` needs the target workflow on the dispatch repository's default
branch: GitHub only accepts `workflow_dispatch` for workflows present there.

## Tests

`mcp/tests/mcp-e2e.test.mjs` drives the server with the official MCP SDK client
over stdio against a fake GitHub API that accepts each client's token only on its
own repository: authentication, the seven tools, dispatch inputs, request
validation, client isolation, tool permissions, quotas, artifact download with
SHA-256 checks, the factory detector on a real project, and the audit chain
(including tamper detection). Run: `cd mcp && npm test` (after building `worker/`).
