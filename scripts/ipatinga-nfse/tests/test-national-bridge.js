'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { sendOfficialDocumentCallback } = require('../documents');

async function run() {
  const key = 'A1B2' + '1'.repeat(46), bytes = Buffer.from('<NFSe/>');
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const ledger = [['environment','request_id','item_index','status','nfse_numero','nfse_chave'], ['production','request-1','1','ISSUED','7',key]];
  const docs = [['request_id','item_index','rps_numero','nfse_numero','tipo','source','drive_file_id','sha256','status','created_at','error']];
  let creates = 0, releases = 0;
  const file = { getId: () => 'file1', getBlob: () => ({ getBytes: () => bytes }) };
  const sheet = { getDataRange: () => ({ getValues: () => docs }), appendRow: row => docs.push(row), getRange: r => ({ setValues: rows => { docs[r-1] = rows[0]; } }) };
  const ss = { getSheetByName: n => n === 'Ledger NFS-e Nacional' ? { getDataRange: () => ({ getValues: () => ledger }) } : n === 'Documentos NFS-e' ? sheet : null };
  const cache = new Map();
  const scope = { console, Date, SpreadsheetApp: { openById: () => ss },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'test-secret' }) },
    CacheService: { getScriptCache: () => ({ get: k => cache.get(k), put: (k,v) => cache.set(k,v) }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => { releases++; } }) },
    DriveApp: { getFileById: () => file, getFolderById: () => ({ getFilesByName: () => ({ hasNext: () => false }), createFile: () => { creates++; return file; } }) },
    Utilities: { DigestAlgorithm: { SHA_256: 'SHA_256' }, computeDigest: (_, b) => [...crypto.createHash('sha256').update(Buffer.from(b)).digest()],
      computeHmacSha256Signature: (s,k) => [...crypto.createHmac('sha256',k).update(s).digest()], base64Decode: s => [...Buffer.from(s,'base64')], newBlob: b => b },
    ContentService: { MimeType: { JSON: 'JSON' }, createTextOutput: s => ({ value: s, setMimeType() { return this; } }) } };
  const source = fs.readFileSync(path.resolve(__dirname, '../../../apps-script/national-callback-bridge/Code.gs'), 'utf8');
  const ctx = vm.createContext(scope); vm.runInContext(source, ctx);
  async function payload() {
    let out;
    await sendOfficialDocumentCallback({ callbackUrl: 'https://example.invalid', callbackSecret: 'test-secret', requestId: 'request-1', itemIndex: 1,
      rpsNumero: '', nfseNumero: '7', codigoVerificacao: key, rawOfficialBytes: bytes, sha256: sha,
      fileName: 'NFSE-7-DEXMED-NACIONAL-OFFICIAL.xml', source: 'SEFIN_NACIONAL', nfseStatus: 'PENDING_STATUS_CHECK' },
    { httpPost: async p => { out = p.payload; return {}; } });
    return out;
  }
  const call = p => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(p) } }).value);
  const firstPayload = await payload();
  const first = call(firstPayload);
  assert.strictEqual(first.status, 'ARCHIVED_PENDING_STATUS');
  assert.strictEqual(docs[1][2], ''); assert.strictEqual(docs[1][8], 'ARCHIVED_PENDING_STATUS');
  assert.strictEqual(call(firstPayload).error, 'NONCE_REPLAY');
  const replay = call(await payload()); assert.strictEqual(replay.idempotent, true); assert.strictEqual(creates, 1);
  const forged = await payload(); forged.codigo_verificacao = 'B'.repeat(50);
  assert.strictEqual(call(forged).error, 'INVALID_HMAC_SIGNATURE');
  const incorrect = await payload(); incorrect.nfse_status = 'NORMAL'; assert.strictEqual(call(incorrect).error, 'INVALID_PAYLOAD');
  ledger[1][4] = '8'; assert.strictEqual(call(await payload()).error, 'LEDGER_IDENTITY_MISMATCH');
  assert.ok(releases >= 3); assert.strictEqual(creates, 1);
  assert.deepStrictEqual(Object.keys(JSON.parse(ctx.doGet().value)).sort(), ['ok','service']);
  console.log('✓ test-national-bridge.js PASSED');
}
module.exports = { run };
