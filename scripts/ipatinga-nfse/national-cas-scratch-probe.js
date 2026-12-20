'use strict';
const {getSheetsClient,getDriveClient,readSheetValues,batchUpdateSheetValues,updateSheetValues}=require('./google');
const {HEADERS,recoverDispatchFailure,compareAndSetDemandStatus}=require('./national-dispatch-fallback');
(async()=>{
 let id;
 try {
  const sheets=getSheetsClient(), drive=getDriveClient();
  const created=await sheets.spreadsheets.create({requestBody:{properties:{title:'DEXMED isolamento diagnostico temporario'},sheets:[{properties:{title:'Demandas',gridProperties:{rowCount:10,columnCount:16}}}]},fields:'spreadsheetId'});
  id=created.data.spreadsheetId;if(!id)throw Error('SCRATCH_CREATE_FAILED');
  const now=Date.now(), row=Array(16).fill('');row[1]='PSF <saudesemg@gmail.com>';row[2]='1a290aebfdd860d5';row[3]='11/2026';row[4]='CISURG';row[5]='10,00';row[8]='ERRO';row[11]='AUTOCANCEL_TEST_V1';row[12]='DISPATCH_ERROR';row[13]=new Date(now).toISOString();row[14]='GitHub Dispatch HTTP 401: synthetic';row[15]='production';
  await updateSheetValues(id,"'Demandas'!A1:P2",[HEADERS,row],'RAW');
  let calls=0;const deps={spreadsheetId:id,now,guardTestAutoCancelConfiguration:async()=>{},issueNfse:async()=>{calls++;return {status:'ISSUED',provider:'NATIONAL_ISSUER'}},archiveAfterNationalIssue:async()=> 'ARCHIVED_PENDING_STATUS'};
  const first=await recoverDispatchFailure({certData:{}},deps);
  let rows=await readSheetValues(id,"'Demandas'!A1:P2");
  if(first.processed!==1||calls!==1||rows[1][8]!=='DISPATCHED') throw Error('SCRATCH_SUCCESS_PATH_FAILED');
  await updateSheetValues(id,"'Demandas'!A2:P2",[row],'RAW');calls=0;
  const race={...deps,compareAndSetDemandStatus:async(sheet,n,expected,next)=>{await updateSheetValues(id,"'Demandas'!I2",[['REVISAO_MANUAL']],'RAW');return compareAndSetDemandStatus(sheet,n,expected,next)}};
  let failed=false;try{await recoverDispatchFailure({certData:{}},race)}catch(e){failed=e.message==='NATIONAL_DISPATCH_STATUS_CHANGED'}
  rows=await readSheetValues(id,"'Demandas'!A1:P2");
  if(!failed||calls!==0||rows[1][8]!=='REVISAO_MANUAL')throw Error('SCRATCH_RACE_PATH_FAILED');
  console.log('SCRATCH_PROBE_PASS REAL_SHEETS_API=YES FISCAL_WRITES=0');
 } finally {
  if(id){try{await getDriveClient().files.delete({fileId:id});console.log('SCRATCH_CLEANUP=OK')}catch(_){console.error('SCRATCH_CLEANUP_FAILED');process.exitCode=1}}
 }
})().catch(e=>{console.error(/^SCRATCH_[A-Z_]+$/.test(e.message)?e.message:'SCRATCH_API_FAILED', 'HTTP_STATUS='+String(Number(e.response?.status || e.code) || 0), 'REASONS='+JSON.stringify((e.errors||[]).map(x=>String(x.reason||'').replace(/[^a-zA-Z0-9_]/g,'')).slice(0,3)));process.exitCode=1});
