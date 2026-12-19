'use strict';
const crypto = require('crypto');
const { CONFIG } = require('./config');
const { readSheetValues, createSheetIfNotExists, appendSheetValues, downloadDriveFile } = require('./google');
const { extractCisurgPdfText, parseCisurgMirrorText } = require('./cisurg-mirror-parser');

const TAB = 'Espelhos CISURG';
const HEADERS = ['request_id','source_file_id','sha256','status','competencia','valor_centavos','descricao','parsed_at'];

async function stageCisurgMirror({ requestId, environment, dryRun }, dependencies = {}) {
  if (environment !== 'production' || !/^[a-f0-9]{12,32}$/i.test(String(requestId || ''))) throw Error('CISURG_STAGE_IDENTITY_INVALID');
  const sheetId = dependencies.spreadsheetId || CONFIG.SHEETS.SPREADSHEET_ID;
  const read = dependencies.readSheetValues || readSheetValues;
  const rows = await read(sheetId, "'Demandas'!A:P");
  const expected = ['Data demanda','Origem','Message ID','Período','Notas solicitadas','Valores','CNDs / anexos exigidos','Descrição obrigatória','Status','NFS-e resultantes','Link Gmail','Observações','Estado pipeline','Última atualização','Erro / pendência','Ambiente'];
  if (!Array.isArray(rows?.[0]) || expected.some((h,i) => String(rows[0][i] || '').trim() !== h)) throw Error('CISURG_DEMAND_SCHEMA_INVALID');
  const found = rows.slice(1).filter(r => String(r[2] || '').trim() === requestId);
  if (found.length !== 1) throw Error('CISURG_DEMAND_AMBIGUOUS');
  const demand = found[0];
  if (String(demand[8] || '').trim() !== 'CISURG_PARSE_PENDING' || String(demand[15] || '').trim().toLowerCase() !== 'production') throw Error('CISURG_DEMAND_NOT_PENDING');
  const marker = /^CISURG_PDF_V1:([A-Za-z0-9_-]{10,200}):([a-f0-9]{64}):([1-5])$/.exec(String(demand[11] || '').trim());
  if (!marker) throw Error('CISURG_SOURCE_MARKER_INVALID');
  const bytes = await (dependencies.downloadDriveFile || downloadDriveFile)(marker[1]);
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== marker[2]) throw Error('CISURG_SOURCE_HASH_MISMATCH');
  const text = (dependencies.extractPdf || extractCisurgPdfText)(bytes);
  const parsed = parseCisurgMirrorText(text);
  if (dryRun) return { status:'DRY_RUN_SUCCESS', fiscalWrites:0, sheetWrites:0 };
  await (dependencies.createSheetIfNotExists || createSheetIfNotExists)(sheetId, TAB);
  let staged = await read(sheetId, `'${TAB}'!A:H`);
  if (!staged.length) {
    await (dependencies.appendSheetValues || appendSheetValues)(sheetId, `'${TAB}'!A:H`, [HEADERS], 'RAW');
    staged = [HEADERS];
  }
  if (!Array.isArray(staged[0]) || HEADERS.some((h,i) => staged[0][i] !== h)) throw Error('CISURG_STAGE_SCHEMA_INVALID');
  const matches = staged.slice(1).filter(r => String(r[0] || '') === requestId);
  if (matches.length > 1) throw Error('CISURG_STAGE_AMBIGUOUS');
  if (matches.length === 1) {
    if (matches[0][1] !== marker[1] || matches[0][2] !== marker[2] || matches[0][3] !== 'PARSED') throw Error('CISURG_STAGE_CONFLICT');
    return { status:'ALREADY_PARSED', fiscalWrites:0, sheetWrites:0 };
  }
  const latest = await read(sheetId, "'Demandas'!A:P");
  const current = latest.slice(1).filter(r => String(r[2] || '').trim() === requestId);
  if (current.length !== 1 || String(current[0][8] || '') !== 'CISURG_PARSE_PENDING' || String(current[0][11] || '') !== String(demand[11] || '')) throw Error('CISURG_DEMAND_CHANGED');
  await (dependencies.appendSheetValues || appendSheetValues)(sheetId, `'${TAB}'!A:H`, [[requestId,marker[1],marker[2],'PARSED',parsed.competencia,String(parsed.valorCentavos),parsed.descricao,new Date().toISOString()]], 'RAW');
  return { status:'PARSED', fiscalWrites:0, sheetWrites:1 };
}
module.exports = { stageCisurgMirror, HEADERS, TAB };
