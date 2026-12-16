# Ponte isolada para arquivo NFS-e nacional

Este projeto Apps Script separado recebe apenas o callback HMAC da engine Node para XML nacional validado. Ele não contém painel, funções clínicas, emissão, PFX ou comunicação com a SEFIN. É necessário separá-lo do projeto fiscal existente: aquele projeto contém operações de painel e diagnósticos que não podem ser expostos anonimamente.

O proprietário deve autorizar as permissões de Drive e Sheets do projeto e configurar a propriedade de script `NFSE_DOCUMENT_CALLBACK_SECRET` com o mesmo valor do secret `NATIONAL_DOCUMENT_CALLBACK_SECRET` do GitHub Actions. A URL da ponte usa o secret separado `NATIONAL_DOCUMENT_CALLBACK_URL`; a configuração legada permanece independente. Os valores não pertencem ao repositório. O callback só deve ser considerado operacional após teste autenticado de ponta a ponta.

O XML arquivado fica `ARCHIVED_PENDING_STATUS`: a resposta E2241 observada no ADN não comprova ausência de eventos, portanto não libera rascunho ou marca a nota como normal. A ponte aceita apenas produção, compara identidade com uma única linha `ISSUED` do ledger nacional e serializa gravações.
