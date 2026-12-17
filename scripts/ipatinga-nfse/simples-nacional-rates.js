'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Fonte Fiscal Canônica de Alíquotas do Simples Nacional (PGDAS-D) — DEXMED
 *
 * Regras Oficiais (FAQ NFS-e Nacional Assunto 20.5):
 * - pTotTribSN deve receber a ALÍQUOTA NOMINAL da faixa de enquadramento vigente no Simples Nacional,
 *   e NUNCA a alíquota efetiva (DAS / RPA) nem a parcela isolada de ISS.
 * - As taxas são carregadas de artefato contábil versionado (data/simples-nacional-rates.json)
 *   ou de input JSON externo validado (NFE_SIMPLES_NACIONAL_RATES_JSON), com evidência de origem:
 *   competencia, anexo, rbt12, faixa, aliquota_nominal, pTotTribSN, source_type, source_document_id,
 *   source_period, validated_at.
 * - Proibido preencher meses futuros ou não apurados por cópia do mês anterior.
 * - Declarações explícitas do usuário são identificadas como tal, com referência e competência exata;
 *   não representam comprovação por PGDAS-D e não inventam anexo, faixa ou RBT12.
 * - Se a competência não possuir fonte cadastrada, o motor opera FAIL-CLOSED
 *   lançando NATIONAL_PTOTTRIBSN_SOURCE_MISSING.
 */

const RATES_FILE_PATH = path.join(__dirname, 'data', 'simples-nacional-rates.json');

const REQUIRED_EVIDENCE_FIELDS = Object.freeze([
  'competencia',
  'anexo',
  'rbt12',
  'faixa',
  'aliquota_nominal',
  'pTotTribSN',
  'source_type',
  'source_document_id',
  'source_period',
  'validated_at'
]);

function validateRateEvidenceRecord(record, expectedKey) {
  if (!record || typeof record !== 'object') {
    throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_INVALID: Registro de alíquota inválido para '${expectedKey}'.`);
  }
  const userDeclared = record.source_type === 'USER_DECLARATION';
  const fields = userDeclared ? REQUIRED_EVIDENCE_FIELDS.filter(f => !['anexo', 'rbt12', 'faixa'].includes(f)) : REQUIRED_EVIDENCE_FIELDS;
  for (const field of fields) {
    const val = record[field];
    if (val === undefined || val === null || String(val).trim() === '') {
      throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_INVALID: Campo de evidência obrigatório '${field}' ausente para competência '${expectedKey}'.`);
    }
  }
  if (userDeclared && (record.competencia !== expectedKey || record.source_period !== expectedKey || !/^chat:[a-z0-9-]+$/i.test(record.source_document_id))) {
    throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_INVALID: Declaração do usuário sem referência ou competência específica válida para '${expectedKey}'.`);
  }
  const num = Number(record.pTotTribSN);
  const nominalNum = Number(record.aliquota_nominal);
  if (isNaN(num) || num <= 0 || num > 100) {
    throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_INVALID: pTotTribSN inválido ('${record.pTotTribSN}') para '${expectedKey}'.`);
  }
  if (isNaN(nominalNum) || num.toFixed(2) !== nominalNum.toFixed(2)) {
    throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_INVALID: pTotTribSN (${record.pTotTribSN}) deve corresponder exatamente à aliquota_nominal (${record.aliquota_nominal}) para '${expectedKey}'.`);
  }
  if (String(record.source_type).trim() === 'PGDAS-D_EXTRATO_DEF') {
    throw new Error('NATIONAL_PTOTTRIBSN_SOURCE_INVALID: Fonte legada não documentada PGDAS-D_EXTRATO_DEF é proibida.');
  }
  return {
    competencia: String(record.competencia).trim(),
    anexo: userDeclared ? null : String(record.anexo).trim(),
    rbt12: userDeclared ? null : String(record.rbt12).trim(),
    faixa: userDeclared ? null : Number(record.faixa),
    aliquota_nominal: nominalNum.toFixed(2),
    pTotTribSN: num.toFixed(2),
    source_type: String(record.source_type).trim(),
    source_document_id: String(record.source_document_id).trim(),
    source_period: String(record.source_period).trim(),
    validated_at: String(record.validated_at).trim()
  };
}

function loadCanonicalSimplesNacionalRates(options = {}) {
  let rawRates = {};

  const envJson = options.envJson !== undefined ? options.envJson : process.env.NFE_SIMPLES_NACIONAL_RATES_JSON;
  if (envJson && String(envJson).trim()) {
    const parsed = JSON.parse(envJson);
    rawRates = parsed.rates || parsed;
  } else {
    const filePath = options.filePath || RATES_FILE_PATH;
    if (!fs.existsSync(filePath)) {
      return {};
    }
    const fileContent = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    rawRates = fileContent.rates || fileContent;
  }

  const validated = {};
  for (const [key, rec] of Object.entries(rawRates)) {
    validated[key] = validateRateEvidenceRecord(rec, key);
  }
  return validated;
}

function normalizeCompetenciaKey(competencia) {
  if (!competencia) return null;
  const compStr = String(competencia).trim();
  if (/^\d{2}\/\d{4}$/.test(compStr)) {
    const [mes, ano] = compStr.split('/');
    return `${ano}-${mes}`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(compStr)) {
    return compStr.slice(0, 7);
  }
  if (/^\d{4}-\d{2}$/.test(compStr)) {
    return compStr;
  }
  return null;
}

function getSimplesNacionalRate(competencia, options = {}) {
  const key = normalizeCompetenciaKey(competencia);
  if (!key) return null;
  const rates = loadCanonicalSimplesNacionalRates(options);
  const record = rates[key];
  return record ? { ...record } : null;
}

function resolveSimplesNacionalRate({ competencia, customRate, customEvidence, envJson, filePath } = {}) {
  const normKey = normalizeCompetenciaKey(competencia);

  if (customRate !== undefined && customRate !== null && customRate !== '') {
    if (!customEvidence || !customEvidence.source_document_id || !customEvidence.anexo || !customEvidence.rbt12 || !customEvidence.faixa) {
      throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_MISSING: Taxa customizada para '${competencia}' exige evidência documental explícita (source_document_id, anexo, rbt12, faixa).`);
    }
    return validateRateEvidenceRecord({
      competencia: normKey || String(competencia || ''),
      anexo: customEvidence.anexo,
      rbt12: customEvidence.rbt12,
      faixa: customEvidence.faixa,
      aliquota_nominal: customRate,
      pTotTribSN: customRate,
      source_type: customEvidence.source_type || 'VERIFIED_ACCOUNTING_INPUT',
      source_document_id: customEvidence.source_document_id,
      source_period: customEvidence.source_period || String(competencia || ''),
      validated_at: customEvidence.validated_at || new Date().toISOString()
    }, normKey || String(competencia || ''));
  }

  if (normKey) {
    const rates = loadCanonicalSimplesNacionalRates({ envJson, filePath });
    const record = rates[normKey];
    if (record) {
      return { ...record };
    }
  }

  throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_MISSING: Alíquota nominal do Simples Nacional (pTotTribSN) não possui fonte fiscal documentada para a competência '${competencia}'. Proibido emissão sem apuração PGDAS-D validada ou cópia de mês anterior.`);
}

module.exports = {
  RATES_FILE_PATH,
  REQUIRED_EVIDENCE_FIELDS,
  validateRateEvidenceRecord,
  loadCanonicalSimplesNacionalRates,
  normalizeCompetenciaKey,
  getSimplesNacionalRate,
  resolveSimplesNacionalRate
};
