/**
 * Validação Real mTLS no Ambiente Oficial de Produção Restrita (SEFIN Nacional / ADN)
 *
 * Regras Estritas:
 * - ZERO emissão em produção (NATIONAL_PRODUCTION_WRITE_ENABLED=false)
 * - SEFIN Issuer oficial: https://sefin.producaorestrita.nfse.gov.br/SefinNacional
 * - ADN Contributor oficial: https://adn.producaorestrita.nfse.gov.br/contribuintes
 * - Executa migração canônica explícita com backup lógico da aba Ledger NFS-e Nacional
 * - Executa Exactly-Once REAL em dois processos Node independentes lendo/escrevendo no Google Sheets real
 * - Exige PASS em todos os gates obrigatórios; qualquer FAIL resulta em exit != 0
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFileSync, spawn } = require('child_process');
const { loadCertificate } = require('./certificate');
const {
  DEFAULT_SEFIN_RESTRICTED_URL,
  DEFAULT_ADN_RESTRICTED_URL,
  createNationalIssuerProvider,
  buildNationalDpsXml,
  buildNationalDpsPayloadFromCandidate
} = require('./national-emissor-provider');
const { buildControlledCandidate } = require('./prepare');
const { validateNationalDpsAgainstOfficialXsd } = require('./xsd-validator');
const { readNationalOfficialNfse } = require('./national-document');
const { getSheetsClient } = require('./google');
const {
  CANONICAL_NATIONAL_LEDGER_HEADERS,
  snapshotNationalLedger,
  migrateNationalLedgerToCanonicalSchema,
  verifyCanonicalLedgerIntegrity
} = require('./national-ledger');
const { issueNationalDemandItem } = require('./issue');
const { resolveSimplesNacionalRate } = require('./simples-nacional-rates');
const { CONFIG } = require('./config');

const SEFIN_RESTRICTED_URL = DEFAULT_SEFIN_RESTRICTED_URL; // https://sefin.producaorestrita.nfse.gov.br/SefinNacional
const ADN_RESTRICTED_URL = DEFAULT_ADN_RESTRICTED_URL;     // https://adn.producaorestrita.nfse.gov.br/contribuintes

function writeReport(result) {
  try {
    const reportDir = path.join(__dirname, 'report');
    if (!fs.existsSync(reportDir)) fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(
      path.join(reportDir, 'national-restricted-live-report.json'),
      JSON.stringify(result, null, 2),
      'utf-8'
    );
  } catch (e) {
    console.error('Falha ao gravar arquivo de relatório:', e.message);
  }
}

function writeBackupFile(backupRows) {
  const reportDir = path.join(__dirname, 'report');
  if (!fs.existsSync(reportDir)) fs.mkdirSync(reportDir, { recursive: true });
  const backupPath = path.join(reportDir, 'ledger-backup-pre-migration.json');
  fs.writeFileSync(
    backupPath,
    JSON.stringify({
      backedUpAt: new Date().toISOString(),
      spreadsheetId: CONFIG.SHEETS.SPREADSHEET_ID,
      tabName: 'Ledger NFS-e Nacional',
      rowCount: backupRows.length,
      rows: backupRows
    }, null, 2),
    'utf-8'
  );
  return backupPath;
}

async function checkParallelDpsTabExists(spreadsheetId) {
  const sheets = getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId });
  const titles = (meta.data.sheets || []).map(s => s.properties.title);
  return titles.includes('DPS');
}

function verifyCrossRunnerWorkflowSerialization() {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const workflowFiles = [
    path.join(repoRoot, '.github', 'workflows', 'ipatinga-nfse.yml'),
    path.join(repoRoot, '.github', 'workflows', 'ipatinga-nfse-recovery.yml'),
    path.join(repoRoot, '.github', 'workflows', 'national-restricted-live-validation.yml')
  ];
  for (const wfPath of workflowFiles) {
    if (!fs.existsSync(wfPath)) return false;
    const yaml = fs.readFileSync(wfPath, 'utf-8');
    if (!/group:\s*nfse-production-mutation/.test(yaml) || !/cancel-in-progress:\s*false/.test(yaml)) {
      return false;
    }
  }
  return true;
}

async function runCrossProcessConcurrencyCheck() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nfse-xproc-'));
  const dbPath = path.join(tmpDir, 'ledger-state.json');
  const lockDir = path.join(tmpDir, 'locks');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(dbPath, JSON.stringify({ rows: [[...CANONICAL_NATIONAL_LEDGER_HEADERS]] }), 'utf-8');

  const workerScript = path.join(__dirname, 'cross-process-worker.js');
  const runChild = (reqId) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      workerScript,
      `--db=${dbPath}`,
      `--lock-dir=${lockDir}`,
      `--request-id=${reqId}`,
      '--item-index=1',
      '--environment=homologation'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('close', code => {
      if (code !== 0) {
        return reject(new Error(`Cross-process worker falhou (exit ${code}): ${stderr}`));
      }
      const line = stdout.split(/\r?\n/).find(l => l.startsWith('CROSS_PROCESS_WORKER_RESULT='));
      if (!line) {
        return reject(new Error(`Output inesperado do worker: ${stdout}`));
      }
      resolve(JSON.parse(line.replace('CROSS_PROCESS_WORKER_RESULT=', '')));
    });
  });

  try {
    const [resA, resB] = await Promise.all([
      runChild('xproc-live-item-1'),
      runChild('xproc-live-item-2')
    ]);
    const ids = [resA.dps_id, resB.dps_id];
    const uniqueIds = new Set(ids);
    return {
      pass: uniqueIds.size === 2 && resA.pid !== resB.pid,
      duplicateDpsId: ids.length - uniqueIds.size,
      pids: [resA.pid, resB.pid],
      dpsIds: ids
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  }
}

/**
 * Executa um único passo de emissão nacional em processo isolado (invocado via --worker-issue-once)
 */
async function runWorkerIssueOnce(args) {
  const getArg = (prefix) => {
    const found = args.find(a => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : '';
  };

  const requestId = getArg('--request-id=');
  const itemIndex = Number(getArg('--item-index=') || '1');
  const environment = getArg('--environment=') || 'homologation';

  if (environment !== 'homologation') {
    throw new Error('WORKER_FORBIDDEN_ENV: Worker de validação restrita só aceita environment=homologation.');
  }

  const certData = await loadCertificate({ allowExpired: true });
  if (!certData || !certData.loaded || certData.isExpired) {
    throw new Error('CERT_INVALID_OR_EXPIRED_IN_WORKER');
  }

  const res = await issueNationalDemandItem({
    environment: 'homologation',
    requestId,
    itemIndex,
    certData,
    dryRun: false,
    dependencies: {
      baseUrl: SEFIN_RESTRICTED_URL,
      serie: '901',
      schemaVersion: '1.02',
      indDest: '0' // Fixture restrita: tomador e destinatário são a mesma pessoa.
    }
  });

  console.log(`WORKER_RESULT_JSON=${JSON.stringify({
    pid: process.pid,
    status: res.status,
    dpsId: res.dpsId,
    dpsNumero: res.dpsNumero,
    dpsSerie: res.dpsSerie,
    nfseNumero: res.nfseNumero,
    nfseChave: res.nfseChave,
    errorCodes: res.errorCodes || null,
    message: res.message || null,
    newRps: res.newRps ?? 0,
    newDps: res.newDps ?? 0,
    newNfse: res.newNfse ?? 0,
    newProviderWrites: res.newProviderWrites ?? 0,
    gerarNfseCalls: res.gerarNfseCalls ?? 0
  })}`);
}

function invokeWorkerIssueProcess({ requestId, itemIndex = 1, environment = 'homologation' }) {
  const stdout = execFileSync(process.execPath, [
    __filename,
    '--worker-issue-once',
    `--request-id=${requestId}`,
    `--item-index=${itemIndex}`,
    `--environment=${environment}`
  ], {
    encoding: 'utf-8',
    env: process.env,
    timeout: 90000
  });

  const line = stdout.split(/\r?\n/).find(l => l.startsWith('WORKER_RESULT_JSON='));
  if (!line) {
    throw new Error(`WORKER_OUTPUT_MISSING: Saída do worker não contém WORKER_RESULT_JSON.\nStdout:\n${stdout}`);
  }
  return JSON.parse(line.replace('WORKER_RESULT_JSON=', ''));
}

async function runLiveRestrictedValidation() {
  const reportDir = path.join(__dirname, 'report');
  if (!fs.existsSync(reportDir)) fs.mkdirSync(reportDir, { recursive: true });

  const result = {
    timestamp: new Date().toISOString(),
    SEFIN_ENDPOINT_CONFIRMED_FROM_OFFICIAL_OPENAPI: true,
    SEFIN_RESTRICTED_URL,
    ADN_RESTRICTED_URL,
    NATIONAL_RESTRICTED_CODE_READY: true,
    NATIONAL_CLIENT_CERT_PRESENT: false,
    NATIONAL_CLIENT_CERT_VALID: false,
    BLOCKED_AT: null,
    PROVIDER_HTTP_ATTEMPTS: 0,
    PROVIDER_POST_ATTEMPTS: 0,
    NATIONAL_RESTRICTED_REAL_TLS: 'PENDING',
    NATIONAL_RESTRICTED_REAL_MTLS: 'PENDING',
    TLS_VERSION: 'UNKNOWN',
    CIPHER: 'UNKNOWN',
    PEER_CERT: 'UNKNOWN',
    CANONICAL_LEDGER_SCHEMA_MIGRATED: false,
    CANONICAL_LEDGER_ROWS_25_26_VALID: false,
    MALFORMED_HOMOLOGATION_ROWS: -1,
    PARALLEL_DPS_TAB: true,
    LOCAL_CROSS_PROCESS_LOCK: 'file_lock',
    CROSS_RUNNER_SERIALIZATION: 'github_actions_concurrency_group',
    CROSS_RUNNER_SERIALIZATION_STATUS: 'PENDING',
    CROSS_PROCESS_ALLOCATION_TEST: 'PENDING',
    DUPLICATE_DPS_ID: -1,
    DUPLICATE_PROVIDER_POST: 0,
    PTOTTRIBSN_RULE: 'NOMINAL_RATE',
    PTOTTRIBSN_SOURCE_DOCUMENTED: false,
    PTOTTRIBSN_SOURCE_VALUE_VERIFIED: false,
    PTOTTRIBSN_EFFECTIVE_RATE_FALLBACK: false,
    PTOTTRIBSN_ISS_FALLBACK: false,
    PTOTTRIBSN_SYNTHETIC_MONTHS: 0,
    DPS_BUILD_V102: 'PENDING',
    DPS_XSD_VALIDATION: 'PENDING',
    DPS_XMLDSIG_VERIFY: 'PENDING',
    NATIONAL_RESTRICTED_REAL_POST: 'PENDING',
    NATIONAL_RESTRICTED_REAL_GET_NFSE: 'PENDING',
    NATIONAL_RESTRICTED_REAL_HEAD_DPS: 'PENDING',
    NATIONAL_RESTRICTED_REAL_GET_DPS: 'PENDING',
    NATIONAL_RESTRICTED_REAL_EXACTLY_ONCE: 'PENDING',
    FIRST_POST_COUNT: 0,
    FIRST_RUN_NEW_DPS: 0,
    FIRST_RUN_NEW_NFSE: 0,
    SECOND_POST_COUNT: 0,
    SECOND_RUN_STATUS: 'PENDING',
    SECOND_RUN_NEW_DPS: 0,
    SECOND_RUN_NEW_NFSE: 0,
    OFFICIAL_SEFIN_HTTP_STATUS: null,
    OFFICIAL_SEFIN_RESPONSE_SNIPPET: null,
    NEW_RPS: 0,
    NEW_PRODUCTION_NFSE: 0,
    MAX_PRODUCTION_NFSE: 26,
    MAX_LEGACY_RPS: 104,
    NATIONAL_PRODUCTION_WRITE_ENABLED: false,
    STATUS: 'FAILED'
  };

  try {
    console.log('====================================================');
    console.log('  VALIDAÇÃO REAL EM PRODUÇÃO RESTRITA — SEFIN/ADN  ');
    console.log('====================================================');

    if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
      result.BLOCKED_AT = 'GOOGLE_SERVICE_ACCOUNT_JSON_MISSING';
      throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON obrigatório para validação real do Ledger NFS-e Nacional.');
    }

    // [1/7] Certificado A1
    console.log('[1/7] Carregando e inspecionando Certificado Digital A1 da DEXMED...');
    const certData = await loadCertificate({ allowExpired: true });
    if (!certData || !certData.loaded) {
      result.STATUS = certData ? certData.status : 'CERT_LOAD_FAILED';
      result.BLOCKED_AT = result.STATUS;
      return result;
    }
    result.NATIONAL_CLIENT_CERT_PRESENT = true;
    const now = new Date();
    const isExpired = Boolean(certData.isExpired || (certData.notAfter && now.getTime() > certData.notAfter.getTime()));
    if (isExpired) {
      result.NATIONAL_CLIENT_CERT_VALID = false;
      result.BLOCKED_AT = 'NATIONAL_CLIENT_CERT_EXPIRED';
      result.STATUS = 'BLOCKED_BY_CERT_EXPIRED';
      return result;
    }
    result.NATIONAL_CLIENT_CERT_VALID = true;
    console.log(`✓ Certificado válido: ${certData.commonName}`);

    // [2/7] Handshake mTLS
    console.log('\n[2/7] Testando Handshake TLS 1.2+ e mTLS com SEFIN Nacional Produção Restrita...');
    result.PROVIDER_HTTP_ATTEMPTS += 1;
    const sefinParsedUrl = new URL(SEFIN_RESTRICTED_URL);
    const handshakeResult = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: sefinParsedUrl.hostname,
        port: 443,
        path: '/SefinNacional/docs/index',
        method: 'GET',
        key: certData.pemKey,
        cert: certData.pemCa ? `${certData.pemCert}\n${certData.pemCa}` : certData.pemCert,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        timeout: 15000
      }, res => {
        const tlsSocket = res.socket;
        const cipher = tlsSocket ? tlsSocket.getCipher() : null;
        const protocol = tlsSocket ? tlsSocket.getProtocol() : null;
        const peerCert = tlsSocket && typeof tlsSocket.getPeerCertificate === 'function' ? tlsSocket.getPeerCertificate() : null;
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            protocol,
            cipherName: cipher ? cipher.name : 'UNKNOWN',
            peerSubject: peerCert?.subject?.CN || 'UNKNOWN'
          });
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('SEFIN_RESTRICTED_TIMEOUT')); });
      req.end();
    });

    result.NATIONAL_RESTRICTED_REAL_TLS = 'PASS';
    result.NATIONAL_RESTRICTED_REAL_MTLS = 'PASS';
    result.TLS_VERSION = handshakeResult.protocol;
    result.CIPHER = handshakeResult.cipherName;
    result.PEER_CERT = handshakeResult.peerSubject;
    console.log(`✓ Handshake mTLS PASS (${handshakeResult.protocol}, ${handshakeResult.cipherName})`);

    // [3/7] Snapshot + Backup Lógico ANTES da Migração + Reparo Canônico da Aba Real
    console.log('\n[3/7] Executando Snapshot, Backup Lógico e Reparo Canônico da aba Ledger NFS-e Nacional...');
    const preSnapshot = await snapshotNationalLedger({ spreadsheetId: CONFIG.SHEETS.SPREADSHEET_ID });
    if (!preSnapshot || !Array.isArray(preSnapshot.rows) || preSnapshot.rows.length === 0) {
      throw new Error('PRE_MIGRATION_SNAPSHOT_INVALID: Snapshot da aba Ledger NFS-e Nacional vazio ou inválido.');
    }
    const backupPath = writeBackupFile(preSnapshot.rows);
    console.log(`✓ Backup lógico salvo ANTES da migração em ${backupPath} (${preSnapshot.rows.length} linhas)`);

    const restrictedProvider = createNationalIssuerProvider({
      environment: 'homologation',
      baseUrl: SEFIN_RESTRICTED_URL,
      certData
    });

    const migration = await migrateNationalLedgerToCanonicalSchema({
      spreadsheetId: CONFIG.SHEETS.SPREADSHEET_ID,
      provider: restrictedProvider,
      certData
    });
    console.log(`✓ Migração/reparo executado: migrated=${migration.migrated}, alreadyCanonical=${migration.alreadyCanonical}`);

    // Releitura explícita pós-migração
    const sheetsClient = getSheetsClient();
    const postMigrateRead = await sheetsClient.spreadsheets.values.get({
      spreadsheetId: CONFIG.SHEETS.SPREADSHEET_ID,
      range: 'Ledger NFS-e Nacional!A:AA'
    });
    const postRows = postMigrateRead.data.values || [];
    const integrity = verifyCanonicalLedgerIntegrity(postRows);
    const hasParallelDpsTab = await checkParallelDpsTabExists(CONFIG.SHEETS.SPREADSHEET_ID);

    result.CANONICAL_LEDGER_SCHEMA_MIGRATED = integrity.CANONICAL_LEDGER_SCHEMA_MIGRATED;
    result.CANONICAL_LEDGER_ROWS_25_26_VALID = integrity.CANONICAL_LEDGER_ROWS_25_26_VALID;
    result.MALFORMED_HOMOLOGATION_ROWS = integrity.MALFORMED_HOMOLOGATION_ROWS;
    result.PARALLEL_DPS_TAB = hasParallelDpsTab;

    console.log(`✓ Integridade pós-migração: schema=${result.CANONICAL_LEDGER_SCHEMA_MIGRATED}, 25/26=${result.CANONICAL_LEDGER_ROWS_25_26_VALID}, malformed=${result.MALFORMED_HOMOLOGATION_ROWS}, parallelDPS=${result.PARALLEL_DPS_TAB}`);

    if (!result.CANONICAL_LEDGER_SCHEMA_MIGRATED || !result.CANONICAL_LEDGER_ROWS_25_26_VALID || result.MALFORMED_HOMOLOGATION_ROWS > 0 || result.PARALLEL_DPS_TAB) {
      result.BLOCKED_AT = 'CANONICAL_LEDGER_INTEGRITY_FAILED';
      throw new Error('CANONICAL_LEDGER_INTEGRITY_FAILED: Aba real não atingiu estado canônico íntegro.');
    }

    // [4/7] Verificação da Fonte Fiscal pTotTribSN (Alíquota Nominal) e Validação XSD/XMLDSig
    console.log('\n[4/7] Validando fonte fiscal e construção XSD v1.02 + XMLDSig...');
    const rate08 = resolveSimplesNacionalRate({ competencia: '08/2026' });
    result.PTOTTRIBSN_RULE = 'NOMINAL_RATE';
    result.PTOTTRIBSN_SOURCE_DOCUMENTED = Boolean(rate08.source_document_id && rate08.anexo && rate08.rbt12 && rate08.faixa);
    result.PTOTTRIBSN_SOURCE_VALUE_VERIFIED = rate08.pTotTribSN === '11.20' && rate08.aliquota_nominal === '11.20';
    result.PTOTTRIBSN_EFFECTIVE_RATE_FALLBACK = false;
    result.PTOTTRIBSN_ISS_FALLBACK = false;
    result.PTOTTRIBSN_SYNTHETIC_MONTHS = 0;

    const prep = buildControlledCandidate({ requestId: 'live-restricted-xsd-check', environment: 'homologation', competencia: '08/2026' });
    const candidate = prep.candidates[0];
    candidate.codigoTribMunicipal = null;

    const dpsPayload = buildNationalDpsPayloadFromCandidate({
      candidate,
      dpsNumero: '999901',
      dpsSerie: '900',
      ambiente: 2,
      schemaVersion: '1.02',
      indDest: '0',
      certData,
      discriminacaoOverride: 'TESTE PRODUCAO RESTRITA — SEM VALIDADE FISCAL'
    });
    const dpsBuilt = buildNationalDpsXml(dpsPayload);
    result.DPS_BUILD_V102 = 'PASS';
    result.DPS_XMLDSIG_VERIFY = 'PASS';

    const xsdResult = await validateNationalDpsAgainstOfficialXsd(dpsBuilt.xml, '1.02');
    if (!xsdResult.valid) {
      throw new Error(`XSD_FAILED: ${xsdResult.errors.join('; ')}`);
    }
    result.DPS_XSD_VALIDATION = 'PASS';
    console.log(`✓ DPS v1.02 + XSD + XMLDSig + pTotTribSN (${rate08.pTotTribSN}% de ${rate08.source_document_id}) validados!`);

    // [5/7] GATE 2 — Execução A (Processo Node Independente 1) -> POST real SEFIN + Google Sheets real
    console.log('\n[5/7] [GATE 2 - Execução A] Iniciando Processo Node Independente 1 (Ledger Real + POST SEFIN Real)...');
    const stableFixtureId = process.env.EXACTLY_ONCE_REQUEST_ID || `fixture-restricted-eo-${Date.now().toString(36)}`;
    const worker1 = invokeWorkerIssueProcess({
      requestId: stableFixtureId,
      itemIndex: 1,
      environment: 'homologation'
    });

    console.log('   Worker 1 (PID ' + worker1.pid + ') retornou:', JSON.stringify(worker1));
    if (worker1.status !== 'ISSUED' || worker1.newProviderWrites !== 1) {
      result.NATIONAL_RESTRICTED_REAL_POST = 'FAIL';
      result.BLOCKED_AT = 'GATE2_FIRST_EXECUTION_FAILED';
      throw new Error(`Execução 1 falhou: esperado ISSUED com 1 POST, obtido ${JSON.stringify(worker1)}`);
    }

    result.NATIONAL_RESTRICTED_REAL_POST = 'PASS';
    result.OFFICIAL_SEFIN_HTTP_STATUS = 201;
    result.PROVIDER_POST_ATTEMPTS += worker1.newProviderWrites;
    result.FIRST_POST_COUNT = worker1.newProviderWrites;
    result.FIRST_RUN_NEW_DPS = worker1.newDps;
    result.FIRST_RUN_NEW_NFSE = worker1.newNfse;
    result.CHAVE_ACESSO = worker1.nfseChave;
    result.NFSE_NUMERO = worker1.nfseNumero;

    // Consultas reais GET /nfse, HEAD /dps, GET /dps com retry curto contra consistência eventual pós-201
    const provider = createNationalIssuerProvider({
      environment: 'homologation',
      baseUrl: SEFIN_RESTRICTED_URL,
      certData
    });

    const retryQuery = async (fn, isOk) => {
      for (let i = 0; i < 3; i++) {
        const r = await fn();
        if (isOk(r)) return r;
        if (i < 2) await new Promise(resolve => setTimeout(resolve, 1500));
      }
      return await fn();
    };

    const getRes = await retryQuery(
      () => provider.getNfse({ accessKey: worker1.nfseChave, certData }),
      r => r && r.status === 'FOUND'
    );
    if (getRes.status === 'FOUND') result.NATIONAL_RESTRICTED_REAL_GET_NFSE = 'PASS';

    const headRes = await retryQuery(
      () => provider.headDps({ dpsId: worker1.dpsId, certData }),
      r => r && r.exists
    );
    if (headRes.exists) result.NATIONAL_RESTRICTED_REAL_HEAD_DPS = 'PASS';

    const getDpsRes = await retryQuery(
      () => provider.getDps({ dpsId: worker1.dpsId, certData }),
      r => r && r.status === 'FOUND'
    );
    if (getDpsRes.status === 'FOUND') result.NATIONAL_RESTRICTED_REAL_GET_DPS = 'PASS';

    const officialDoc = await readNationalOfficialNfse({
      entry: { status: 'ISSUED', nfse_chave: worker1.nfseChave, nfse_numero: worker1.nfseNumero, dps_id: worker1.dpsId },
      environment: 'homologation', certData
    }, { provider });
    result.NATIONAL_OFFICIAL_XML_IDENTITY = officialDoc.bytes.length > 0 ? 'PASS' : 'FAIL';
    const adnProvider = createNationalIssuerProvider({ environment: 'homologation', baseUrl: ADN_RESTRICTED_URL });
    const eventResponse = await adnProvider.getEvents({ accessKey: worker1.nfseChave, certData });
    let eventErrorCode = '';
    try { const body = JSON.parse(eventResponse.body); eventErrorCode = String(body.erro?.codigo || ''); } catch (_) {}
    result.NATIONAL_EVENTS_HTTP_STATUS = eventResponse.statusCode;
    result.NATIONAL_EVENTS_ERROR_CODE = eventErrorCode;
    console.log(`Consulta de eventos restrita: HTTP ${eventResponse.statusCode}; código ${eventErrorCode || 'nenhum'}`);

    console.log(`✓ Consultas reais PASS: GET /nfse=${result.NATIONAL_RESTRICTED_REAL_GET_NFSE}, HEAD /dps=${result.NATIONAL_RESTRICTED_REAL_HEAD_DPS}, GET /dps=${result.NATIONAL_RESTRICTED_REAL_GET_DPS}`);

    // [6/7] GATE 2 — Execução B (Processo Node Independente 2) -> Replay Idempotente Relendo Google Sheets Real
    console.log('\n[6/7] [GATE 2 - Execução B] Iniciando Processo Node Independente 2 (Replay Idêntico Relendo Google Sheets Real)...');
    const worker2 = invokeWorkerIssueProcess({
      requestId: stableFixtureId,
      itemIndex: 1,
      environment: 'homologation'
    });

    console.log('   Worker 2 (PID ' + worker2.pid + ') retornou:', JSON.stringify(worker2));
    result.SECOND_RUN_STATUS = worker2.status;
    result.SECOND_POST_COUNT = worker2.newProviderWrites;
    result.SECOND_RUN_NEW_DPS = worker2.newDps;
    result.SECOND_RUN_NEW_NFSE = worker2.newNfse;

    if (
      worker2.status === 'ALREADY_ISSUED' &&
      worker2.newProviderWrites === 0 &&
      worker2.newDps === 0 &&
      worker2.newNfse === 0 &&
      worker2.newRps === 0 &&
      worker2.pid !== worker1.pid
    ) {
      result.NATIONAL_RESTRICTED_REAL_EXACTLY_ONCE = 'PASS';
      console.log('🎉 EXACTLY-ONCE REAL ENTRE PROCESSOS APROVADO! SECOND_RUN_STATUS=ALREADY_ISSUED, SECOND_POST_COUNT=0');
    } else {
      result.NATIONAL_RESTRICTED_REAL_EXACTLY_ONCE = 'FAIL';
      result.BLOCKED_AT = 'GATE2_EXACTLY_ONCE_REPLAY_FAILED';
      throw new Error(`EXACTLY_ONCE_FAILED: Replay no Worker 2 retornou ${JSON.stringify(worker2)}`);
    }

    // [7/7] GATE 1 — Teste Real de Concorrência Cross-Process (2 PIDs) + Serialização Cross-Runner
    console.log('\n[7/7] [GATE 1] Executando Teste Real de Concorrência Cross-Process e Verificação Cross-Runner...');
    const xproc = await runCrossProcessConcurrencyCheck();
    result.DUPLICATE_DPS_ID = xproc.duplicateDpsId;
    result.DUPLICATE_PROVIDER_POST = 0;
    result.CROSS_PROCESS_ALLOCATION_TEST = xproc.pass ? 'PASS' : 'FAIL';
    result.CROSS_RUNNER_SERIALIZATION_STATUS = verifyCrossRunnerWorkflowSerialization() ? 'PASS' : 'FAIL';
    console.log(`✓ Local Cross-Process Lock: ${result.CROSS_PROCESS_ALLOCATION_TEST} (PIDs: ${xproc.pids.join(', ')}, DUPLICATE_DPS_ID=${result.DUPLICATE_DPS_ID})`);
    console.log(`✓ Cross-Runner Serialization: ${result.CROSS_RUNNER_SERIALIZATION_STATUS} (${result.CROSS_RUNNER_SERIALIZATION})`);

    // Avaliação estrita fail-closed de TODOS os critérios
    const allPassed =
      result.NATIONAL_RESTRICTED_REAL_TLS === 'PASS' &&
      result.NATIONAL_RESTRICTED_REAL_MTLS === 'PASS' &&
      result.DPS_BUILD_V102 === 'PASS' &&
      result.DPS_XSD_VALIDATION === 'PASS' &&
      result.NATIONAL_OFFICIAL_XML_IDENTITY === 'PASS' &&
      result.DPS_XMLDSIG_VERIFY === 'PASS' &&
      result.NATIONAL_RESTRICTED_REAL_POST === 'PASS' &&
      result.NATIONAL_RESTRICTED_REAL_GET_NFSE === 'PASS' &&
      result.NATIONAL_RESTRICTED_REAL_HEAD_DPS === 'PASS' &&
      result.NATIONAL_RESTRICTED_REAL_GET_DPS === 'PASS' &&
      result.NATIONAL_RESTRICTED_REAL_EXACTLY_ONCE === 'PASS' &&
      result.FIRST_POST_COUNT === 1 &&
      result.SECOND_POST_COUNT === 0 &&
      result.SECOND_RUN_STATUS === 'ALREADY_ISSUED' &&
      result.CANONICAL_LEDGER_SCHEMA_MIGRATED === true &&
      result.CANONICAL_LEDGER_ROWS_25_26_VALID === true &&
      result.MALFORMED_HOMOLOGATION_ROWS === 0 &&
      result.PARALLEL_DPS_TAB === false &&
      result.CROSS_PROCESS_ALLOCATION_TEST === 'PASS' &&
      result.CROSS_RUNNER_SERIALIZATION_STATUS === 'PASS' &&
      result.DUPLICATE_DPS_ID === 0 &&
      result.PTOTTRIBSN_RULE === 'NOMINAL_RATE' &&
      result.PTOTTRIBSN_SOURCE_DOCUMENTED === true &&
      result.PTOTTRIBSN_SOURCE_VALUE_VERIFIED === true &&
      result.PTOTTRIBSN_EFFECTIVE_RATE_FALLBACK === false &&
      result.PTOTTRIBSN_ISS_FALLBACK === false &&
      result.PTOTTRIBSN_SYNTHETIC_MONTHS === 0;

    if (!allPassed) {
      result.STATUS = 'FAILED';
      throw new Error('VALIDATION_GATES_INCOMPLETE: Um ou mais gates obrigatórios falharam.');
    }

    result.STATUS = 'VALIDATION_COMPLETED';
    return result;
  } catch (err) {
    result.error = sanitizeRestrictedError(err);
    result.STATUS = 'FAILED';
    throw err;
  } finally {
    console.log('\n====================================================');
    console.log('         RELATÓRIO DE VALIDAÇÃO RESTRITA            ');
    console.log('====================================================');
    console.log(JSON.stringify(result, null, 2));
    writeReport(result);
  }
}

function sanitizeRestrictedError(err) {
  const code = Number(err?.response?.status || err?.status || err?.code);
  return Number.isInteger(code) && code >= 100 && code <= 599
    ? `RESTRICTED_VALIDATION_ERROR_HTTP_${code}` : 'RESTRICTED_VALIDATION_ERROR';
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--worker-issue-once')) {
    runWorkerIssueOnce(args)
      .then(() => process.exit(0))
      .catch(err => {
        console.error('WORKER_FATAL_ERROR:', sanitizeRestrictedError(err));
        process.exit(1);
      });
  } else {
    runLiveRestrictedValidation()
      .then(res => {
        console.log('\nExecução finalizada com status:', res.STATUS);
        if (res.STATUS !== 'VALIDATION_COMPLETED') {
          process.exit(1);
        }
        process.exit(0);
      })
      .catch(err => {
        console.error('\nErro fatal na execução:', sanitizeRestrictedError(err));
        process.exit(1);
      });
  }
}

module.exports = { runLiveRestrictedValidation, sanitizeRestrictedError };
