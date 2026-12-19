'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const source = fs.readFileSync(path.join(__dirname, '../../../apps-script/Codigo_v3.4.3_patched.gs'), 'utf8');
const context = vm.createContext({ console });
vm.runInContext(source, context);

const headers = ['environment','request_id','item_index','dps_id','dps_numero','dps_serie','status','allocated_at','submitted_at','nfse_numero','nfse_chave','protocolo','attempt_count','last_attempt_at','provider_error_codes','provider_message','error','document_model','provider'];
const eventHeaders = ['environment','access_key','request_id','item_index','event_type','status','updated_at','event_id'];
const key1 = '1'.repeat(50), key2 = '2'.repeat(50);
const row = (index, status, number, key, provider = 'NATIONAL_ISSUER') => ['production','req',String(index),'dps','1','1',status,'','',number,key,'','','','','','','',provider];
const first = row(1,'ISSUED','101',key1), second = row(2,'ISSUED','102',key2);
const resolve = (data, events = [eventHeaders], total = 2) => context.resolverItensNacionais_(data, events, 'req', total);
assert.strictEqual(resolve([headers, first]).status, 'PENDING');
assert.strictEqual(resolve([headers, first, second]).status, 'ISSUED');
assert.strictEqual(Array.from(resolve([headers, first, second]).numbers).join(','), '101,102');
assert.strictEqual(resolve([headers, first, first]).status, 'CONFLICT');
assert.strictEqual(resolve([headers, first, row(2,'ISSUED','101',key2)]).status, 'CONFLICT');
assert.strictEqual(resolve([headers, first, second], [eventHeaders, ['production',key1,'req','1','101101','CANCELLED']]).status, 'CANCELLED');
assert.strictEqual(resolve([headers, row(1,'ISSUED','101',key1,'Ipatinga Sigcorp')]).status, 'NONE');
assert.strictEqual(resolve([['wrong'], first]).status, 'INVALID_SCHEMA');

function sheet(rows) {
  return { rows, getDataRange: () => ({ getValues: () => rows }), getRange: (r,c) => ({ setValue: v => { rows[r-1][c-1] = v; } }) };
}
const demanda = ['data','origem','req','11/2026','A; B','1; 2','','','DISPATCHED','','','','WAITING_FISCAL','','','production'];
const demandSheet = sheet([['Data demanda','Origem','Message ID','Período','Notas solicitadas','Valores','CNDs / anexos exigidos','Descrição obrigatória','Status','NFS-e resultantes','Link Gmail','Observações','Estado pipeline','Última atualização','Erro / pendência','Ambiente'], demanda]);
const sheets = { 'Demandas': demandSheet, 'RPS': sheet([[]]), 'Notas': sheet([['Número','Status']]), 'Documentos NFS-e': sheet([['request_id','item_index','rps_numero','nfse_numero','tipo','source','drive_file_id','sha256','status']]), 'Ledger NFS-e Nacional': sheet([headers, first, second]), 'Eventos NFS-e Nacional': sheet([eventHeaders]) };
const ss = { getSheetByName: name => sheets[name] || null };
context.garantirSchemaDemandas_ = () => demandSheet;
context.abrirPlanilhaNfse_ = () => ss;
context.obterAbaDocumentos_ = () => sheets['Documentos NFS-e'];
let dispatched = 0;
context.dispararWorkflowGitHubNfse_ = () => { dispatched++; };
assert.strictEqual(context.continuarDemandasNfPendentes_().processed, 1);
assert.strictEqual(demanda[8], 'ISSUED');
assert.strictEqual(demanda[9], '101; 102');
assert.strictEqual(demanda[12], 'DOCUMENT_PENDING');
context.processarDocumentosERascunhos_();
assert.strictEqual(dispatched, 0, 'national records must not dispatch legacy fetch_document');
assert.strictEqual(demanda[14], 'NATIONAL_DOCUMENT_STATUS_PENDING');
sheets['Documentos NFS-e'].rows.push(['req','1','','101','NFSE_XML','SEFIN_NACIONAL','file','abc','READY']);
sheets['Eventos NFS-e Nacional'].rows.push(['production',key1,'req','1','101101','CANCELLED']);
context.processarDocumentosERascunhos_();
assert.strictEqual(demanda[12], 'BLOCKED_CANCELLED_NFSE', 'cancelled item must block the entire demand even with a ready document');
assert.strictEqual(dispatched, 0);
console.log('✓ national demands resume without legacy document dispatch');
