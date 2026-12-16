'use strict';

// Diagnóstico somente de leitura da DPS de homologação já emitida no run 49820712622.
const { loadCertificate } = require('./certificate');
const { executeHttpRequest } = require('./national-emissor-provider');

async function main() {
  const certData = await loadCertificate({ allowExpired: false });
  const dpsId = 'DPS313130723130240700010500901000000000000004';
  const bases = [
    'https://sefin.producaorestrita.nfse.gov.br/SefinNacional',
    'https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional'
  ];
  for (const base of bases) {
    let discoveredKey = '';
    for (const [method, resource] of [['HEAD', 'dps'], ['GET', 'dps'], ['GET', 'nfse']]) {
      try {
        if (resource === 'nfse' && !/^[A-Z0-9]{50}$/.test(discoveredKey)) throw new Error('DPS_KEY_UNAVAILABLE');
        const suffix = resource === 'dps' ? `/dps/${dpsId.slice(3)}` : `/nfse/${discoveredKey}`;
        const res = await executeHttpRequest({ method, url: base + suffix, certData, timeout: 15000 });
        let codes = [], fields = [], descriptions = [], expectedLengths = [], returnedKeyLength = null;
        try {
          const parsed = JSON.parse(res.body || '{}');
          fields = Object.keys(parsed);
          const errors = parsed.erros || parsed.Erros || parsed.erro || parsed.Erro || [];
          codes = (Array.isArray(errors) ? errors : [errors]).map(e => e.codigo || e.Codigo).filter(Boolean);
          descriptions = (Array.isArray(errors) ? errors : [errors]).map(e => e.descricao || e.Descricao || e.Complemento || e.complemento).filter(Boolean).map(s => String(s).replace(/[0-9]/g, '#').slice(0, 250));
          expectedLengths = (Array.isArray(errors) ? errors : [errors]).map(e => String(e.descricao || e.Descricao || e.Complemento || e.complemento || '').match(/conter\s+(\d+)\s+números/i)?.[1]).filter(Boolean);
          returnedKeyLength = parsed.chaveAcesso ? String(parsed.chaveAcesso).length : null;
          if (resource === 'dps' && method === 'GET' && res.statusCode === 200) discoveredKey = String(parsed.chaveAcesso || '');
        } catch (_) {}
        console.log(JSON.stringify({ base, method, resource: suffix.split('/')[1], statusCode: res.statusCode, contentType: res.headers['content-type'], fields, errorCodes: codes, descriptions, expectedLengths, returnedKeyLength }));
      } catch (err) {
        console.log(JSON.stringify({ base, method, resource, errorCode: err.code || err.message || 'REQUEST_FAILED' }));
      }
    }
  }
}
main().catch(err => { console.error('DIAGNOSTIC_FAILED', err.code || err.message); process.exitCode = 1; });
