'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Fonte Fiscal Canônica de Alíquotas do Simples Nacional (PGDAS-D) — DEXMED
 *
 * Regras:
 * - pTotTribSN representa o percentual aproximado do TOTAL dos tributos do Simples Nacional
 *   para fins da Lei da Transparência (Lei 12.741/2012, Decreto 8.264/2014 e layout DPS v1.01 regra E0712).
 * - aliquotaIss e pTotTribSN são grandezas fiscais distintas e NUNCA devem ter fallback mútuo.
 * - As taxas são carregadas de artefato contábil versionado (data/simples-nacional-rates.json)
 *   ou de input JSON externo validado (NFE_SIMPLES_NACIONAL_RATES_JSON), exigindo evidência documental
 *   (source_type, source_document_id, source_period, source_value_basis, validated_at).
 * - Proibido preencher meses futuros ou não apurados por cópia do mês anterior.
 * - Se a competência não possuir apuração documentalmente comprovada, o motor opera FAIL-CLOSED
 *   lançando NATIONAL_PTOTTRIBSN_SOURCE_MISSING.
 */

const RATES_FILE_PATH = path.join(__dirname, 'data', 'simples-nacional-rates.json');

const REQUIRED_EVIDENCE_FIELDS = Object.freeze([
  'competencia',
  'pTotTribSN',
  'source_type',
  'source_document_id',
  'source_period',
  'source_value_basis',
  'validated_at'
]);

function validateRateEvidenceRecord(record, expectedKey) {
  if (!record || typeof record !== 'object') {
    throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_INVALID: Registro de alíquota inválido para '${expectedKey}'.`);
  }
  for (const field of REQUIRED_EVIDENCE_FIELDS) {
    const val = record[field];
    if (val === undefined || val === null || String(val).trim() === '') {
      throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_INVALID: Campo de evidência obrigatório '${field}' ausente para competência '${expectedKey}'.`);
    }
  }
  const num = Number(record.pTotTribSN);
  if (isNaN(num) || num <= 0 || num > 100) {
    throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_INVALID: pTotTribSN inválido ('${record.pTotTribSN}') para '${expectedKey}'.`);
  }
  if (String(record.source_type).trim() === 'PGDAS-D_EXTRATO_DEF') {
    throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_INVALID: Fonte legada não documentada 'PGDAS-D_EXTRATO_DEF' é proibida.`);
  }
  return {
    competencia: String(record.competencia).trim(),
    pTotTribSN: num.toFixed(2),
    source_type: String(record.source_type).trim(),
    source_document_id: String(record.source_document_id).trim(),
    source_period: String(record.source_period).trim(),
    source_value_basis: String(record.source_value_basis).trim(),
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

/**
 * Normaliza qualquer formato de competência para 'AAAA-MM'
 * Suporta 'MM/AAAA' (ex: '08/2026'), 'AAAA-MM-DD' (ex: '2026-08-01') e 'AAAA-MM' (ex: '2026-08')
 */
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

/**
 * Obtém o registro canônico da alíquota do Simples Nacional para uma competência
 */
function getSimplesNacionalRate(competencia, options = {}) {
  const key = normalizeCompetenciaKey(competencia);
  if (!key) return null;
  const rates = loadCanonicalSimplesNacionalRates(options);
  const record = rates[key];
  return record ? { ...record } : null;
}

/**
 * Resolve a alíquota fiscal com validação estrita (Fail-Closed)
 * Se não encontrada ou sem evidência documental, lança NATIONAL_PTOTTRIBSN_SOURCE_MISSING
 */
function resolveSimplesNacionalRate({ competencia, customRate, customEvidence, envJson, filePath } = {}) {
  const normKey = normalizeCompetenciaKey(competencia);

  if (customRate !== undefined && customRate !== null && customRate !== '') {
    if (!customEvidence || !customEvidence.source_document_id || !customEvidence.source_value_basis) {
      throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_MISSING: Taxa customizada para '${competencia}' exige evidência documental explícita (source_document_id e source_value_basis).`);
    }
    return validateRateEvidenceRecord({
      competencia: normKey || String(competencia || ''),
      pTotTribSN: customRate,
      source_type: customEvidence.source_type || 'VERIFIED_ACCOUNTING_INPUT',
      source_document_id: customEvidence.source_document_id,
      source_period: customEvidence.source_period || String(competencia || ''),
      source_value_basis: customEvidence.source_value_basis,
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

  throw new Error(`NATIONAL_PTOTTRIBSN_SOURCE_MISSING: Alíquota total de tributos do Simples Nacional (pTotTribSN) não possui fonte fiscal documentada para a competência '${competencia}'. Proibido emissão sem apuração PGDAS-D validada ou cópia de mês anterior.`);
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
