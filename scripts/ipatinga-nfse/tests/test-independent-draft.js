'use strict';
const fs=require('fs'),path=require('path'),vm=require('vm'),assert=require('assert');
const ctx=vm.createContext({console});vm.runInContext(fs.readFileSync(path.join(__dirname,'../../../apps-script/Codigo_v3.4.3_patched.gs'),'utf8'),ctx);
const id='1a290aebfdd860d5',key='1'.repeat(50),hash='a'.repeat(64);
function sheet(rows){return {rows,getDataRange:()=>({getValues:()=>rows}),getRange:(r,c)=>({setValue:v=>{rows[r-1][c-1]=v}})}}
const demandHeaders=['Data demanda','Origem','Message ID','Período','Notas solicitadas','Valores','CNDs / anexos exigidos','Descrição obrigatória','Status','NFS-e resultantes','Link Gmail','Observações','Estado pipeline','Última atualização','Erro / pendência','Ambiente'];
const demand=['20/12/2026','PSF <saudesemg@gmail.com>',id,'11/2026','CISURG','10,00','','','ISSUED','3','','','DOCUMENT_PENDING','','','production'];
const ledgerH=['environment','request_id','item_index','dps_id','dps_numero','dps_serie','status','allocated_at','submitted_at','nfse_numero','nfse_chave','protocolo','attempt_count','last_attempt_at','provider_error_codes','provider_message','error','document_model','provider'];
const ledger=['production',id,'1','dps','1','1','ISSUED','','','3',key,'','','','','','','','NATIONAL_ISSUER'];
const eventH=['environment','access_key','request_id','item_index','event_type','status','updated_at','event_id'];
const docH=['request_id','item_index','rps_numero','nfse_numero','tipo','source','drive_file_id','sha256','status','created_at','error'];
const doc=[id,'1','','3','NFSE_XML','SEFIN_NACIONAL','file',hash,'CANCELLED','','SEFIN_CANCELLED_CONFIRMED'];
const sheets={'Demandas':sheet([demandHeaders,demand]),'Notas':sheet([['Número','Status','Competência','Valor','Código de verificação'],['3','NORMAL','03/2026',17030,'OUTRA-NOTA']]),'Documentos NFS-e':sheet([docH,doc]),'Ledger NFS-e Nacional':sheet([ledgerH,ledger]),'Eventos NFS-e Nacional':sheet([eventH,['production',key,id,'1','101101','CANCELLED','','event']]),'Testes NFS-e':sheet([['message_id','sender','created_at','policy'],[id,'saudesemg@gmail.com','','AUTO_CANCEL_AFTER_ISSUE_V1']])};
ctx.abrirPlanilhaNfse_=()=>({getSheetByName:n=>sheets[n]||null});ctx.obterAbaDocumentos_=()=>sheets['Documentos NFS-e'];ctx.documentosDaDemandaCompletos_=()=>true;ctx.calcularSha256Blob_=()=>hash;
ctx.DriveApp={getFileById:()=>({getName:()=> 'nota.xml',getBlob:()=>({setName(){return this},getDataAsString:()=>'<xml><nNFSe>3</nNFSe><dCompet>2026-11-01</dCompet><vServ>10.00</vServ></xml>'})})};
ctx.extrairDadosOficiaisXmlNfse_=()=>({codigoVerificacao:'abc',competencia:'11/2026',valorServicos:10,chaveAcesso:key});
ctx.verificarPacoteCompletoCndsParaRascunho_=()=>({todasValidas:false,cndsParaAnexo:[{tipo:'CRF FGTS',status:'ULTIMA_DISPONIVEL_NAO_VIGENTE'}],pendencias:[{tipo:'CRF FGTS'}]});ctx.anexarPacoteCompletoCnds_=()=>{};ctx.adicionarHistorico_=()=>{};
let body='';const draft={getId:()=> 'draft'};const thread={getId:()=> 'thread',getDrafts:()=>[],createDraftReply:b=>{body=b;return draft}};
ctx.GmailApp={getMessageById:()=>({getThread:()=>thread,getSubject:()=> 'Teste',getFrom:()=> 'saudesemg@gmail.com'}),getDrafts:()=>[]};
let result=ctx.processarDocumentosERascunhos_();assert.equal(result.draftsCreated,1,JSON.stringify(result.logs));assert.match(body,/NFS-e CANCELADA/);assert.match(body,/NFS-e nº 3 — CANCELADA — Competência 11\/2026 \(R\$ 10,00\)/);assert.doesNotMatch(body,/OUTRA-NOTA|17.030/);assert.match(body,/CRF FGTS — última disponível, sem validade atual confirmada/);assert.match(body,/certidões pendentes: CRF FGTS \(última disponível anexada\)/);assert.equal(demand[12],'DRAFT_CREATED');
// Cancelamento ainda não confirmado: o rascunho de teste deve alertar que será cancelado.
demand[12]='DOCUMENT_PENDING';doc[8]='READY';doc[10]='SEFIN_EVENT_CHECK_V1:'+new Date().toISOString();sheets['Eventos NFS-e Nacional'].rows.pop();sheets.Notas.rows[1][1]='CANCELADA';body='';
result=ctx.processarDocumentosERascunhos_();assert.equal(result.draftsCreated,1,JSON.stringify(result.logs));assert.match(body,/TESTE: cancelamento automático solicitado/);
assert.doesNotMatch(body,/NFS-e CANCELADA/);
console.log('✓ cancelled and pending-cancellation test drafts carry explicit warnings');
