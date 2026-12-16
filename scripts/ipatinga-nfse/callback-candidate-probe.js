'use strict';
const crypto = require('crypto');
const { sendOfficialDocumentCallback } = require('./documents');
async function main() {
  const callbackUrl = process.env.CALLBACK_CANDIDATE_URL;
  const callbackSecret = process.env.CALLBACK_SECRET;
  if (!callbackUrl || !callbackSecret) throw new Error('CALLBACK_CANDIDATE_OR_SECRET_MISSING');
  const rawOfficialBytes = Buffer.from('<probe/>');
  const sha256 = crypto.createHash('sha256').update(rawOfficialBytes).digest('hex');
  const res = await sendOfficialDocumentCallback({ callbackUrl, callbackSecret, requestId: 'probe-national-nonexistent-do-not-issue', itemIndex: 1,
    rpsNumero: '', nfseNumero: '9999999999999', codigoVerificacao: 'A'.repeat(50), rawOfficialBytes, sha256,
    fileName: 'NFSE-9999999999999-DEXMED-NACIONAL-OFFICIAL.xml', source: 'SEFIN_NACIONAL', nfseStatus: 'PENDING_STATUS_CHECK' });
  const error = String(res?.body?.error || '');
  const result = /(?:NATIONAL_)?LEDGER_ENTRY_NOT_UNIQUE/.test(error) ? 'AUTHENTICATED_LEDGER_ACCESS_OK' :
    error.includes('CALLBACK_SECRET_NOT_CONFIGURED') ? 'BRIDGE_SECRET_NOT_CONFIGURED' :
    error.includes('INVALID_HMAC_SIGNATURE') ? 'INVALID_HMAC' :
    /permiss[aã]o|permission/i.test(error) ? 'GOOGLE_PERMISSION_DENIED' : 'OTHER_RESPONSE';
  console.log('CANDIDATE_CALLBACK_RESULT=' + result);
  if (result !== 'AUTHENTICATED_LEDGER_ACCESS_OK') process.exitCode = 1;
}
main().catch(err => { const m = String(err.message || '').match(/CALLBACK_HTTP_RESPONSE_NOT_JSON \(Status (\d+)\)/);
  console.error('CANDIDATE_CALLBACK_RESULT=' + (m ? 'NON_JSON_HTTP_' + m[1] : 'REQUEST_FAILED')); process.exitCode = 1; });
