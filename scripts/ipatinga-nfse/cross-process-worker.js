'use strict';

/**
 * Worker independente de processo para teste real de concorrência cross-process (PIDs separados)
 * Lê e escreve o ledger em um arquivo JSON compartilhado usando withCrossProcessAllocationLock / allocateDpsAtomically.
 */

const fs = require('fs');
const {
  CANONICAL_NATIONAL_LEDGER_HEADERS,
  allocateDpsAtomically
} = require('./national-ledger');

async function runWorker() {
  const args = process.argv.slice(2);
  const getArg = (prefix) => {
    const found = args.find(a => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : '';
  };

  const dbPath = getArg('--db=');
  const lockDir = getArg('--lock-dir=');
  const requestId = getArg('--request-id=');
  const itemIndex = Number(getArg('--item-index=') || '1');
  const environment = getArg('--environment=') || 'homologation';

  if (!dbPath || !requestId) {
    throw new Error('Uso: --db=<path> --request-id=<id>');
  }

  const readState = () => JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
  const writeState = (state) => fs.writeFileSync(dbPath, JSON.stringify(state), 'utf-8');

  const deps = {
    spreadsheetId: 'cross-process-test-sheet',
    lockDir: lockDir || undefined,
    readSheetValues: async (_id, range) => {
      const state = readState();
      if (range.includes('!1:1')) return [CANONICAL_NATIONAL_LEDGER_HEADERS];
      return state.rows;
    },
    appendSheetValues: async (_id, _range, newRows) => {
      const state = readState();
      state.rows.push(...newRows);
      writeState(state);
      return { updatedRows: newRows.length };
    },
    updateSheetValues: async () => ({ updatedRows: 1 }),
    createSheetIfNotExists: async () => true
  };

  const allocated = await allocateDpsAtomically({
    environment,
    requestId,
    itemIndex,
    serie: '1'
  }, deps);

  console.log(`CROSS_PROCESS_WORKER_RESULT=${JSON.stringify({
    pid: process.pid,
    requestId,
    dps_id: allocated.dps_id,
    dps_numero: allocated.dps_numero
  })}`);
}

runWorker().catch(err => {
  console.error('CROSS_PROCESS_WORKER_ERROR:', err);
  process.exit(1);
});
