'use strict';
const value = String(process.env.CALLBACK_PROBE_URL || '');
const crypto = require('crypto');
const deployments = require('./callback-known-deployments.json');
let label = value ? 'UNKNOWN_DEPLOYMENT' : 'NOT_CONFIGURED';
try {
  const parsed = new URL(value);
  const parts = parsed.pathname.split('/').filter(Boolean);
  const id = parts[parts.length - 2] || '';
  const hash = crypto.createHash('sha256').update(id).digest('hex');
  const match = deployments.find(d => d.hash === hash);
  if (match) label = 'VERSION_' + match.version;
  const any = parts.map(p => crypto.createHash('sha256').update(p).digest('hex')).map(h => deployments.find(d => d.hash === h)).find(Boolean);
  console.log('CALLBACK_URL_SHAPE=' + JSON.stringify({ scriptGoogle: parsed.hostname === 'script.google.com', pathSegments: parts.length,
    endpoint: parts.at(-1) === 'exec' ? 'exec' : parts.at(-1) === 'dev' ? 'dev' : 'other', anyVersionMatch: any ? any.version : null }));
} catch (_) {}
console.log('CALLBACK_DEPLOYMENT_CLASS=' + label);
async function checkHmac() {
  const secret = process.env.CALLBACK_PROBE_SECRET;
  if (!secret || !value) return console.log('CALLBACK_HMAC_PROBE=NOT_CONFIGURED');
  const { sendOfficialDocumentCallback } = require('./documents');
  const bytes = Buffer.from('<probe/>');
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  try {
    const response = await sendOfficialDocumentCallback({ callbackUrl: value, callbackSecret: secret, requestId: 'probe-nonexistent-do-not-issue', itemIndex: 1,
      rpsNumero: '999999999999999', nfseNumero: '999999999999999', codigoVerificacao: 'PROBE', rawOfficialBytes: bytes, sha256: sha, fileName: 'probe.xml' });
    const err = String(response?.body?.error || '');
    const expected = err.includes('LEDGER_ENTRY_NOT_FOUND');
    const invalid = err.includes('INVALID_HMAC_SIGNATURE');
    console.log('CALLBACK_HMAC_PROBE=' + (expected ? 'AUTHENTICATED_NO_LEDGER_ENTRY' : invalid ? 'INVALID_HMAC' : 'OTHER_RESPONSE'));
  } catch (_) { console.log('CALLBACK_HMAC_PROBE=REQUEST_FAILED'); }
}
checkHmac();
