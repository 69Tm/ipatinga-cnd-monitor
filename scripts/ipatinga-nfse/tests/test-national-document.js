'use strict';
const assert = require('assert');
const { validateNationalOfficialXml, readNationalOfficialNfse } = require('../national-document');

async function run() {
  const key = 'A1B2' + '1'.repeat(46);
  const dps = 'DPS313130723130240700010500901000000000000005';
  const entry = { status: 'ISSUED', nfse_chave: key, nfse_numero: '5', dps_id: dps };
  const xml = `<?xml version="1.0" encoding="UTF-8"?><NFSe xmlns="http://www.sped.fazenda.gov.br/nfse"><infNFSe Id="NFS${key}"><nNFSe>5</nNFSe><DPS><infDPS Id="${dps}"><tpAmb>2</tpAmb><prest><CNPJ>31302407000105</CNPJ></prest></infDPS></DPS></infNFSe></NFSe>`;
  const certData = { loaded: true, isValid: true };
  let calls = 0;
  const result = await readNationalOfficialNfse({ entry, environment: 'homologation', certData }, {
    provider: { getNfse: async ({ accessKey }) => { calls++; assert.strictEqual(accessKey, key); return { status: 'FOUND', xml }; } }
  });
  assert.strictEqual(calls, 1);
  assert.deepStrictEqual(result.bytes, Buffer.from(xml, 'utf8'));
  assert.strictEqual(result.sha256.length, 64);
  for (const bad of [xml.replace('>5</nNFSe>', '>6</nNFSe>'), xml.replace(dps, 'DPS' + '9'.repeat(42)), xml.replace('31302407000105', '0'.repeat(14)), xml.replace('<tpAmb>2', '<tpAmb>1')]) {
    assert.throws(() => validateNationalOfficialXml(bad, entry, 'homologation'), /NATIONAL_DOCUMENT_IDENTITY_MISMATCH/);
  }
  assert.throws(() => validateNationalOfficialXml(xml, { ...entry, nfse_chave: '123' }, 'homologation'), /IDENTITY_INCOMPLETE/);
  assert.throws(() => validateNationalOfficialXml('<NFSe>', entry, 'homologation'), /XML_INVALID/);
  await assert.rejects(() => readNationalOfficialNfse({ entry, environment: 'homologation', certData }, { provider: { getNfse: async () => ({ status: 'NOT_FOUND', statusCode: 404 }) } }), /QUERY_FAILED/);
  console.log('✓ test-national-document.js PASSED');
}
module.exports = { run };
