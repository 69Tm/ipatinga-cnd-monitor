'use strict';
const assert = require('assert');
const { parseCisurgMirrorText, extractCisurgPdfText } = require('../cisurg-mirror-parser');

const text = `Modelo demonstrativo
Valor Nota Fiscal (R$ 1.300,00)
"Esta Nota fiscal deverá conter este descritivo abaixo."
10 HORAS DE PLANTÃO MÉDICO PRESENCIAL CISURG DIAS ÚTEIS VALOR R$ 1.000,00
3 HORAS DE PLANTÃO MÉDICO PRESENCIAL CISURG FIM DE SEMANA VALOR R$ 300,00
REALIZADO POR PROFISSIONAL EXEMPLO
REFERENTE NOVEMBRO 2026
CREDENCIAMENTO MEDICO`;
const result = parseCisurgMirrorText(text);
assert.strictEqual(result.competencia, '11/2026');
assert.strictEqual(result.valorCentavos, 130000);
assert.ok(result.descricao.startsWith('10 HORAS'));
assert.ok(result.descricao.endsWith('CREDENCIAMENTO MEDICO'));
assert.ok(parseCisurgMirrorText(text.replace('CREDENCIAMENTO MEDICO','CREDENCIMENTO MEDICO')).descricao.endsWith('CREDENCIMENTO MEDICO'));
assert.throws(() => parseCisurgMirrorText(text.replace('1.300,00','1.301,00')), /CISURG_TOTAL_MISMATCH/);
assert.throws(() => parseCisurgMirrorText(text.replace('NOVEMBRO','MES_DESCONHECIDO')), /CISURG_COMPETENCE_AMBIGUOUS/);
assert.throws(() => parseCisurgMirrorText(text.replace('CREDENCIAMENTO MEDICO','')), /CISURG_DESCRIPTION_INCOMPLETE/);
assert.throws(() => parseCisurgMirrorText(text + '\nValor Nota Fiscal (R$ 1.300,00)'), /CISURG_TOTAL_AMBIGUOUS/);
assert.throws(() => extractCisurgPdfText(Buffer.from('not a PDF')), /CISURG_PDF_INVALID/);
console.log('✓ CISURG mirror parser rejects ambiguous or inconsistent documents');
