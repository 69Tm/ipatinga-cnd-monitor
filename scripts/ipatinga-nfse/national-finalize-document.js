'use strict';

const crypto = require('crypto');
const { CONFIG } = require('./config');
const { readSheetValues, updateSheetValues, downloadDriveFile } = require('./google');
const { readNationalOfficialNfse } = require('./national-document');
const { inspectNationalStatus } = require('./national-status-readonly');
const { DOC_HEADERS } = require('./national-work-plan');

function findDocument(rows, entry) {
  if (!Array.isArray(rows) || !Array.isArray(rows[0]) || DOC_HEADERS.some((h, i) => rows[0][i] !== h)) throw Error('NATIONAL_DOCUMENT_SCHEMA_INVALID');
  const matches = rows.map((row, index) => ({ row, index })).slice(1).filter(({ row }) =>
    String(row[0] || '') === entry.request_id && String(row[1] || '') === String(entry.item_index) && row[4] === 'NFSE_XML');
  if (matches.length !== 1) throw Error('NATIONAL_DOCUMENT_AMBIGUOUS');
  const match = matches[0], r = match.row;
  if (r[2] || String(r[3] || '') !== String(entry.nfse_numero) || r[5] !== 'SEFIN_NACIONAL' || !r[6] ||
      !/^[a-f0-9]{64}$/i.test(String(r[7] || '')) || r[8] !== 'ARCHIVED_PENDING_STATUS') throw Error('NATIONAL_DOCUMENT_IDENTITY_MISMATCH');
  return match;
}

async function finalizeNationalDocument({ entry, certData }, dependencies = {}) {
  const sheetId = dependencies.spreadsheetId || CONFIG.SHEETS.SPREADSHEET_ID;
  const read = dependencies.readSheetValues || readSheetValues;
  const update = dependencies.updateSheetValues || updateSheetValues;
  const download = dependencies.downloadDriveFile || downloadDriveFile;
  const officialRead = dependencies.readNationalOfficialNfse || readNationalOfficialNfse;
  const inspect = dependencies.inspectNationalStatus || inspectNationalStatus;
  const range = "'Documentos NFS-e'!A:K";
  const current = findDocument(await read(sheetId, range), entry);
  const official = await officialRead({ entry, environment: 'production', certData });
  const bytes = await download(String(current.row[6]));
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (hash !== String(current.row[7]).toLowerCase() || hash !== official.sha256) throw Error('NATIONAL_DOCUMENT_HASH_MISMATCH');
  const checked = await inspect({ entry, environment: 'production', certData }, { readDocument: async () => official });
  if (!['CANCELLED', 'NO_CANCELLATION_EVENT_FOUND'].includes(checked.status)) return { status: 'STATUS_PENDING' };
  // Confere novamente a linha antes da escrita; qualquer alteração concorrente
  // suspende a transição e será retomada no próximo ciclo.
  const latest = findDocument(await read(sheetId, range), entry);
  if (latest.index !== current.index || JSON.stringify(latest.row.slice(0, 9)) !== JSON.stringify(current.row.slice(0, 9))) throw Error('NATIONAL_DOCUMENT_CHANGED');
  const status = checked.status === 'CANCELLED' ? 'CANCELLED' : 'READY';
  const now = dependencies.now ? dependencies.now() : new Date();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw Error('NATIONAL_STATUS_TIME_INVALID');
  const marker = status === 'READY' ? 'SEFIN_EVENT_CHECK_V1:' + now.toISOString() : 'SEFIN_CANCELLED_CONFIRMED';
  await update(sheetId, `'Documentos NFS-e'!I${latest.index + 1}:K${latest.index + 1}`, [[status, latest.row[9] || '', marker]], 'RAW');
  return { status };
}

module.exports = { findDocument, finalizeNationalDocument };
