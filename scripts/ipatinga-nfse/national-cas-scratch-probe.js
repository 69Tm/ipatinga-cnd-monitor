'use strict';
const {randomUUID}=require('crypto');
const {CONFIG}=require('./config');
const {getSheetsClient,readSheetValues,batchUpdateSheetValues,updateSheetValues}=require('./google');
const {HEADERS,recoverDispatchFailure,compareAndSetDemandStatus}=require('./national-dispatch-fallback');
(async()=>{
 const id=CONFIG.SHEETS.SPREADSHEET_ID, sheets=getSheetsClient(), title='__DEXMED_CAS_'+randomUUID().replace(/-/g,'');let scratchId;
 try {
  const created=await sheets.spreadsheets.batchUpdate({spreadsheetId:id,requestBody:{requests:[{addSheet:{properties:{title,gridProperties:{rowCount:10,columnCount:16}}}}]}});
  scratchId=created.data.replies?.[0]?.addSheet?.properties?.sheetId;if(!Number.isInteger(scratchId))throw Error('SCRATCH_CREATE_FAILED');
  const scratch="'"+title+"'!", map=x=>x.replace("'Demandas'!",scratch);
  const read=(sid,range)=>readSheetValues(sid,map(range));
  const update=(sid,data,mode)=>batchUpdateSheetValues(sid,data.map(x=>({...x,range:map(x.range)})),mode);
  const wrapper={spreadsheets:{get:async args=>{const m=await sheets.spreadsheets.get(args);const found=(m.data.sheets||[]).filter(s=>s.properties?.title===title&&s.properties?.sheetId===scratchId);if(found.length!==1)throw Error('SCRATCH_IDENTITY_INVALID');return {data:{sheets:[{properties:{title:'Demandas',sheetId:scratchId}}]}}},batchUpdate:args=>sheets.spreadsheets.batchUpdate(args)}};
  const cas=(sid,n,expected,next)=>compareAndSetDemandStatus(sid,n,expected,next,{getSheetsClient:()=>wrapper});
  const now=Date.now(), row=Array(16).fill('');row[1]='PSF <saudesemg@gmail.com>';row[2]='1a290aebfdd860d5';row[3]='11/2026';row[4]='CISURG';row[5]='10,00';row[8]='ERRO';row[11]='AUTOCANCEL_TEST_V1';row[12]='DISPATCH_ERROR';row[13]=new Date(now).toISOString();row[14]='GitHub Dispatch HTTP 401: synthetic';row[15]='production';
  await updateSheetValues(id,scratch+'A1:P2',[HEADERS,row],'RAW');
  let calls=0;const deps={spreadsheetId:id,now,readSheetValues:read,batchUpdateSheetValues:update,compareAndSetDemandStatus:cas,guardTestAutoCancelConfiguration:async()=>{},issueNfse:async()=>{calls++;return {status:'ISSUED',provider:'NATIONAL_ISSUER'}},archiveAfterNationalIssue:async()=> 'ARCHIVED_PENDING_STATUS'};
  const first=await recoverDispatchFailure({certData:{}},deps);let rows=await readSheetValues(id,scratch+'A1:P2');
  if(first.processed!==1||calls!==1||rows[1][8]!=='DISPATCHED')throw Error('SCRATCH_SUCCESS_PATH_FAILED');
  await updateSheetValues(id,scratch+'A2:P2',[row],'RAW');calls=0;
  const race={...deps,compareAndSetDemandStatus:async(sid,n,expected,next)=>{await updateSheetValues(id,scratch+'I2',[['REVISAO_MANUAL']],'RAW');return cas(sid,n,expected,next)}};
  let failed=false;try{await recoverDispatchFailure({certData:{}},race)}catch(e){failed=e.message==='NATIONAL_DISPATCH_STATUS_CHANGED'}
  rows=await readSheetValues(id,scratch+'A1:P2');
  if(!failed||calls!==0||rows[1][8]!=='REVISAO_MANUAL')throw Error('SCRATCH_RACE_PATH_FAILED');
  console.log('SCRATCH_PROBE_PASS REAL_SHEETS_API=YES FISCAL_WRITES=0');
 } finally {
  if(Number.isInteger(scratchId)) {
   try {
    const m=await sheets.spreadsheets.get({spreadsheetId:id,fields:'sheets(properties(sheetId,title))'});
    if(!(m.data.sheets||[]).some(s=>s.properties?.sheetId===scratchId&&s.properties?.title===title))throw Error('SCRATCH_IDENTITY_INVALID');
    await sheets.spreadsheets.batchUpdate({spreadsheetId:id,requestBody:{requests:[{deleteSheet:{sheetId:scratchId}}]}});
    console.log('SCRATCH_CLEANUP=OK');
   }catch(_){console.error('SCRATCH_CLEANUP_FAILED');process.exitCode=1}
  }
 }
})().catch(e=>{console.error(/^SCRATCH_[A-Z_]+$/.test(e.message)?e.message:'SCRATCH_API_FAILED','HTTP_STATUS='+String(Number(e.response?.status||e.code)||0),'REASONS='+JSON.stringify((e.errors||[]).map(x=>String(x.reason||'').replace(/[^a-zA-Z0-9_]/g,'')).slice(0,3)));process.exitCode=1});
