// Markdown summary of a build-manifest.json for $GITHUB_STEP_SUMMARY.
'use strict';
const fs = require('fs');

const m = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const r = m.buildReport || {};
const lines = [
  `### APK Factory — ${m.status}`,
  '',
  `Source: \`${m.source.repository}@${m.source.commit}\` (${m.source.directory})`,
  `Request: ${m.request.artifact}/${m.request.mode} · framework ${r.toolchain?.framework || '?'} · JDK ${r.toolchain?.java || '?'} (build report, untrusted)`,
  `Signing: ${m.signing.kind}${m.signing.keystoreCertSha256 ? ` · certificate \`${m.signing.keystoreCertSha256}\`` : ''}`,
];
if (m.failure) lines.push('', `**Failure:** ${m.failure}`);
if (m.artifacts.length) {
  lines.push('', '| file | bytes | sha256 | package | version | target | signer |', '|---|---|---|---|---|---|---|');
  for (const a of m.artifacts) {
    lines.push(`| ${a.file} | ${a.sizeBytes} | \`${a.sha256}\` | ${a.packageName} | ${a.versionName} (${a.versionCode}) | ${a.targetSdk} | \`${(a.signature.signerSha256[0] || 'none').slice(0, 16)}…\` ${a.signature.verified ? '✓' : '✗'} |`);
  }
  lines.push('', '| check | result |', '|---|---|');
  for (const a of m.artifacts) for (const c of a.checks) lines.push(`| ${a.file} ${c.name} | ${c.ok ? 'PASS' : '**FAIL**'} — ${c.detail} |`);
}
process.stdout.write(`${lines.join('\n')}\n`);
