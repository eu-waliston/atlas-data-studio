# Status da implementação — Atlas Data Studio

## Implementado na main

- Autenticação por cookie HTTP-only, workspaces e RBAC.
- API REST, catálogo, prévia, perfil, transformações, dashboards e auditoria.
- Ingestão CSV assíncrona em streaming com fila persistida e worker separado.
- SeaweedFS como Object Storage S3-compatible.
- Materialização Parquet com ZSTD e metadados/checksum.
- Engine DuckDB isolada para agregações, correlação, transformações e exportação assíncrona.
- Jobs analíticos, status consultável e download autenticado de exports.
- Benchmarks sintéticos e CI de build/testes básicos.
- Conversões analíticas estritas: valores incompatíveis deixam de ser convertidos silenciosamente para NULL/true.
- Jobs de transformação/exportação vinculados à versão solicitada e validação otimista de concorrência.
- Retentativas com backoff exponencial, heartbeat de lease e outbox transacional para exclusão de objetos.
- Limites de jobs ativos por workspace, limite de benchmark, rate limiting geral, liveness/readiness e logs JSON.
- Perfil de deploy separado: Compose de produção, imagens runtime não-root, Nginx e configuração via variáveis externas.
- Scripts iniciais de backup/restauração e checklist operacional.

## Limitações ainda conhecidas

- A inferência de colunas no CSV ainda parte das primeiras 1.000 linhas. Valores incompatíveis descobertos depois causam falha visível na materialização; inferência global em duas passagens/quarentena continua pendente.
- PostgreSQL mantém JSONB além do Parquet, duplicando armazenamento.
- Consultas baixam Parquet para disco temporário; cache e consulta remota ainda não estão implementados.
- Tipos de job ainda compartilham um worker analítico; isolamento de workloads é evolução futura.
- SeaweedFS no Compose é single-node. Para produção crítica, use storage S3 compatível redundante/gerenciado.
- O backup de volume precisa ser restaurado em ambiente isolado e testado; ele não oferece replicação ou recuperação em outra região por si só.
- Métricas, alertas, SSO/MFA, pentest, revisão de segurança e políticas LGPD específicas dependem da operação e não são provisionados pelo repositório.
- Testes de carga e cenários E2E abrangentes precisam ser executados em homologação antes de receber dados reais.

## Validação

O CI cobre build/typecheck, testes unitários TypeScript/Python, sintaxe dos Compose files e um teste E2E do perfil de produção que registra usuário, importa CSV, consulta via DuckDB, transforma, exporta e solicita exclusão do dataset. Isso não substitui teste de carga, cenários de falha nem restauração cronometrada em homologação.

## Estado para produção

**O incremento melhora a preparação, mas não concede aprovação automática de go-live.** Siga `docs/PRODUCAO_CHECKLIST.md`. Não exponha banco/Object Storage diretamente nem use dados reais antes de validar segredos, TLS, redundância, backup/restore, alertas, testes integrados e capacidade.
