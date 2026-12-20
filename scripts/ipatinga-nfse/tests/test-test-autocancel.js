'use strict';
const assert=require('assert');
const {cancelTestInvoiceIfRequired,guardTestAutoCancelConfiguration}=require('../national-test-autocancel');
const {archiveAfterNationalIssue}=require('../national-postissue');
async function run(){
 const h=['Data demanda','Origem','Message ID','Período','Notas solicitadas','Valores','CNDs / anexos exigidos','Descrição obrigatória','Status','NFS-e resultantes','Link Gmail','Observações','Estado pipeline','Última atualização','Erro / pendência','Ambiente'];
 const id='1234567890abcdef', key='1'.repeat(50), d=Array(16).fill('');d[1]='PSF <saudesemg@gmail.com>';d[2]=id;d[15]='production';
 const registry=[['message_id','sender','created_at','policy'],[id,'saudesemg@gmail.com','2026-12-20','AUTO_CANCEL_AFTER_ISSUE_V1']];let events=[['environment','access_key','request_id','item_index','event_type','status','updated_at','event_id']],writes=0;
 const deps={enabled:true,spreadsheetId:'test',readSheetValues:async (_,range)=>range.includes('Demandas')?[h,d]:range.includes('Testes NFS-e')?registry:events,loadNationalLedger:async()=>[{environment:'production',request_id:id,item_index:'1',status:'ISSUED',nfse_chave:key}],findNationalLedgerEntry:()=>({status:'ISSUED',nfse_chave:key}),cancelNationalInvoice:async a=>{assert.strictEqual(a.expectedKey,key);writes++;return {status:'CANCELLED'}}};
 const input={environment:'production',requestId:id,itemIndex:1,certData:{}};
 await assert.rejects(()=>guardTestAutoCancelConfiguration(input,{...deps,enabled:false}),/AUTOCANCEL_REQUIRED_BUT_DISABLED/);
 await guardTestAutoCancelConfiguration(input,deps);
 assert.strictEqual(await cancelTestInvoiceIfRequired(input,deps),'CANCELLED');assert.strictEqual(writes,1);
 events.push(['production',key,id,'1','101101','CANCELLED','','event']);assert.strictEqual(await cancelTestInvoiceIfRequired(input,deps),'CANCELLED');assert.strictEqual(writes,1);
 registry[1][1]='attacker@example.com';await assert.rejects(()=>cancelTestInvoiceIfRequired(input,deps),/AUTOCANCEL_TEST_IDENTITY_INVALID/);registry[1][1]='saudesemg@gmail.com';
 events[1][2]='other';await assert.rejects(()=>cancelTestInvoiceIfRequired(input,deps),/AUTOCANCEL_EVENT_IDENTITY_INVALID/);
 let archived=false;const result=await archiveAfterNationalIssue({summary:{status:'ISSUED',provider:'NATIONAL_ISSUER'},operation:'issue',environment:'production',requestId:id,itemIndex:1,certData:{},dryRun:false},{testAutocancelEnabled:true,cancelTestInvoiceIfRequired:async()=>{throw Error('pending')},fetchNationalOfficialDocument:async()=>{archived=true}});
 assert.strictEqual(result,'DOCUMENT_PENDING');assert.strictEqual(archived,true);
 console.log('✓ test cancellation is scoped, reconciled and keeps archiving independent from cancellation');
}
module.exports={run};
if (require.main === module) run().catch(e => { console.error(e); process.exitCode=1; });
