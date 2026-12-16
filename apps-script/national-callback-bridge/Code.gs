'use strict';

// Ponte isolada: não oferece painel nem operações administrativas. A emissão,
// assinatura e consulta fiscal permanecem exclusivamente na engine Node.
const NFSE_SHEET_ID_ = '1-qnJjv0YuZkrAHnfiyJuyKiU3lR3VzFl76nNQ1DCHWo';
const NFSE_FOLDER_ID_ = '16Dw9pUbpv_ViCP6a2MAgUbW1h37t3859';

function hex_(bytes) { return bytes.map(b => ('0' + ((b + 256) % 256).toString(16)).slice(-2)).join(''); }
function sha_(bytes) { return hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes)); }
function equal_(a, b) {
  if (a.length !== b.length) return false;
  let result = 0; for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}
function response_(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }

function doGet() { return response_({ ok: true, service: 'nfse-national-archive' }); }

function doPost(e) {
  try {
    const p = JSON.parse(String(e?.postData?.contents || ''));
    const s = key => String(p[key] || '').trim();
    const requestId = s('request_id'), item = s('item_index'), number = s('nfse_numero');
    const key = s('codigo_verificacao').toUpperCase(), hash = s('sha256').toLowerCase();
    const timestamp = s('timestamp'), nonce = s('nonce'), signature = s('signature').toLowerCase();
    const filename = s('file_name'), source = s('source'), status = s('nfse_status');
    if (s('action') !== 'nfse_document_callback' || source !== 'SEFIN_NACIONAL' || s('tipo') !== 'NFSE_XML' ||
        s('rps_numero') || status !== 'PENDING_STATUS_CHECK' || !/^[A-Za-z0-9._:-]{1,128}$/.test(requestId) || !/^[1-9]\d{0,2}$/.test(item) || !/^\d{1,13}$/.test(number) ||
        !/^[A-Z0-9]{50}$/.test(key) || !/^[a-f0-9]{64}$/.test(hash) || !/^[a-f0-9]{64}$/.test(signature) ||
        filename !== ('NFSE-' + number + '-DEXMED-NACIONAL-OFFICIAL.xml') || !timestamp || !/^[A-Za-z0-9-]{1,80}$/.test(nonce) ||
        !s('xml_base64') || s('xml_base64').length > 5600000) throw new Error('INVALID_PAYLOAD');
    const secret = PropertiesService.getScriptProperties().getProperty('NFSE_DOCUMENT_CALLBACK_SECRET');
    if (!secret) throw new Error('CALLBACK_SECRET_NOT_CONFIGURED');
    const bytes = Utilities.base64Decode(s('xml_base64'));
    if (sha_(bytes) !== hash) throw new Error('HASH_MISMATCH');
    const canonical = [timestamp, nonce, s('action'), requestId, item, '', number, key, 'NFSE_XML', source, hash,
      filename, hash, status, s('nfse_cancelada_at'), s('codigo_cancelamento')].join('\n');
    if (!equal_(hex_(Utilities.computeHmacSha256Signature(canonical, secret)), signature)) throw new Error('INVALID_HMAC_SIGNATURE');
    if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > 300000) throw new Error('TIMESTAMP_INVALID');
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(30000)) throw new Error('LOCK_UNAVAILABLE');
    try {
      const cache = CacheService.getScriptCache(), cacheKey = 'NFSE_NONCE_' + nonce;
      if (cache.get(cacheKey)) throw new Error('NONCE_REPLAY');
      cache.put(cacheKey, '1', 600);
      return response_(archive_(requestId, item, number, key, hash, filename, bytes));
    } finally { lock.releaseLock(); }
  } catch (err) {
    const allowed = ['INVALID_PAYLOAD','CALLBACK_SECRET_NOT_CONFIGURED','HASH_MISMATCH','INVALID_HMAC_SIGNATURE','TIMESTAMP_INVALID',
      'LOCK_UNAVAILABLE','NONCE_REPLAY','LEDGER_MISSING','LEDGER_HEADERS_INVALID','LEDGER_ENTRY_NOT_UNIQUE','LEDGER_IDENTITY_MISMATCH',
      'DOCUMENT_ENTRY_NOT_UNIQUE','DOCUMENT_ENTRY_CONFLICT','DOCUMENT_HASH_CONFLICT','DRIVE_HASH_MISMATCH'];
    return response_({ ok: false, error: allowed.includes(err.message) ? err.message : 'ARCHIVE_FAILED' });
  }
}

function archive_(requestId, item, number, key, hash, filename, bytes) {
  const ss = SpreadsheetApp.openById(NFSE_SHEET_ID_);
  const ledger = ss.getSheetByName('Ledger NFS-e Nacional'), docs = ss.getSheetByName('Documentos NFS-e');
  if (!ledger || !docs) throw new Error('LEDGER_MISSING');
  const data = ledger.getDataRange().getValues(), headers = (data[0] || []).map(h => String(h || '').trim().toLowerCase());
  const cols = ['environment','request_id','item_index','status','nfse_numero','nfse_chave'].map(h => headers.indexOf(h));
  if (cols.some(i => i < 0)) throw new Error('LEDGER_HEADERS_INVALID');
  const matches = data.slice(1).filter(r => String(r[cols[0]] || '').trim().toLowerCase() === 'production' &&
    String(r[cols[1]] || '').trim() === requestId && String(r[cols[2]] || '').trim() === item);
  if (matches.length !== 1) throw new Error('LEDGER_ENTRY_NOT_UNIQUE');
  const row = matches[0];
  if (String(row[cols[3]] || '').trim() !== 'ISSUED' || String(row[cols[4]] || '').trim() !== number ||
      String(row[cols[5]] || '').trim().toUpperCase() !== key) throw new Error('LEDGER_IDENTITY_MISMATCH');
  const existing = docs.getDataRange().getValues(), found = [];
  for (let i = 1; i < existing.length; i++) if (String(existing[i][0] || '').trim() === requestId &&
    String(existing[i][1] || '').trim() === item && String(existing[i][4] || '').trim() === 'NFSE_XML') found.push(i);
  if (found.length > 1) throw new Error('DOCUMENT_ENTRY_NOT_UNIQUE');
  const index = found.length ? found[0] : -1;
  if (index >= 0 && (String(existing[index][5] || '').trim() !== 'SEFIN_NACIONAL' ||
      String(existing[index][3] || '').trim() !== number || String(existing[index][8] || '').trim() === 'READY')) throw new Error('DOCUMENT_ENTRY_CONFLICT');
  if (index >= 0 && String(existing[index][8] || '').trim() === 'ARCHIVED_PENDING_STATUS' && existing[index][6]) {
    const old = DriveApp.getFileById(String(existing[index][6]));
    if (sha_(old.getBlob().getBytes()) !== hash) throw new Error('DOCUMENT_HASH_CONFLICT');
    return { ok: true, status: 'ARCHIVED_PENDING_STATUS', drive_file_id: old.getId(), sha256: hash, idempotent: true };
  }
  const folder = DriveApp.getFolderById(NFSE_FOLDER_ID_), files = folder.getFilesByName(filename);
  let file = null;
  while (files.hasNext()) { const candidate = files.next(); if (sha_(candidate.getBlob().getBytes()) === hash) { file = candidate; break; } }
  if (!file) file = folder.createFile(Utilities.newBlob(bytes, 'application/xml', filename));
  if (sha_(file.getBlob().getBytes()) !== hash) throw new Error('DRIVE_HASH_MISMATCH');
  const record = [requestId, item, '', number, 'NFSE_XML', 'SEFIN_NACIONAL', file.getId(), hash,
    'ARCHIVED_PENDING_STATUS', new Date().toISOString(), 'Aguardando verificação de eventos e sincronização fiscal.'];
  if (index >= 0) docs.getRange(index + 1, 1, 1, 11).setValues([record]); else docs.appendRow(record);
  return { ok: true, status: 'ARCHIVED_PENDING_STATUS', drive_file_id: file.getId(), sha256: hash, idempotent: false };
}
