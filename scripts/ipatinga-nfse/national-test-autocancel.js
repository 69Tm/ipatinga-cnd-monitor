'use strict';
const { CONFIG } = require('./config');
const { readSheetValues } = require('./google');
const { loadNationalLedger, findNationalLedgerEntry } = require('./national-ledger');
const { cancelNationalInvoice } = require('./national-cancellation-live');

async function guardTestAutoCancelConfiguration({requestId,environment,dryRun}, dependencies = {}) {
  if (environment !== 'production' || dryRun) return;
  const read = dependencies.readSheetValues || readSheetValues;
  const rows = await read(dependencies.spreadsheetId || CONFIG.SHEETS.SPREADSHEET_ID, "'Testes NFS-e'!A:D");
  const headers = ['message_id','sender','created_at','policy'];
  if (!Array.isArray(rows[0]) || headers.some((h,i)=>rows[0][i]!==h)) throw Error('AUTOCANCEL_TEST_SCHEMA_INVALID');
  const matches = rows.slice(1).filter(r => String(r[0] || '') === requestId);
  if (matches.length > 1 || (matches.length === 1 && (matches[0][1] !== 'saudesemg@gmail.com' || matches[0][3] !== 'AUTO_CANCEL_AFTER_ISSUE_V1'))) throw Error('AUTOCANCEL_TEST_IDENTITY_INVALID');
  const enabled = dependencies.enabled ?? (process.env.NATIONAL_TEST_AUTOCANCEL_ENABLED === 'true');
  if (matches.length && !enabled) throw Error('AUTOCANCEL_REQUIRED_BUT_DISABLED');
}

// Somente demandas marcadas pelo scanner após autenticação alinhada do Gmail.
// O ledger fiscal e o livro de eventos são a autoridade para identidade e replay.
async function cancelTestInvoiceIfRequired({requestId,itemIndex,environment,certData}, dependencies = {}) {
  const enabled = dependencies.enabled ?? (process.env.NATIONAL_TEST_AUTOCANCEL_ENABLED === 'true');
  if (environment !== 'production' || !enabled) return 'NOT_ENABLED';
  const read = dependencies.readSheetValues || readSheetValues;
  const sheetId = dependencies.spreadsheetId || CONFIG.SHEETS.SPREADSHEET_ID;
  const rows = await read(sheetId,"'Demandas'!A:P");
  const h=['Data demanda','Origem','Message ID','Período','Notas solicitadas','Valores','CNDs / anexos exigidos','Descrição obrigatória','Status','NFS-e resultantes','Link Gmail','Observações','Estado pipeline','Última atualização','Erro / pendência','Ambiente'];
  if (!Array.isArray(rows[0]) || h.some((x,i)=>String(rows[0][i]||'')!==x)) throw Error('AUTOCANCEL_DEMAND_SCHEMA_INVALID');
  const matches=rows.slice(1).filter(r=>String(r[2]||'')===requestId);
  if (matches.length!==1) throw Error('AUTOCANCEL_DEMAND_IDENTITY_INVALID');
  const row=matches[0];
  const tests=await read(sheetId,"'Testes NFS-e'!A:D");
  const testHeaders=['message_id','sender','created_at','policy'];
  if (!Array.isArray(tests[0]) || testHeaders.some((x,i)=>tests[0][i]!==x)) throw Error('AUTOCANCEL_TEST_SCHEMA_INVALID');
  const registrations=tests.slice(1).filter(r=>String(r[0]||'')===requestId);
  if (!registrations.length) return 'NOT_TEST';
  if (registrations.length!==1 || registrations[0][1]!=='saudesemg@gmail.com' || registrations[0][3]!=='AUTO_CANCEL_AFTER_ISSUE_V1') throw Error('AUTOCANCEL_TEST_IDENTITY_INVALID');
  const from=String(row[1]||'').trim().toLowerCase();
  if (!/(?:^|[<\s])saudesemg@gmail\.com>?$/.test(from) || String(row[15]||'').toLowerCase()!=='production') throw Error('AUTOCANCEL_SOURCE_INVALID');
  const entries=await (dependencies.loadNationalLedger || loadNationalLedger)();
  const ledgerMatches = entries.filter(e => String(e.environment || '').toLowerCase() === environment && e.request_id === requestId && String(e.item_index) === String(itemIndex));
  if (ledgerMatches.length !== 1) throw Error('AUTOCANCEL_LEDGER_AMBIGUOUS');
  const entry=(dependencies.findNationalLedgerEntry || findNationalLedgerEntry)(entries,{environment,requestId,itemIndex});
  if (!entry || entry.status!=='ISSUED' || !/^\d{50}$/.test(String(entry.nfse_chave||''))) throw Error('AUTOCANCEL_LEDGER_IDENTITY_INVALID');
  const events=await read(sheetId,"'Eventos NFS-e Nacional'!A:H");
  const expected=['environment','access_key','request_id','item_index','event_type','status','updated_at','event_id'];
  if (events.length && (!Array.isArray(events[0]) || expected.some((x,i)=>events[0][i]!==x))) throw Error('AUTOCANCEL_EVENT_SCHEMA_INVALID');
  const previous=events.slice(1).filter(r=>r[0]===environment && r[1]===entry.nfse_chave && r[4]==='101101');
  if (previous.length>1 || (previous.length===1 && (previous[0][2]!==requestId || String(previous[0][3])!==String(itemIndex)))) throw Error('AUTOCANCEL_EVENT_IDENTITY_INVALID');
  if (previous.length===1 && previous[0][5]==='CANCELLED') return 'CANCELLED';
  const result=await (dependencies.cancelNationalInvoice || cancelNationalInvoice)({environment,requestId,itemIndex,expectedKey:entry.nfse_chave,reason:'Nota emitida exclusivamente para teste da automação, cancelamento solicitado pelo emitente.',certData});
  if (result.status!=='CANCELLED') throw Error('AUTOCANCEL_NOT_CONFIRMED');
  return 'CANCELLED';
}
module.exports={cancelTestInvoiceIfRequired,guardTestAutoCancelConfiguration};
