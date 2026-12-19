'use strict';

// Leitura diagnóstica: não grava planilhas, não transmite DPS e não registra PDF.
const { downloadDriveFile } = require('./google');
const { extractCisurgPdfText, parseCisurgMirrorText } = require('./cisurg-mirror-parser');

async function main() {
  const id = String(process.env.INPUT_CISURG_PDF_ID || '').trim();
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(id)) throw Error('CISURG_DIAGNOSTIC_ID_INVALID');
  const bytes = await downloadDriveFile(id);
  parseCisurgMirrorText(extractCisurgPdfText(bytes));
  console.log('CISURG_PDF_DIAGNOSTIC=PASS FISCAL_WRITES=0 SHEET_WRITES=0');
}
main().catch(err => { console.error('CISURG_PDF_DIAGNOSTIC_FAILED=' + (/^CISURG_[A-Z_]+$/.test(err.message) ? err.message : 'EXTERNAL_READ_FAILED')); process.exitCode = 1; });
