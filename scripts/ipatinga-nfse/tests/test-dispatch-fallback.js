'use strict';
const assert=require('assert');
const {HEADERS,planDispatchFallback,recoverDispatchFailure}=require('../national-dispatch-fallback');
async function run() {
 const now=Date.parse('2026-12-20T12:00:00Z'),id='1a290aebfdd860d5';const row=Array(16).fill('');
 row[1]='PSF SEMG <saudesemg@gmail.com>';row[2]=id;row[3]='11/2026';row[4]='CISURG — Plantão médico presencial';row[5]='10,00';row[8]='ERRO';row[11]='AUTOCANCEL_TEST_V1';row[12]='DISPATCH_ERROR';row[13]='2026-12-20T11:55:00Z';row[14]='GitHub Dispatch HTTP 401: Bad credentials';row[15]='production';
 assert.equal(planDispatchFallback([HEADERS,row],now).length,1);
 for (const [index,value] of [[14,'GitHub Dispatch HTTP 500: error'],[8,'REVISAO_MANUAL'],[1,'spoof@example.com'],[15,'homologation'],[2,'fixture-homologation']]) {const copy=[...row];copy[index]=value;assert.equal(planDispatchFallback([HEADERS,copy],now).length,0);}
 assert.throws(()=>planDispatchFallback([HEADERS,row,[...row]],now),/IDENTITY_AMBIGUOUS/);
 let updates=[],issues=0,archives=0,guarded=0;const deps={now,spreadsheetId:'unit',readSheetValues:async()=>[HEADERS,row],batchUpdateSheetValues:async(_,ranges,mode)=>{assert.equal(mode,'RAW');updates.push(ranges)},guardTestAutoCancelConfiguration:async()=>guarded++,issueNfse:async x=>{issues++;assert.equal(x.itemIndex,1);return {status:'ISSUED',provider:'NATIONAL_ISSUER'}},archiveAfterNationalIssue:async()=>{archives++;return 'ARCHIVED_PENDING_STATUS'}};
 const result=await recoverDispatchFailure({certData:{}},deps);assert.deepEqual(result,{selected:1,processed:1});assert.equal(guarded,1);assert.equal(issues,1);assert.equal(archives,1);assert.equal(updates[0][0].values[0][0],'PARTIAL_DISPATCH');assert.equal(updates.at(-1)[0].values[0][0],'DISPATCHED');
 updates=[];issues=0;await assert.rejects(()=>recoverDispatchFailure({certData:{}},{...deps,guardTestAutoCancelConfiguration:async()=>{throw Error('disabled')}}),/disabled/);assert.equal(updates.length,0);assert.equal(issues,0);
 updates=[];issues=0;let reads=0;
 const changed=[...row];changed[8]='REVISAO_MANUAL';
 await assert.rejects(()=>recoverDispatchFailure({certData:{}},{...deps,readSheetValues:async()=>[HEADERS,++reads===1?row:changed]}),/DEMAND_CHANGED/);assert.equal(updates.length,0);assert.equal(issues,0);
 updates=[];const reviewed=await recoverDispatchFailure({certData:{}},{...deps,issueNfse:async()=>({status:'REJECTED_CORRECTABLE',errorCodes:'E9999'})});
 assert.equal(reviewed.review,true);assert.equal(updates.at(-1)[0].values[0][0],'REVISAO_MANUAL');
 const partial=[...row];partial[4]='HIC — Plantões; HIC — Produção';partial[5]='100,00; 50,00';partial[8]='PARTIAL_DISPATCH';partial[12]='PARTIAL_DISPATCH';partial[11]='DISPATCHED_ITEMS:[1]';const pp=planDispatchFallback([HEADERS,partial],now);assert.deepEqual(pp[0].done,['1']);assert.equal(pp[0].total,2);
 console.log('✓ fallback recovers only authenticated-dispatch 401 with bounded idempotent item state');
}
module.exports={run};if(require.main===module)run().catch(e=>{console.error(e);process.exitCode=1});
