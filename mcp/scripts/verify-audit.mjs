#!/usr/bin/env node
// Checks the hash chain of an audit log: node mcp/scripts/verify-audit.mjs <audit.jsonl>
import { verifyAuditLog } from '../src/audit.mjs';
const r = verifyAuditLog(process.argv[2]);
process.stdout.write(`${JSON.stringify(r)}\n`);
process.exit(r.ok ? 0 : 1);
