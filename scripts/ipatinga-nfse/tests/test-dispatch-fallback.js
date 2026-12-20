'use strict';
const assert=require('assert');
const {HEADERS,planDispatchFallback,recoverDispatchFailure,compareAndSetDemandStatus}=require('../national-dispatch-fallback');
async function run() {
 const client={spreadsheets:{get:async()=>({data:{sheets:[{properties:{title:'Demandas',sheetId:104}}]}}),batchUpdate:async request=>{const op=request.requestBody.requests[0].findReplace;assert.equal(op.range.sheetId,104);assert.equal(op.range.startRowIndex,1);assert.equal(op.range.startColumnIndex,8);assert.equal(op.matchEntireCell,true);return {data:{replies:[{findReplace:{occurrencesChanged:1}}]}}}}};
 assert.equal(await compareAndSetDemandStatus('unit',2,'ERRO','PARTIAL_DISPATCH',{getSheetsClient:()=>client}),true);
 const now=Date.parse('2026-12-20T12:00:00Z'),id='1a290aebfdd860d5';const initial=Array(16).fill('');
 initial[1]='PSF SEMG <saudesemg@gmail.com>';initial[2]=id;initial[3]='11/2026';initial[4]='CISURG — Plantão médico presencial';initial[5]='10,00';initial[8]='ERRO';initial[11]='AUTOCANCEL_TEST_V1';initial[12]='DISPATCH_ERROR';initial[13]='2026-12-20T11:55:00Z';initial[14]='GitHub Dispatch HTTP 401: Bad credentials';initial[15]='production';
 assert.equal(planDispatchFallback([HEADERS,initial],now).length,1);
 for (const [index,value] of [[14,'GitHub Dispatch HTTP 500: error'],[8,'REVISAO_MANUAL'],[1,'spoof@example.com'],[15,'homologation'],[2,'fixture-homologation']]) {const copy=[...initial];copy[index]=value;assert.equal(planDispatchFallback([HEADERS,copy],now).length,0);}
 assert.throws(()=>planDispatchFallback([HEADERS,initial,[...initial]],now),/IDENTITY_AMBIGUOUS/);
 let row=[...initial],updates=[],issues=0,archives=0,guarded=0;
 const deps={now,spreadsheetId:'unit',readSheetValues:async()=>[HEADERS,[...row]],
   compareAndSetDemandStatus:async(_id,_row,expected,next)=>{if(row[8]!==expected)return false;row[8]=next;return true},
   batchUpdateSheetValues:async(_,ranges,mode)=>{assert.equal(mode,'RAW');assert.equal(ranges.length,1);assert.match(ranges[0].range,/!L2:O2/);updates.push(ranges);ranges[0].values[0].forEach((v,i)=>row[11+i]=v)},
   guardTestAutoCancelConfiguration:async()=>guarded++,issueNfse:async x=>{issues++;assert.equal(x.itemIndex,1);return {status:'ISSUED',provider:'NATIONAL_ISSUER'}},archiveAfterNationalIssue:async()=>{archives++;return 'ARCHIVED_PENDING_STATUS'}};
 const result=await recoverDispatchFailure({certData:{}},deps);assert.deepEqual(result,{selected:1,processed:1});assert.equal(guarded,1);assert.equal(issues,1);assert.equal(archives,1);assert.equal(row[8],'DISPATCHED');assert.equal(row[12],'WAITING_FISCAL');
 row=[...initial];updates=[];issues=0;await assert.rejects(()=>recoverDispatchFailure({certData:{}},{...deps,guardTestAutoCancelConfiguration:async()=>{throw Error('disabled')}}),/disabled/);assert.equal(updates.length,0);assert.equal(issues,0);
 row=[...initial];updates=[];issues=0;let reads=0;
 await assert.rejects(()=>recoverDispatchFailure({certData:{}},{...deps,readSheetValues:async()=>{reads++;if(reads===2)row[8]='REVISAO_MANUAL';return [HEADERS,[...row]]}}),/DEMAND_CHANGED/);assert.equal(updates.length,0);assert.equal(issues,0);assert.equal(row[8],'REVISAO_MANUAL');
 // Simula suspensão exatamente entre a leitura e a transição atômica.
 row=[...initial];updates=[];issues=0;
 await assert.rejects(()=>recoverDispatchFailure({certData:{}},{...deps,compareAndSetDemandStatus:async()=>{row[8]='REVISAO_MANUAL';return false}}),/STATUS_CHANGED/);assert.equal(row[8],'REVISAO_MANUAL');assert.equal(issues,0);assert.equal(updates.length,0);
 // Revisão depois da emissão não pode ser sobrescrita ao registrar progresso.
 row=[...initial];updates=[];issues=0;
 await assert.rejects(()=>recoverDispatchFailure({certData:{}},{...deps,issueNfse:async()=>{row[8]='REVISAO_MANUAL';return {status:'ISSUED',provider:'NATIONAL_ISSUER'}}}),/DEMAND_CHANGED/);assert.equal(row[8],'REVISAO_MANUAL');
 row=[...initial];updates=[];const reviewed=await recoverDispatchFailure({certData:{}},{...deps,issueNfse:async()=>({status:'REJECTED_CORRECTABLE',errorCodes:'E9999'})});assert.equal(reviewed.review,true);assert.equal(row[8],'REVISAO_MANUAL');
 const partial=[...initial];partial[4]='HIC — Plantões; HIC — Produção';partial[5]='100,00; 50,00';partial[8]='PARTIAL_DISPATCH';partial[12]='PARTIAL_DISPATCH';partial[11]='DISPATCHED_ITEMS:[1]';const pp=planDispatchFallback([HEADERS,partial],now);assert.deepEqual(pp[0].done,['1']);assert.equal(pp[0].total,2);
 console.log('✓ fallback uses atomic status transitions and never overwrites concurrent review');
}
module.exports={run};if(require.main===module)run().catch(e=>{console.error(e);process.exitCode=1});
