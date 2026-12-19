'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { stageCisurgMirror, HEADERS } = require('../cisurg-mirror-stage');
const { parseCisurgMirrorText } = require('../cisurg-mirror-parser');
const text = `Valor Nota Fiscal (R$ 1.300,00)\nEsta Nota fiscal deverá conter este descritivo abaixo.\n10 HORAS DE PLANTÃO MÉDICO CISURG R$ 1.000,00\n3 HORAS DE PLANTÃO MÉDICO CISURG R$ 300,00\nREALIZADO POR EXEMPLO\nREFERENTE NOVEMBRO 2026\nCREDENCIAMENTO MEDICO`;
const expected = ['Data demanda','Origem','Message ID','Período','Notas solicitadas','Valores','CNDs / anexos exigidos','Descrição obrigatória','Status','NFS-e resultantes','Link Gmail','Observações','Estado pipeline','Última atualização','Erro / pendência','Ambiente'];
async function run() {
  const bytes = Buffer.from('%PDF-fake');
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const row = Array(16).fill(''); row[2]='1234567890abcdef'; row[8]='CISURG_PARSE_PENDING'; row[11]=`CISURG_PDF_V1:abcdefghijk:${hash}:1`; row[15]='production';
  let sidecar = [], writes=0;
  const deps = { spreadsheetId:'test', readSheetValues:async (_,range) => range.includes('Demandas') ? [expected,row] : sidecar,
    downloadDriveFile:async () => bytes, extractPdf:() => text, createSheetIfNotExists:async () => {},
    appendSheetValues:async (_,range,values,mode) => { assert.strictEqual(mode,'RAW'); writes++; sidecar.push(...values); } };
  const input={requestId:row[2],environment:'production',dryRun:true};
  assert.strictEqual((await stageCisurgMirror(input,deps)).status,'DRY_RUN_SUCCESS'); assert.strictEqual(writes,0);
  input.dryRun=false;
  assert.strictEqual((await stageCisurgMirror(input,deps)).status,'PARSED'); assert.strictEqual(writes,2);
  assert.deepStrictEqual(sidecar[0],HEADERS); assert.strictEqual(sidecar[1][5],String(parseCisurgMirrorText(text).valorCentavos));
  assert.strictEqual((await stageCisurgMirror(input,deps)).status,'ALREADY_PARSED'); assert.strictEqual(writes,2);
  row[8]='REVISAO_MANUAL'; await assert.rejects(() => stageCisurgMirror(input,deps),/CISURG_DEMAND_NOT_PENDING/);
  row[8]='CISURG_PARSE_PENDING'; row[11]=`CISURG_PDF_V1:abcdefghijk:${'0'.repeat(64)}:1`;
  await assert.rejects(() => stageCisurgMirror(input,deps),/CISURG_SOURCE_HASH_MISMATCH/);
  console.log('✓ CISURG staging requires pending demand, source hash and idempotent sidecar');
}
module.exports={run};
