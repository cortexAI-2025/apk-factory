// Minimal GitHub REST client (Actions endpoints only). Honours HTTPS_PROXY/NO_PROXY
// through undici's EnvHttpProxyAgent. The token is sent in a header, never logged.
import { EnvHttpProxyAgent } from 'undici';

const proxied = process.env.HTTPS_PROXY || process.env.https_proxy;
const dispatcher = proxied ? new EnvHttpProxyAgent() : undefined;

export class GitHubError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export class GitHub {
  constructor({ token, baseUrl = process.env.APK_FACTORY_GITHUB_API || 'https://api.github.com' }) {
    if (!token) throw new GitHubError(0, 'no GitHub token for this client (see tokenEnv in the registry)');
    this.token = token;
    this.base = baseUrl.replace(/\/$/, '');
  }

  async request(method, path, { body, raw = false } = {}) {
    const res = await fetch(`${this.base}${path}`, {
      method,
      dispatcher,
      redirect: raw ? 'manual' : 'follow',
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'apk-factory-mcp',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (raw) return res;
    if (res.status === 204) return null;
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try { msg = JSON.parse(text).message || text; } catch { /* plain text */ }
      throw new GitHubError(res.status, `GitHub ${method} ${path.split('?')[0]}: ${res.status} ${msg}`.slice(0, 400));
    }
    return text ? JSON.parse(text) : null;
  }

  dispatch(repo, workflow, ref, inputs) {
    return this.request('POST', `/repos/${repo}/actions/workflows/${workflow}/dispatches`, { body: { ref, inputs } });
  }

  async workflowRuns(repo, workflow, { createdSince, perPage = 100 } = {}) {
    const q = new URLSearchParams({ per_page: String(perPage) });
    if (createdSince) q.set('created', `>=${createdSince}`);
    const r = await this.request('GET', `/repos/${repo}/actions/workflows/${workflow}/runs?${q}`);
    return r.workflow_runs || [];
  }

  run(repo, id) { return this.request('GET', `/repos/${repo}/actions/runs/${id}`); }
  async jobs(repo, id) { return (await this.request('GET', `/repos/${repo}/actions/runs/${id}/jobs?per_page=50`)).jobs || []; }
  cancel(repo, id) { return this.request('POST', `/repos/${repo}/actions/runs/${id}/cancel`); }
  async artifacts(repo, id) { return (await this.request('GET', `/repos/${repo}/actions/runs/${id}/artifacts?per_page=100`)).artifacts || []; }

  /** Downloads an artifact zip (follows GitHub's redirect to storage without the token). */
  async artifactZip(repo, artifactId) {
    const first = await this.request('GET', `/repos/${repo}/actions/artifacts/${artifactId}/zip`, { raw: true });
    let res = first;
    if (first.status >= 300 && first.status < 400) {
      const loc = first.headers.get('location');
      if (!loc) throw new GitHubError(first.status, 'artifact redirect without location');
      res = await fetch(loc, { dispatcher });
    }
    if (!res.ok) throw new GitHubError(res.status, `artifact ${artifactId}: download failed with ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
}
