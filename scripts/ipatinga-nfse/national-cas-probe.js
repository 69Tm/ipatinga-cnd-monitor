'use strict';
// Usa valor aleatório ausente na célula de cabeçalho: valida a permissão e a
// forma do compare-and-set sem modificar planilha ou executar operação fiscal.
const { randomUUID }=require('crypto');
const { CONFIG }=require('./config');
const { readSheetValues }=require('./google');
const { compareAndSetDemandStatus }=require('./national-dispatch-fallback');
(async()=>{
 const sheet=CONFIG.SHEETS.SPREADSHEET_ID;
 const rows=await readSheetValues(sheet,"'Demandas'!I1");
 if (rows?.[0]?.[0]!=='Status') throw Error('CAS_PROBE_HEADER_INVALID');
 const absent='__CAS_PROBE_'+randomUUID()+'__';
 const changed=await compareAndSetDemandStatus(sheet,1,absent,'__CAS_PROBE_UNEXPECTED__');
 if(changed) throw Error('CAS_PROBE_UNEXPECTED_CHANGE');
 console.log('CAS_PROBE_PASS SHEET_CHANGES=0 FISCAL_WRITES=0');
})().catch(e=>{console.error(/^CAS_PROBE_[A-Z_]+$/.test(e.message)?e.message:'CAS_PROBE_API_FAILED');process.exitCode=1});
