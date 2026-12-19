'use strict';

// Exercita o caminho real de validação, mas substitui a escrita por uma captura.
const { loadCertificate, cleanupCertificate } = require('./certificate');
const { loadNationalLedger, findNationalLedgerEntry } = require('./national-ledger');
const { finalizeNationalDocument } = require('./national-finalize-document');

async function main() {
  if (process.env.INPUT_ENVIRONMENT !== 'production') throw Error('ARCHIVE_DIAGNOSTIC_PRODUCTION_ONLY');
  const requestId = String(process.env.INPUT_REQUEST_ID || '').trim(), itemIndex = Number(process.env.INPUT_ITEM_INDEX);
  if (!requestId || !Number.isSafeInteger(itemIndex) || itemIndex < 1) throw Error('ARCHIVE_DIAGNOSTIC_IDENTITY_INVALID');
  try {
    const certData = await loadCertificate();
    const entries = await loadNationalLedger();
    const matches = entries.filter(e => e.environment === 'production' && e.request_id === requestId && Number(e.item_index) === itemIndex);
    if (matches.length !== 1) throw Error('ARCHIVE_DIAGNOSTIC_LEDGER_AMBIGUOUS');
    const entry = findNationalLedgerEntry(entries, { environment:'production', requestId, itemIndex });
    let writes = 0;
    const result = await finalizeNationalDocument({ entry, certData }, { updateSheetValues:async () => { writes++; } });
    console.log(`ARCHIVE_DIAGNOSTIC_RESULT=${result.status} SIMULATED_WRITES=${writes} ACTUAL_WRITES=0`);
  } finally { cleanupCertificate(); }
}
main().catch(err => { console.error('ARCHIVE_DIAGNOSTIC_FAILED=' + (/^[A-Z_]+$/.test(err.message) ? err.message : 'EXTERNAL_READ_FAILED')); process.exitCode = 1; });
