'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { finalizeNationalDocument } = require('../national-finalize-document');
const { DOC_HEADERS } = require('../national-work-plan');
const bytes = Buffer.from('synthetic official xml');
const sha = crypto.createHash('sha256').update(bytes).digest('hex');
const entry = { environment:'production', request_id:'req', item_index:'1', status:'ISSUED', provider:'NATIONAL_ISSUER', nfse_numero:'123', nfse_chave:'A'.repeat(50), dps_id:'dps' };
const row = ['req','1','','123','NFSE_XML','SEFIN_NACIONAL','file',sha,'ARCHIVED_PENDING_STATUS','date',''];
function dependencies(overrides = {}) {
  const writes = [];
  return { writes, spreadsheetId:'test', readSheetValues:async () => [DOC_HEADERS,row], downloadDriveFile:async () => bytes,
    readNationalOfficialNfse:async () => ({ bytes, sha256:sha }), inspectNationalStatus:async () => ({ status:'NO_CANCELLATION_EVENT_FOUND' }),
    updateSheetValues:async (...args) => writes.push(args), now:() => new Date('2026-12-19T12:00:00Z'), ...overrides };
}
test('só promove XML idêntico após consulta segura e registra prova temporal', async () => {
  const d = dependencies(); assert.equal((await finalizeNationalDocument({ entry, certData:{} }, d)).status, 'READY');
  assert.equal(d.writes.length, 1); assert.match(d.writes[0][1], /I2:K2/);
  assert.deepEqual(d.writes[0][2], [['READY','date','SEFIN_EVENT_CHECK_V1:2026-12-19T12:00:00.000Z']]);
});
test('cancelada bloqueia; resposta ambígua e hash divergente não liberam documento', async () => {
  const cancelled = dependencies({ inspectNationalStatus:async () => ({ status:'CANCELLED' }) });
  assert.equal((await finalizeNationalDocument({ entry, certData:{} }, cancelled)).status, 'CANCELLED');
  assert.equal(cancelled.writes[0][2][0][0], 'CANCELLED');
  const unknown = dependencies({ inspectNationalStatus:async () => ({ status:'STATUS_INDETERMINATE' }) });
  assert.equal((await finalizeNationalDocument({ entry, certData:{} }, unknown)).status, 'STATUS_PENDING');
  assert.equal(unknown.writes.length, 0);
  const mismatch = dependencies({ downloadDriveFile:async () => Buffer.from('other') });
  await assert.rejects(() => finalizeNationalDocument({ entry, certData:{} }, mismatch), /HASH_MISMATCH/);
  assert.equal(mismatch.writes.length, 0);
});
test('alteração concorrente da linha bloqueia a promoção', async () => {
  let reads = 0;
  const d = dependencies({ readSheetValues:async () => [DOC_HEADERS, ++reads === 1 ? row : [...row.slice(0,6),'other',...row.slice(7)]] });
  await assert.rejects(() => finalizeNationalDocument({ entry, certData:{} }, d), /DOCUMENT_CHANGED/);
  assert.equal(d.writes.length, 0);
});
