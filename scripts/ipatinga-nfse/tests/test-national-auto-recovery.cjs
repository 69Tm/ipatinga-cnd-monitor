'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { recoverNationalPending } = require('../national-auto-recovery');
const { planNationalWork, DOC_HEADERS } = require('../national-work-plan');
const entry = (environment, request_id, status) => ({ environment, request_id, item_index: '1', dps_id: 'DPS1', status });
const ledgerHeaders = ['environment','request_id','item_index','dps_id','dps_numero','dps_serie','status','allocated_at','submitted_at','nfse_numero','nfse_chave','protocolo','attempt_count','last_attempt_at','provider_error_codes','provider_message','error','document_model','provider'];
const mockRead = entries => async (_id, range) => range.includes('Ledger') ? [ledgerHeaders, ...entries.map(e => ledgerHeaders.map(h => e[h] || ''))] : [DOC_HEADERS];

test('reconcilia somente pendências nacionais de produção sem emitir nem reenviar', async () => {
  const calls = [];
  const entries = [entry('production', 'a', 'UNKNOWN_AFTER_TIMEOUT'), entry('production', 'b', 'SUBMITTING'),
    entry('homologation', 'c', 'SUBMITTING'), entry('production', 'd', 'ISSUED')];
  const result = await recoverNationalPending({ certData: {} }, {
    readSheetValues: mockRead(entries),
    reconcileNationalDps: async arg => { calls.push(arg); return { status: arg.requestId === 'a' ? 'ISSUED' : 'DPS_NOT_FOUND_CONFIRMED' }; },
    archiveAfterNationalIssue: async () => 'ARCHIVED_PENDING_STATUS',
    submit: () => assert.fail('reenviar é proibido')
  });
  assert.deepEqual(result, { examined: 2, issued: 1, unresolved: 1, documentsPending: 0, archiveRetries: 0, statusChecks: 0, documentsReady: 0, cancelled: 0 });
  assert.deepEqual(calls.map(c => c.requestId), ['a', 'b']);
});

test('falha fechado antes da consulta para entradas duplicadas', async () => {
  const a = entry('production', 'a', 'SUBMITTING');
  await assert.rejects(() => recoverNationalPending({ certData: {} }, { readSheetValues: mockRead([a, { ...a, environment: 'PRODUCTION' }]),
    reconcileNationalDps: () => assert.fail('não consultar ledger ambíguo') }), /NATIONAL_RECOVERY_LEDGER_AMBIGUOUS/);
});

test('identifica apenas XML nacional ausente e rejeita documentos divergentes', () => {
  const e = { ...entry('production', 'a', 'ISSUED'), provider:'NATIONAL_ISSUER', nfse_numero:'123', nfse_chave:'A'.repeat(50) };
  const valid = ['a','1','','123','NFSE_XML','SEFIN_NACIONAL','file','a'.repeat(64),'ARCHIVED_PENDING_STATUS'];
  assert.equal(planNationalWork([e], [DOC_HEADERS]).archive.length, 1);
  assert.equal(planNationalWork([e], [DOC_HEADERS, valid]).archive.length, 0);
  assert.equal(planNationalWork([e], [DOC_HEADERS, valid]).verify.length, 1);
  assert.throws(() => planNationalWork([e], [DOC_HEADERS, [...valid.slice(0,3), '999', ...valid.slice(4)]]), /NATIONAL_DOCUMENT_IDENTITY_MISMATCH/);
  assert.throws(() => planNationalWork([e], [DOC_HEADERS, valid, valid]), /NATIONAL_DOCUMENT_AMBIGUOUS/);
  assert.equal(planNationalWork([{ ...e, provider:'LEGACY_ABRASF' }], [DOC_HEADERS]).archive.length, 0);
});

test('repete arquivamento pendente sem reenviar DPS', async () => {
  const e = { ...entry('production', 'a', 'ISSUED'), provider:'NATIONAL_ISSUER', nfse_numero:'123', nfse_chave:'A'.repeat(50) };
  let calls = 0;
  const result = await recoverNationalPending({ certData:{} }, { readSheetValues: mockRead([e]),
    archiveAfterNationalIssue: async () => { calls++; return 'ARCHIVED_PENDING_STATUS'; },
    reconcileNationalDps: () => assert.fail('não reconcilia DPS já emitida'), submit: () => assert.fail('não emitir') });
  assert.equal(calls, 1); assert.equal(result.archiveRetries, 1); assert.equal(result.documentsPending, 0);
});
