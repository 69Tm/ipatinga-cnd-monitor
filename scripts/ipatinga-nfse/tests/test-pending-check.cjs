'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { countPending, run } = require('../pending-check');

const headers = ['environment', 'request_id', 'item_index', 'rps_numero', 'rps_serie', 'rps_tipo', 'status'];
const privateKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const env = { GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'unit@example.invalid', private_key: privateKey }),
  NFE_SPREADSHEET_ID: 'unit-sheet', GITHUB_OUTPUT: 'unit-output' };
const json = value => ({ ok: true, json: async () => value });
const mock = second => async url => url.includes('/token') ? json({ access_token: 'unit-token' }) : second;

test('conta apenas estados recuperáveis em produção; ledger só com cabeçalho é zero legítimo', () => {
  const row = (environment, status) => [environment, 'request', '1', '101', 'A', '1', status];
  assert.equal(countPending([headers]), 0);
  assert.equal(countPending([headers, row('production', 'UNKNOWN_AFTER_TIMEOUT'),
    row('production', 'SUBMITTED_ASYNC_PROCESSING'), row('production', 'PROVIDER_INFRA_UNAVAILABLE'),
    row('homologation', 'UNKNOWN_AFTER_TIMEOUT'), row('production', 'ISSUED'), row('production', 'FAILED_SAFE')]), 3);
});

test('gate nacional reconhece apenas estados ambíguos de produção e rejeita schema legado', () => {
  const h = ['environment', 'request_id', 'item_index', 'dps_id', 'dps_numero', 'dps_serie', 'status'];
  const row = (env, status) => [env, 'id', '1', 'dps', '1', '1', status];
  assert.equal(countPending([h, row('production', 'SUBMITTING'), row('production', 'UNKNOWN_AFTER_TIMEOUT'),
    row('production', 'PROVIDER_INFRA_UNAVAILABLE'), row('production', 'ISSUED'), row('homologation', 'SUBMITTING')], 'national'), 3);
  assert.throws(() => countPending([headers], 'national'), /NATIONAL_SCHEMA_INVALID/);
});

test('gate nacional consulta exclusivamente a aba nacional', async () => {
  const requestedUrls = [];
  const h = ['environment','request_id','item_index','dps_id','dps_numero','dps_serie','status','allocated_at','submitted_at','nfse_numero','nfse_chave','protocolo','attempt_count','last_attempt_at','provider_error_codes','provider_message','error','document_model','provider'];
  const dh = ['request_id','item_index','rps_numero','nfse_numero','tipo','source','drive_file_id','sha256','status'];
  const fetchImpl = async url => { if (url.includes('/token')) return json({ access_token: 'unit-token' }); requestedUrls.push(decodeURIComponent(url)); return json({ values: [requestedUrls.length === 1 ? h : dh] }); };
  assert.equal(await run({ ...env, PENDING_CHECK_MODE: 'national' }, fetchImpl, () => {}), 0);
  assert.match(requestedUrls[0], /Ledger NFS-e Nacional/);
  assert.match(requestedUrls[1], /Documentos NFS-e/);
  const issued = Array(19).fill('');
  issued[0]='production'; issued[1]='req'; issued[2]='1'; issued[3]='DPS1'; issued[6]='ISSUED';
  issued[9]='123'; issued[10]='A'.repeat(50); issued[18]='NATIONAL_ISSUER';
  const doc = ['req','1','','123','NFSE_XML','SEFIN_NACIONAL','file','a'.repeat(64),'ARCHIVED_PENDING_STATUS'];
  const gate = docs => async url => url.includes('/token') ? json({ access_token:'unit-token' }) : json({ values: decodeURIComponent(url).includes('Ledger NFS-e Nacional') ? [h,issued] : docs });
  assert.equal(await run({ ...env, PENDING_CHECK_MODE:'national' }, gate([dh]), () => {}), 1);
  assert.equal(await run({ ...env, PENDING_CHECK_MODE:'national' }, gate([dh,doc]), () => {}), 0);
  assert.equal(await run({ ...env, PENDING_CHECK_MODE:'national', NATIONAL_STATUS_FINALIZATION_ENABLED:'true' }, gate([dh,doc]), () => {}), 1);
  await assert.rejects(run({ ...env, PENDING_CHECK_MODE:'national' }, gate([]), () => {}), /NATIONAL_DOCUMENT_SCHEMA_INVALID/);
});

test('só publica pending_count após resposta autenticada e schema válido', async () => {
  const writes = [];
  assert.equal(await run(env, mock(json({ values: [headers] })), (...args) => writes.push(args)), 0);
  assert.deepEqual(writes, [['unit-output', 'pending_count=0\n']]);
});

test('credenciais ausentes, inválidas e configuração ausente abortam sem publicar zero', async () => {
  for (const candidate of [{ ...env, GOOGLE_SERVICE_ACCOUNT_JSON: '' },
    { ...env, GOOGLE_SERVICE_ACCOUNT_JSON: 'private-secret-invalid-json' },
    { ...env, NFE_SPREADSHEET_ID: '' }, { ...env, GITHUB_OUTPUT: '' }]) {
    const writes = [];
    await assert.rejects(run(candidate, () => assert.fail('rede não deve ser chamada'), (...args) => writes.push(args)));
    assert.deepEqual(writes, []);
  }
});

test('401/403/500, JSON inválido, erro de transporte e schema vazio não viram sucesso', async () => {
  const failures = [
    async () => ({ ok: false, status: 401 }),
    async () => json({ error: 'private-oauth-error' }),
    mock({ ok: false, status: 403 }), mock({ ok: false, status: 500 }),
    mock({ ok: true, json: async () => { throw new Error('private-response'); } }),
    mock(json({})), mock(json({ values: [] })), mock(json({ values: [['wrong', ...headers.slice(1)]] })),
    async () => { throw new Error('private-request-with-token'); },
    async url => { if (url.includes('/token')) return json({ access_token: 'unit-token' }); throw new Error('timeout'); }
  ];
  for (const fetchImpl of failures) {
    const writes = [];
    await assert.rejects(run(env, fetchImpl, (...args) => writes.push(args)), error => {
      assert.match(error.message, /^(GOOGLE_|RPS_)[A-Z_]+$/);
      assert.ok(!error.message.includes('private'));
      return true;
    });
    assert.deepEqual(writes, []);
  }
});

test('CLI falha com exit 1, saída sanitizada e nenhum output para credenciais ausentes', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dexmed-pending-test-'));
  const output = path.join(folder, 'output');
  try {
    const result = spawnSync(process.execPath, [path.resolve(__dirname, '../pending-check.js')], {
      env: { ...process.env, GOOGLE_SERVICE_ACCOUNT_JSON: '', GITHUB_OUTPUT: output }, encoding: 'utf8'
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /GOOGLE_CREDENTIALS_MISSING/);
    assert.equal(fs.existsSync(output), false);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('gate nacional inclui somente rejeição corrigível quando o recurso está ativo', async () => {
  const h=['environment','request_id','item_index','dps_id','dps_numero','dps_serie','status','allocated_at','submitted_at','nfse_numero','nfse_chave','protocolo','attempt_count','last_attempt_at','provider_error_codes','provider_message','error','document_model','provider'];
  const row=Array(19).fill('');row[0]='production';row[1]='1a290aebfdd860d5';row[2]='1';row[3]='DPS1';row[6]='REJECTED_CORRECTABLE';row[12]='2';row[13]=new Date(Date.now()-600000).toISOString();row[14]='E0008,E0314';row[18]='NATIONAL_ISSUER';
  const dh=['request_id','item_index','rps_numero','nfse_numero','tipo','source','drive_file_id','sha256','status'];
  const fetch=async url=>url.includes('/token') ? json({access_token:'unit-token'}) : json({values:decodeURIComponent(url).includes('Ledger NFS-e Nacional')?[h,row]:[dh]});
  assert.equal(await run({...env,PENDING_CHECK_MODE:'national'},fetch,()=>{}),0);
  assert.equal(await run({...env,PENDING_CHECK_MODE:'national',NATIONAL_AUTO_CORRECTABLE_RETRY_ENABLED:'true'},fetch,()=>{}),1);
  row[14]='E0008,E9999';assert.equal(await run({...env,PENDING_CHECK_MODE:'national',NATIONAL_AUTO_CORRECTABLE_RETRY_ENABLED:'true'},fetch,()=>{}),0);
});

test('gate nacional encontra falha 401 recuperável apenas com fallback habilitado', async () => {
  const h=['environment','request_id','item_index','dps_id','dps_numero','dps_serie','status','allocated_at','submitted_at','nfse_numero','nfse_chave','protocolo','attempt_count','last_attempt_at','provider_error_codes','provider_message','error','document_model','provider'];
  const dh=['request_id','item_index','rps_numero','nfse_numero','tipo','source','drive_file_id','sha256','status'];
  const {HEADERS}=require('../national-dispatch-fallback');const row=Array(16).fill('');row[1]='PSF <saudesemg@gmail.com>';row[2]='1a290aebfdd860d5';row[4]='CISURG';row[5]='10,00';row[8]='ERRO';row[12]='DISPATCH_ERROR';row[13]=new Date().toISOString();row[14]='GitHub Dispatch HTTP 401: Bad credentials';row[15]='production';
  const fetch=async url=>url.includes('/token')?json({access_token:'unit-token'}):json({values:decodeURIComponent(url).includes('Ledger NFS-e Nacional')?[h]:decodeURIComponent(url).includes('Demandas')?[HEADERS,row]:[dh]});
  assert.equal(await run({...env,PENDING_CHECK_MODE:'national'},fetch,()=>{}),0);
  assert.equal(await run({...env,PENDING_CHECK_MODE:'national',NATIONAL_DISPATCH_FALLBACK_ENABLED:'true'},fetch,()=>{}),1);
  row[14]='GitHub Dispatch HTTP 500: error';assert.equal(await run({...env,PENDING_CHECK_MODE:'national',NATIONAL_DISPATCH_FALLBACK_ENABLED:'true'},fetch,()=>{}),0);
});

test('cancelamento de teste pendente mantém gate ativo mesmo com documento pronto', async () => {
 const h=['environment','request_id','item_index','dps_id','dps_numero','dps_serie','status','allocated_at','submitted_at','nfse_numero','nfse_chave','protocolo','attempt_count','last_attempt_at','provider_error_codes','provider_message','error','document_model','provider'];
 const row=Array(19).fill('');row[0]='production';row[1]='1a290aebfdd860d5';row[2]='1';row[3]='DPS1';row[6]='ISSUED';row[9]='3';row[10]='1'.repeat(50);row[18]='NATIONAL_ISSUER';
 const dh=['request_id','item_index','rps_numero','nfse_numero','tipo','source','drive_file_id','sha256','status'];const doc=[row[1],'1','','3','NFSE_XML','SEFIN_NACIONAL','file','a'.repeat(64),'READY'];
 const th=['message_id','sender','created_at','policy'],t=[row[1],'saudesemg@gmail.com','2026-12-20','AUTO_CANCEL_AFTER_ISSUE_V1'];
 const eh=['environment','access_key','request_id','item_index','event_type','status','updated_at','event_id'];let events=[eh];
 const fetch=async url=>url.includes('/token')?json({access_token:'unit-token'}):json({values:decodeURIComponent(url).includes('Ledger NFS-e Nacional')?[h,row]:decodeURIComponent(url).includes('Testes NFS-e')?[th,t]:decodeURIComponent(url).includes('Eventos NFS-e Nacional')?events:[dh,doc]});
 assert.equal(await run({...env,PENDING_CHECK_MODE:'national',NATIONAL_TEST_AUTOCANCEL_ENABLED:'true'},fetch,()=>{}),1);
 events=[eh,['production',row[10],row[1],'1','101101','CANCELLED','','event']];assert.equal(await run({...env,PENDING_CHECK_MODE:'national',NATIONAL_TEST_AUTOCANCEL_ENABLED:'true'},fetch,()=>{}),0);
});
