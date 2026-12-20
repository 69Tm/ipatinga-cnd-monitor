'use strict';

// Recupera apenas falha inequívoca de autenticação GitHub após validação do
// scanner. Não interpreta e-mails, credenciais nem rejeições fiscais.
const HEADERS=['Data demanda','Origem','Message ID','Período','Notas solicitadas','Valores','CNDs / anexos exigidos','Descrição obrigatória','Status','NFS-e resultantes','Link Gmail','Observações','Estado pipeline','Última atualização','Erro / pendência','Ambiente'];
function planDispatchFallback(rows, now=Date.now()) {
  if (!Array.isArray(rows?.[0]) || HEADERS.some((h,i)=>rows[0][i]!==h) || !Number.isFinite(now)) throw Error('NATIONAL_DISPATCH_SCHEMA_INVALID');
  const out=[];
  for (let i=1;i<rows.length;i++) {
    const r=rows[i], id=String(r[2]||'').trim(), status=String(r[8]||'').trim(), state=String(r[12]||'').trim(), err=String(r[14]||'');
    const eligible=(status==='ERRO'&&state==='DISPATCH_ERROR')||(status==='PARTIAL_DISPATCH'&&['PARTIAL_DISPATCH','DISPATCH_ERROR'].includes(state));
    if (!eligible || !/^GitHub Dispatch HTTP 401:/.test(err) || String(r[15]||'').toLowerCase()!=='production' || !/^[a-f0-9]{12,32}$/i.test(id) || r[9]) continue;
    const time=Date.parse(r[13]||''); if (!Number.isFinite(time) || now-time<0 || now-time>172800000) continue;
    const match=String(r[1]||'').toLowerCase().match(/(?:^|[<\s])([a-z0-9._%+-]+@[a-z0-9.-]+)(?:>|$)/); const email=match?.[1]||'';
    if (!(email.endsWith('@hic.org.br') || email.endsWith('@cisurgmp.mg.gov.br') || ['saudesemg@gmail.com','samu192cisurg@gmail.com','licitacao.fmssje@gmail.com'].includes(email))) continue;
    const notes=String(r[4]||'').split(';').map(x=>x.trim()).filter(Boolean), values=String(r[5]||'').split(';').map(x=>x.trim()).filter(Boolean);
    if (!notes.length || notes.length>10 || notes.length!==values.length) continue;
    const obs=String(r[11]||''), found=[...obs.matchAll(/DISPATCHED_ITEMS:\[([^\]]*)\]/g)];
    if (found.length>1 || (status==='PARTIAL_DISPATCH' && state==='PARTIAL_DISPATCH' && found.length!==1)) continue;
    const done=found.length ? found[0][1].split(',').map(x=>x.trim()).filter(Boolean) : [];
    if (new Set(done).size!==done.length || done.some(x=>!/^\d+$/.test(x)||Number(x)<1||Number(x)>notes.length)) continue;
    if (rows.slice(1).filter(x=>String(x[2]||'').trim()===id).length!==1) throw Error('NATIONAL_DISPATCH_IDENTITY_AMBIGUOUS');
    out.push({id,rowIndex:i+1,total:notes.length,done,source:email,original:r.slice(0,16)});
  }
  return out.slice(0,1);
}

// O compare-and-set atômico altera somente a célula de status. Se o monitor
// registrar revisão/suspensão, nenhuma escrita aqui pode removê-la.
async function compareAndSetDemandStatus(sheetId,rowIndex,expected,next,dependencies={}) {
  const {getSheetsClient}=require('./google');
  const client=(dependencies.getSheetsClient||getSheetsClient)();
  const meta=await client.spreadsheets.get({spreadsheetId:sheetId,fields:'sheets(properties(sheetId,title))'});
  const sheets=(meta.data.sheets||[]).filter(x=>x.properties?.title==='Demandas');
  if (sheets.length!==1 || !Number.isInteger(sheets[0].properties.sheetId)) throw Error('NATIONAL_DISPATCH_SHEET_AMBIGUOUS');
  const result=await client.spreadsheets.batchUpdate({spreadsheetId:sheetId,requestBody:{requests:[{findReplace:{
    find:expected,replacement:next,matchCase:true,matchEntireCell:true,
    range:{sheetId:sheets[0].properties.sheetId,startRowIndex:rowIndex-1,endRowIndex:rowIndex,startColumnIndex:8,endColumnIndex:9}
  }}]}});
  return Number(result.data.replies?.[0]?.findReplace?.occurrencesChanged||0)===1;
}

async function recoverDispatchFailure({certData},deps={}) {
  const {CONFIG}=require('./config');
  const google=require('./google');
  const {issueNfse}=require('./issue');
  const {archiveAfterNationalIssue}=require('./national-postissue');
  const {guardTestAutoCancelConfiguration}=require('./national-test-autocancel');
  const read=deps.readSheetValues||google.readSheetValues, update=deps.batchUpdateSheetValues||google.batchUpdateSheetValues;
  const sheetId=deps.spreadsheetId||CONFIG.SHEETS.SPREADSHEET_ID;
  const plan=planDispatchFallback(await read(sheetId,"'Demandas'!A:P"),deps.now??Date.now());
  if (!plan.length) return {selected:0,processed:0};
  const item=plan[0];
  await (deps.guardTestAutoCancelConfiguration||guardTestAutoCancelConfiguration)({requestId:item.id,environment:'production',dryRun:false},deps);
  // Releitura após validação e antes da escrita para não reviver demanda alterada.
  const latest=planDispatchFallback(await read(sheetId,"'Demandas'!A:P"),deps.now??Date.now());
  if (!latest.length || latest[0].id!==item.id || JSON.stringify(latest[0].original)!==JSON.stringify(item.original)) throw Error('NATIONAL_DISPATCH_DEMAND_CHANGED');
  const base=String(item.original[11]||'').replace(/DISPATCHED_ITEMS:\[[^\]]*\]/g,'').trim();
  const stamp=()=>new Date(deps.now??Date.now()).toISOString();
  const cas=deps.compareAndSetDemandStatus||compareAndSetDemandStatus;
  let currentStatus=String(item.original[8]||'');
  const transition=async next=>{
    if (currentStatus===next) return;
    if (!await cas(sheetId,item.rowIndex,currentStatus,next)) throw Error('NATIONAL_DISPATCH_STATUS_CHANGED');
    currentStatus=next;
  };
  const checkCurrent=async()=>{
    const rows=await read(sheetId,"'Demandas'!A:P");
    const same=rows.slice(1).filter(r=>String(r[2]||'').trim()===item.id);
    if (same.length!==1 || String(same[0][8]||'')!==currentStatus ||
        [1,2,3,4,5,7,9,15].some(i=>String(same[0][i]||'')!==String(item.original[i]||''))) throw Error('NATIONAL_DISPATCH_DEMAND_CHANGED');
  };
  const write=async (state,done,error)=>{
    await checkCurrent();
    await transition(state);
    // Não toca coluna I: uma revisão concorrente jamais é revertida.
    await update(sheetId,[{range:`'Demandas'!L${item.rowIndex}:O${item.rowIndex}`,
      values:[[`${base}${base?' ':''}DISPATCHED_ITEMS:[${done.join(',')}]`,state==='DISPATCHED'?'WAITING_FISCAL':(state==='REVISAO_MANUAL'?'REVISAO_MANUAL':'PARTIAL_DISPATCH'),stamp(),error]]}],'RAW');
  };
  const done=[...item.done];
  await write('PARTIAL_DISPATCH',done,String(item.original[14]));
  let processed=0;
  for (let i=1;i<=item.total;i++) {
    if (done.includes(String(i))) continue;
    await checkCurrent();
    // issueNfse faz pré-consulta, reserva no ledger e proteção contra replay.
    const summary=await (deps.issueNfse||issueNfse)({requestId:item.id,itemIndex:i,certData,dryRun:false},deps);
    const codes=String(summary.errorCodes||'').split(',').map(x=>x.trim()).filter(Boolean);
    if (['REVISAO_MANUAL','FAILED'].includes(summary.status) || (summary.status==='REJECTED_CORRECTABLE' && (!codes.length || codes.some(c=>!['E0008','E0314','E0120'].includes(c))))) {
      await write('REVISAO_MANUAL',done,'Falha fiscal requer revisão: ' + String(summary.status || 'UNKNOWN'));
      return {selected:1,processed,review:true};
    }
    await (deps.archiveAfterNationalIssue||archiveAfterNationalIssue)({summary,operation:'issue',environment:'production',requestId:item.id,itemIndex:i,certData,dryRun:false},deps);
    done.push(String(i)); processed++;
    await write(done.length===item.total?'DISPATCHED':'PARTIAL_DISPATCH',done,done.length===item.total?'':String(item.original[14]));
  }
  if (done.length===item.total && !processed) await write('DISPATCHED',done,'');
  return {selected:1,processed};
}
module.exports={planDispatchFallback,recoverDispatchFailure,compareAndSetDemandStatus,HEADERS};
