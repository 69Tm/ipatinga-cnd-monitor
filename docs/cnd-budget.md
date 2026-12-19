# Orçamento das certidões

O limite das consultas pagas desta automação é R$ 10,00 por mês no fuso America/Sao_Paulo. A autorização de renovação e a verificação de preços são independentes: sem os dois, nenhum POST de certidão pago é enviado. A emissão da NFS-e não depende da disponibilidade de uma certidão; o rascunho continua sujeito ao pacote completo.

Antes de configurar `CND_PAID_PRICING_JSON` nas propriedades do Apps Script fiscal, confirme as condições efetivamente aplicáveis à conta, inclusive preço máximo por tentativa, franquia mínima, gastos anteriores e se a conta é usada exclusivamente por este controle. Não usar preços estimados. A franquia pública da Infosimples pode superar o orçamento; uma condição contratual específica precisa ser comprovada antes de habilitá-la.

O JSON tem chaves de provedor `infosimples` e/ou `serpro`, cada uma com `verifiedMonth` (`AAAA-MM`), `exclusiveAccountUse` (`true` somente se comprovado), `monthlyFixedCents`, `monthlyExistingSpendCents` e `servicePricesCents`. Os valores são inteiros em centavos; em Infosimples a chave do serviço é o caminho configurado no catálogo, e no SERPRO é `cnd`. A configuração exige verificação em cada mês e omitir um serviço o mantém bloqueado. Habilitar `NFE_CND_RENEWAL_AUTHORIZED=true` somente após a implantação do controle.

O ledger `CND_PAID_BUDGET_LEDGER_V1` registra reservas conservadoras por mês, inclusive custos fixos e gastos preexistentes declarados. Cada tentativa reserva seu preço máximo antes da chamada. Reservas não são liberadas em falhas ou respostas não faturadas; reconciliações de cobrança e alterações do ledger exigem evidência documental e controle operacional. Não apagar ou zerar o ledger para contornar o limite.
