'use strict';

const { spawnSync } = require('child_process');

const MONTHS = Object.freeze({ JANEIRO:'01', FEVEREIRO:'02', MARCO:'03', ABRIL:'04', MAIO:'05', JUNHO:'06', JULHO:'07', AGOSTO:'08', SETEMBRO:'09', OUTUBRO:'10', NOVEMBRO:'11', DEZEMBRO:'12' });
function normalized(value) { return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase(); }
function moneyCents(value) {
  const text = String(value || '').trim();
  if (!/^(?:\d{1,3}(?:\.\d{3})*|\d+),\d{2}$/.test(text)) throw Error('CISURG_MONEY_INVALID');
  const cents = Number(text.replace(/\./g, '').replace(',', ''));
  if (!Number.isSafeInteger(cents) || cents <= 0) throw Error('CISURG_MONEY_INVALID');
  return cents;
}
function parseCisurgMirrorText(text) {
  const source = String(text || '').replace(/\r\n?/g, '\n');
  if (!source || source.length > 250000) throw Error('CISURG_TEXT_INVALID');
  const totalMatches = [...source.matchAll(/\bValor\s+Nota\s+Fiscal\s*\(?\s*R\$\s*([\d.]+,\d{2})\s*\)?/gi)];
  if (totalMatches.length !== 1) throw Error('CISURG_TOTAL_AMBIGUOUS');
  const total = moneyCents(totalMatches[0][1]);
  const marker = /Esta\s+Nota\s+fiscal\s+dever[aá]\s+conter\s+este\s+descritivo\s+abaixo\s*\.?["”]?/gi;
  const starts = [...source.matchAll(marker)];
  if (starts.length !== 1) throw Error('CISURG_DESCRIPTION_MARKER_AMBIGUOUS');
  const rest = source.slice(starts[0].index + starts[0][0].length);
  const end = /CREDENC(?:IAMENTO|IMENTO)\s+M[EÉ]DICO\b/i.exec(rest);
  if (!end) throw Error('CISURG_DESCRIPTION_INCOMPLETE');
  const description = rest.slice(0, end.index + end[0].length).split('\n').map(line => line.trim()).join('\n').trim();
  if (!/CISURG/i.test(description) || !/PLANT[AÃ]O\s+M[EÉ]DICO/i.test(description) || !/REALIZADO\s+POR/i.test(description)) throw Error('CISURG_DESCRIPTION_INCOMPLETE');
  const comp = [...normalized(description).matchAll(/\bREFERENTE\s+([A-Z]+)\s+(\d{4})\b/g)];
  if (comp.length !== 1 || !MONTHS[comp[0][1]]) throw Error('CISURG_COMPETENCE_AMBIGUOUS');
  const parts = [...description.matchAll(/R\$\s*([\d.]+,\d{2})/gi)].map(m => moneyCents(m[1]));
  if (!parts.length || parts.length > 10 || parts.reduce((a,b) => a+b, 0) !== total) throw Error('CISURG_TOTAL_MISMATCH');
  return { competencia: MONTHS[comp[0][1]] + '/' + comp[0][2], valorCentavos: total,
    descricao: description, categoria: 'CISURG — Plantão médico presencial', patternId: 'CISURG_PLANTAO_PRESENCIAL' };
}

function extractCisurgPdfText(bytes, executable = 'pdftotext', infoExecutable = 'pdfinfo') {
  if (!Buffer.isBuffer(bytes) || bytes.length < 5 || bytes.length > 8 * 1024 * 1024 || bytes.subarray(0,5).toString('ascii') !== '%PDF-') throw Error('CISURG_PDF_INVALID');
  const info = spawnSync(infoExecutable, ['-'], { input:bytes, encoding:'utf8', timeout:15000, maxBuffer:64 * 1024, windowsHide:true });
  const pages = info.status === 0 && !info.error ? /^Pages:\s*(\d+)\s*$/m.exec(info.stdout) : null;
  if (!pages || Number(pages[1]) < 1 || Number(pages[1]) > 3) throw Error('CISURG_PDF_PAGE_COUNT_INVALID');
  const result = spawnSync(executable, ['-f','1','-l','3','-layout','-enc','UTF-8','-','-'], { input:bytes, encoding:'utf8', timeout:15000, maxBuffer:512 * 1024, windowsHide:true });
  if (result.error || result.status !== 0) throw Error('CISURG_PDF_EXTRACTION_FAILED');
  return result.stdout;
}

module.exports = { parseCisurgMirrorText, extractCisurgPdfText, moneyCents };
