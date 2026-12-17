'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { recoverNationalPending } = require('../national-auto-recovery');
const entry = (environment, request_id, status) => ({ environment, request_id, item_index: '1', dps_id: 'DPS1', status });

test('reconcilia somente pendências nacionais de produção sem emitir nem reenviar', async () => {
  const calls = [];
  const entries = [entry('production', 'a', 'UNKNOWN_AFTER_TIMEOUT'), entry('production', 'b', 'SUBMITTING'),
    entry('homologation', 'c', 'SUBMITTING'), entry('production', 'd', 'ISSUED')];
  const result = await recoverNationalPending({ certData: {} }, {
    loadNationalLedger: async () => entries,
    reconcileNationalDps: async arg => { calls.push(arg); return { status: arg.requestId === 'a' ? 'ISSUED' : 'DPS_NOT_FOUND_CONFIRMED' }; },
    archiveAfterNationalIssue: async () => 'ARCHIVED_PENDING_STATUS',
    submit: () => assert.fail('reenviar é proibido')
  });
  assert.deepEqual(result, { examined: 2, issued: 1, unresolved: 1, documentsPending: 0 });
  assert.deepEqual(calls.map(c => c.requestId), ['a', 'b']);
});

test('falha fechado antes da consulta para entradas duplicadas', async () => {
  const a = entry('production', 'a', 'SUBMITTING');
  await assert.rejects(() => recoverNationalPending({ certData: {} }, { loadNationalLedger: async () => [a, { ...a, environment: 'PRODUCTION' }],
    reconcileNationalDps: () => assert.fail('não consultar ledger ambíguo') }), /NATIONAL_RECOVERY_LEDGER_AMBIGUOUS/);
});
