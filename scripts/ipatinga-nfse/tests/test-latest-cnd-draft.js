'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const ctx = vm.createContext({console});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../../../apps-script/Codigo_v3.4.3_patched.gs'), 'utf8'), ctx);
ctx.PropertiesService = {getScriptProperties: () => ({getProperty: () => 'false'})};
ctx.verificarCndsSolicitadasParaDemanda_ = () => ({todasValidas:false, cndsParaAnexo:[], pendencias:[{tipo:'CRF FGTS'},{tipo:'CND Estadual MG'}]});
ctx.carregarHistoricoCndsPlanilha_ = () => [
  {tipo:'CRF FGTS',fileId:'older',emissao:new Date('2026-01-01'),rowNumber:2},
  {tipo:'CRF FGTS',fileId:'latest',emissao:new Date('2026-10-05'),rowNumber:3},
  {tipo:'CRF FGTS',fileId:'future',emissao:new Date('2027-01-01'),rowNumber:4}
];
const result = ctx.verificarPacoteCompletoCndsParaRascunho_(new Date('2026-12-20T12:00:00'));
assert.equal(result.cndsParaAnexo.length, 1);
assert.equal(result.cndsParaAnexo[0].fileId, 'latest');
assert.equal(result.cndsParaAnexo[0].status, 'ULTIMA_DISPONIVEL_NAO_VIGENTE');
assert.equal(result.pendencias.length, 2);
console.log('✓ latest prior certificate selected and missing certificates remain visible');
