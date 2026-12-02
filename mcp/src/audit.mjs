// Append-only, hash-chained audit log (JSON lines). Each entry carries the hash of the
// previous one, so an edited or removed line breaks the chain (verifyAuditLog).
// Secrets never reach it: arguments are passed through redactArgs first.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const GENESIS = '0'.repeat(64);
const SECRET_KEYS = /token|key|password|secret|authorization/i;

export function redactArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (SECRET_KEYS.test(k) && !/sha256|^expect_|signer/i.test(k)) out[k] = '[redacted]';
    else if (typeof v === 'string' && v.length > 300) out[k] = `${v.slice(0, 300)}…`;
    else out[k] = v;
  }
  return out;
}

const hashOf = (prev, body) => createHash('sha256').update(prev).update(JSON.stringify(body)).digest('hex');

function lastHash(file) {
  if (!existsSync(file)) return GENESIS;
  const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  if (lines.length === 0) return GENESIS;
  return JSON.parse(lines[lines.length - 1]).hash;
}

export class AuditLog {
  constructor(file) {
    this.file = file;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.prev = lastHash(file);
  }

  record({ agent, client, tool, args, outcome, detail }) {
    const body = { ts: new Date().toISOString(), agent: agent || null, client: client || null, tool, args: redactArgs(args), outcome, detail: detail || null, prev: this.prev };
    const hash = hashOf(this.prev, body);
    appendFileSync(this.file, `${JSON.stringify({ ...body, hash })}\n`, { mode: 0o600 });
    this.prev = hash;
    return hash;
  }
}

/** Returns { ok, entries, brokenAt } — brokenAt is the 1-based line where the chain breaks. */
export function verifyAuditLog(file) {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { return { ok: false, entries: lines.length, brokenAt: i + 1 }; }
    const { hash, ...body } = e;
    if (body.prev !== prev || hashOf(prev, body) !== hash) return { ok: false, entries: lines.length, brokenAt: i + 1 };
    prev = hash;
  }
  return { ok: true, entries: lines.length, brokenAt: null };
}
