'use strict';

// Todos os testes usam dados fictícios, independentemente do ambiente do runner.
process.env.NFE_PAYMENT_INSTRUCTIONS = 'Banco fictício 000 Agência 0000 Conta 0000';

console.log('====================================================');
console.log('   INICIANDO BATERIA DE TESTES UNITARIOS NFS-E     ');
console.log('====================================================');

async function run() {
  try {
    await require('./test-validators');
    await require('./test-xml');
    await require('./test-xsd');
    await require('./test-xmldsig');
    await require('./test-ledger');
    await require('./test-migrations');
    await require('./test-sync');
    await require('./test-sheets');
    await require('./test-soap');
    await require('./test-wsdl');
    await require('./test-certificate');
    await require('./test-safety');
    await require('./test-preflight');
    await require('./test-fiscal-xml');
    await require('./test-patterns');
    await require('./test-report');
    await require('./test-prepare');
    await require('./test-issue');
    await require('./test-provider-routing-and-recovery');
    await require('./test-national-provider').run();
    await require('./test-national-cancellation').run();
    await require('./test-national-status-readonly').run();
    await require('./test-national-document').run();
    await require('./test-national-archive').run();
    await require('./test-national-bridge').run();
    await require('./test-reconciliation-rps');
    await require('./test-cnd-and-draft-pipeline');
    await require('./test-all-six-certificates');
    await require('./test-documents').runDocumentsTests();
    await require('./test-apps-script-engine');
    await require('./test-fiscal-mail-safety');
    await require('./test-national-demand-continuation');
    await require('./test-cnd-budget-and-dispatch');
    await require('./test-cisurg-mirror-parser');
    await require('./test-cisurg-mirror-stage').run();
    await require('./test-cisurg-gas-pipeline');
    await require('./test-test-sender-routing');
    await require('./test-test-autocancel').run();
    await require('./test-cancellation-plan');
    await require('./test-independent-draft');
    await require('./test-fms-prepare');
    await require('./test-dispatch-fallback').run();
    await require('./test-gmail-api-adapter');
    console.log('\n🎉 TODOS OS TESTES PASSARAM COM SUCESSO! ✅\n');
  } catch (err) {
    console.error('\n❌ FALHA NOS TESTES:', err);
    process.exit(1);
  }
}
run();
