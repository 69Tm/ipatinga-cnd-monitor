'use strict';
const assert = require('assert');
const { inspectNationalStatus, EVENT_TYPES } = require('../national-status-readonly');

async function run() {
  const entry = { environment: 'production', status: 'ISSUED', provider: 'NATIONAL_ISSUER', nfse_chave: '1'.repeat(50) };
  const args = { entry, environment: 'production', certData: { loaded: true, isValid: true } };
  const absent = { statusCode: 404, body: JSON.stringify({ dataHoraProcessamento: '2026-12-19T12:00:00Z', tipoAmbiente: 1, versaoAplicativo: 'test' }) };
  const checked = [];
  const deps = { readDocument: async () => ({}), transport: async req => { checked.push(req); return absent; } };
  const status = await inspectNationalStatus(args, deps);
  assert.strictEqual(status.status, 'NO_CANCELLATION_EVENT_FOUND');
  assert.strictEqual(checked.length, EVENT_TYPES.length);
  assert.ok(EVENT_TYPES.includes('105104'), 'cancellation accepted after fiscal review must be checked');
  assert.ok(checked.every(req => req.method === 'GET'));
  assert.ok(checked.every(req => req.url.startsWith('https://sefin.nfse.gov.br/SefinNacional/')));
  const xml = `<evento><infEvento Id="EVT${entry.nfse_chave}101101001"><nSeqEvento>001</nSeqEvento><pedRegEvento><infPedReg><chNFSe>${entry.nfse_chave}</chNFSe><e101101/></infPedReg></pedRegEvento></infEvento></evento>`;
  const cancelled = await inspectNationalStatus(args, { ...deps, transport: async () => ({ statusCode: 200, body: { eventoXmlGZipB64: xml } }) });
  assert.strictEqual(cancelled.status, 'CANCELLED');
  for (const bad of [
    { statusCode: 404, body: '<html>404</html>' },
    { statusCode: 404, body: JSON.stringify({ dataHoraProcessamento: '2026-12-19T12:00:00Z', tipoAmbiente: 2, versaoAplicativo: 'test' }) },
    { statusCode: 403, body: '{}' },
    { statusCode: 200, body: '{}' }
  ]) {
    const result = await inspectNationalStatus(args, { ...deps, transport: async () => bad });
    assert.strictEqual(result.status, 'STATUS_INDETERMINATE');
  }
  await assert.rejects(() => inspectNationalStatus({ ...args, environment: 'homologation' }, deps), /IDENTITY_INVALID/);
  await assert.rejects(() => inspectNationalStatus({ ...args, entry: { ...entry, provider: 'Ipatinga Sigcorp' } }, deps), /IDENTITY_INVALID/);
  await assert.rejects(() => inspectNationalStatus(args, { ...deps, readDocument: async () => { throw Error('IDENTITY_MISMATCH'); } }), /IDENTITY_MISMATCH/);
  const unavailable = await inspectNationalStatus(args, { ...deps, transport: async () => { throw Error('timeout'); } });
  assert.strictEqual(unavailable.status, 'STATUS_INDETERMINATE');
  const alphanumeric = await inspectNationalStatus({ ...args, entry: { ...entry, nfse_chave: 'A' + '1'.repeat(49) } }, deps);
  assert.strictEqual(alphanumeric.status, 'NO_CANCELLATION_EVENT_FOUND');
  console.log('✓ national read-only status checks passed');
}
module.exports = { run };
