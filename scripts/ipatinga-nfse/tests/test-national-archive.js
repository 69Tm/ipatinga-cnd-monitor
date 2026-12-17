'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const http = require('http');
const { fetchNationalOfficialDocument, sendOfficialDocumentCallback } = require('../documents');
const { archiveAfterNationalIssue } = require('../national-postissue');

async function run() {
  const postArgs = { summary: { status: 'ISSUED', provider: 'NATIONAL_ISSUER' }, operation: 'issue', environment: 'production', requestId: 'req1', itemIndex: 1, certData: {}, dryRun: false };
  let archiveCalls = 0;
  const postDeps = { fetchNationalOfficialDocument: async () => { archiveCalls++; return { status: 'ARCHIVED_PENDING_STATUS' }; } };
  assert.strictEqual(await archiveAfterNationalIssue(postArgs, postDeps), 'ARCHIVED_PENDING_STATUS');
  assert.strictEqual(await archiveAfterNationalIssue({ ...postArgs, summary: { status: 'ALREADY_ISSUED', provider: 'NATIONAL_ISSUER' } }, postDeps), 'ARCHIVED_PENDING_STATUS');
  assert.strictEqual(await archiveAfterNationalIssue({ ...postArgs, dryRun: true }, postDeps), null);
  assert.strictEqual(await archiveAfterNationalIssue({ ...postArgs, environment: 'homologation' }, postDeps), null);
  assert.strictEqual(await archiveAfterNationalIssue({ ...postArgs, summary: { status: 'UNKNOWN_AFTER_TIMEOUT', provider: 'NATIONAL_ISSUER' } }, postDeps), null);
  assert.strictEqual(archiveCalls, 2);
  assert.strictEqual(await archiveAfterNationalIssue(postArgs, { fetchNationalOfficialDocument: async () => { throw new Error('private payload'); } }), 'DOCUMENT_PENDING');
  const key = 'A1B2' + '1'.repeat(46), bytes = Buffer.from('<NFSe/>');
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const entry = { environment: 'production', request_id: 'req1', item_index: '1', status: 'ISSUED', nfse_numero: '7', nfse_chave: key };
  const deps = { loadNationalLedger: async () => [entry], callbackUrl: 'https://example.invalid', callbackSecret: 'test',
    readNationalOfficialNfse: async () => ({ bytes, sha256: sha, nfseNumero: '7', accessKey: key }),
    sendOfficialDocumentCallback: async args => { assert.strictEqual(args.rpsNumero, ''); assert.strictEqual(args.source, 'SEFIN_NACIONAL');
      assert.strictEqual(args.nfseStatus, 'PENDING_STATUS_CHECK'); return { body: { ok: true, status: 'ARCHIVED_PENDING_STATUS', drive_file_id: 'file1', sha256: sha } }; } };
  const result = await fetchNationalOfficialDocument({ requestId: 'req1', environment: 'production' }, deps);
  assert.strictEqual(result.status, 'ARCHIVED_PENDING_STATUS');
  const prevLegacyUrl = process.env.NFSE_DOCUMENT_CALLBACK_URL, prevLegacySecret = process.env.NFSE_DOCUMENT_CALLBACK_SECRET;
  const prevNationalUrl = process.env.NATIONAL_DOCUMENT_CALLBACK_URL, prevNationalSecret = process.env.NATIONAL_DOCUMENT_CALLBACK_SECRET;
  try {
    process.env.NFSE_DOCUMENT_CALLBACK_URL = 'https://legacy.invalid'; process.env.NFSE_DOCUMENT_CALLBACK_SECRET = 'legacy';
    delete process.env.NATIONAL_DOCUMENT_CALLBACK_URL; delete process.env.NATIONAL_DOCUMENT_CALLBACK_SECRET;
    await assert.rejects(() => fetchNationalOfficialDocument({ requestId: 'req1', environment: 'production' }, { ...deps, callbackUrl: '', callbackSecret: '' }), /NATIONAL_DOCUMENT_CALLBACK_REQUIRED/);
  } finally {
    for (const [name, value] of Object.entries({ NFSE_DOCUMENT_CALLBACK_URL: prevLegacyUrl, NFSE_DOCUMENT_CALLBACK_SECRET: prevLegacySecret,
      NATIONAL_DOCUMENT_CALLBACK_URL: prevNationalUrl, NATIONAL_DOCUMENT_CALLBACK_SECRET: prevNationalSecret })) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
  await assert.rejects(() => fetchNationalOfficialDocument({ requestId: 'req1', environment: 'homologation' }, deps), /PRODUCTION_ONLY/);
  await assert.rejects(() => fetchNationalOfficialDocument({ requestId: 'unknown', environment: 'production' }, deps), /LEDGER_NOT_ISSUED/);
  let posted;
  await sendOfficialDocumentCallback({ callbackUrl: 'https://example.invalid', callbackSecret: 'test', requestId: 'req1', itemIndex: 1,
    rpsNumero: '', nfseNumero: '7', codigoVerificacao: key, rawOfficialBytes: bytes, sha256: sha, fileName: 'nfse.xml',
    source: 'SEFIN_NACIONAL', nfseStatus: 'PENDING_STATUS_CHECK' }, { httpPost: async p => { posted = p; return {}; } });
  assert.strictEqual(posted.payload.source, 'SEFIN_NACIONAL');
  assert.strictEqual(posted.payload.rps_numero, '');
  assert.strictEqual(posted.payload.signature, crypto.createHmac('sha256', 'test').update(posted.canonicalString).digest('hex'));

  // Uma ponte sem resposta não pode manter o workflow fiscal bloqueado indefinidamente.
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { Location: '/hang' }); res.end(); }
    if (req.url === '/partial') { res.writeHead(200); res.write('{'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const route of ['/hang', '/redirect', '/partial']) {
      await assert.rejects(() => sendOfficialDocumentCallback({ callbackUrl: `http://127.0.0.1:${server.address().port}${route}`,
        callbackSecret: 'test', requestId: 'req1', rpsNumero: '', nfseNumero: '7', codigoVerificacao: key,
        rawOfficialBytes: bytes, sha256: sha, fileName: 'nfse.xml' }, { callbackTimeoutMs: 100 }), /CALLBACK_TIMEOUT/);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }

  const rows = [['request_id','item_index','rps_numero','nfse_numero','tipo','source','drive_file_id','sha256','status','created_at','error']];
  const ledgerRows = [['environment','request_id','item_index','status','nfse_numero','nfse_chave'], ['production','req1','1','ISSUED','7',key]];
  const file = { getId: () => 'file1', getBlob: () => bytes };
  const sheet = { getDataRange: () => ({ getValues: () => rows }), appendRow: r => rows.push(r), getRange: (r) => ({ setValues: vs => { rows[r-1] = vs[0]; } }) };
  const ss = { getSheetByName: n => n === 'Ledger NFS-e Nacional' ? { getDataRange: () => ({ getValues: () => ledgerRows }) } : null };
  const source = fs.readFileSync(path.resolve(__dirname, '../../../apps-script/Codigo_v3.4.3_patched.gs'), 'utf8');
  const ctx = vm.createContext({ console, Date });
  vm.runInContext(source, ctx);
  ctx.obterAbaDocumentos_ = () => sheet;
  ctx.calcularSha256Blob_ = blob => crypto.createHash('sha256').update(blob).digest('hex');
  ctx.DriveApp = { getFolderById: () => ({ getFilesByName: () => ({ hasNext: () => false }), createFile: () => file }), getFileById: () => file };
  ctx.Utilities = { newBlob: b => b, base64Decode: b => Buffer.from(b, 'base64'),
    computeHmacSha256Signature: (message, secret) => crypto.createHmac('sha256', secret).update(message).digest() };
  ctx.LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) };
  ctx.PropertiesService = { getScriptProperties: () => ({ getProperty: () => 'test' }) };
  ctx.CacheService = { getScriptCache: () => ({ get: () => null, put: () => {} }) };
  ctx.abrirPlanilhaNfse_ = () => ss;
  ctx.calcularSha256Bytes_ = b => crypto.createHash('sha256').update(b).digest('hex');
  ctx.bytesToHex_ = b => Buffer.from(b).toString('hex');
  const doc = { requestId: 'req1', itemIndex: '1', nfseNumero: '7', accessKey: key, rawBytes: bytes, sha256: sha, fileName: 'nfse.xml' };
  const first = ctx.arquivarXmlNacionalPendente_(ss, doc);
  assert.strictEqual(first.status, 'ARCHIVED_PENDING_STATUS');
  assert.strictEqual(rows[1][2], '');
  assert.strictEqual(rows[1][8], 'ARCHIVED_PENDING_STATUS');
  assert.strictEqual(ctx.arquivarXmlNacionalPendente_(ss, doc).idempotent, true);
  const callback = ctx.processarCallbackDocumentoNfse_({}, posted.payload, '');
  assert.strictEqual(callback.status, 'ARCHIVED_PENDING_STATUS');
  assert.strictEqual(callback.idempotent, true);
  assert.throws(() => ctx.processarCallbackDocumentoNfse_({}, { ...posted.payload, nfse_status: 'NORMAL' }, ''), /NATIONAL_DOCUMENT_PAYLOAD_INVALID/);
  assert.throws(() => ctx.processarCallbackDocumentoNfse_({}, { ...posted.payload, codigo_verificacao: 'B'.repeat(50) }, ''), /INVALID_HMAC_SIGNATURE/);
  assert.throws(() => ctx.arquivarXmlNacionalPendente_(ss, { ...doc, accessKey: 'B'.repeat(50) }), /IDENTITY_MISMATCH/);
  ledgerRows.push([...ledgerRows[1]]);
  assert.throws(() => ctx.arquivarXmlNacionalPendente_(ss, doc), /ENTRY_NOT_UNIQUE/);
  console.log('✓ test-national-archive.js PASSED');
}
module.exports = { run };
