# Status da implementação — Atlas Data Studio

## Entrega atual

MVP funcional de analytics tabular, com autenticação, workspaces, governança básica, dashboards e ingestão CSV assíncrona. Ainda não é uma plataforma enterprise pronta para produção.

## Implementado

- Cadastro, login e logout com sessão em cookie HTTP-only.
- Organizações/workspaces e membros com papéis owner, admin, analyst e viewer.
- API REST versionada, validação de payloads e autorização por workspace.
- Importação CSV/TXT por fila persistida no PostgreSQL e worker separado.
- Parser CSV em streaming, staging em disco compartilhado e gravação de linhas em lotes.
- Acompanhamento de jobs com estados queued, processing, completed e failed.
- Recuperação de jobs com lease expirado e remoção do arquivo temporário ao concluir/falhar.
- Limite configurável do fluxo CSV/TXT (padrão: 512 MB e 2 milhões de linhas).
- Importação XLS/XLSX pelo fluxo síncrono legado.
- Catálogo, prévia paginada, perfil de qualidade e estatísticas descritivas.
- Perfil de qualidade e análises limitados a uma amostra de até 50 mil linhas.
- Transformações básicas e versionamento imutável para datasets de até 50 mil linhas.
- Consultas agregadas controladas, filtros e correlação de Pearson.
- Dashboards persistidos com gráficos e atualização das consultas ao abrir.
- Exportação CSV para datasets de até 50 mil linhas.
- Auditoria de operações relevantes e visão geral do workspace.
- Frontend responsivo com navegação por módulos.
- Docker Compose com PostgreSQL, API, worker e frontend.
- Workflow de CI para build/typecheck e testes do backend/frontend.

## Ainda não implementado

- MinIO/S3 ou outro object storage para arquivos brutos.
- DuckDB/Parquet ou warehouse para armazenamento e consultas analíticas em escala.
- Transformações, perfilamento completo e exportação em streaming.
- Conectores a bancos externos, APIs e sincronização incremental/agendada.
- SQL arbitrário read-only isolado e notebooks efêmeros.
- Camada semântica completa, catálogo corporativo e linhagem ponta a ponta.
- Alertas, relatórios agendados e envio por e-mail.
- Treinamento/registro de modelos ML, inferência e monitoramento de drift.
- Assistente generativo com consultas rastreáveis.
- SSO, MFA e fluxos LGPD específicos.
- Testes abrangentes de integração, autorização multi-tenant e segurança ofensiva.

## Limitações conhecidas

- O volume `atlas_ingestion_files` é staging local compartilhado entre containers; não é object storage.
- CSV/TXT assíncrono usa fila PostgreSQL com um worker por container nesta configuração.
- A inferência de tipos é baseada nas primeiras 1.000 linhas do CSV.
- Perfilamento, agregações e correlação usam no máximo as primeiras 50 mil linhas.
- Transformações e exportação síncronas recusam datasets acima de 50 mil linhas.
- XLS/XLSX seguem sendo parseados no processo da API e continuam sujeitos aos limites síncronos.

## Validação

A execução integrada depende do workflow de CI do GitHub e do ambiente Docker do desenvolvedor. Não foi possível executar build integrado, migração contra PostgreSQL real ou benchmark de milhões de linhas neste ambiente de edição; os resultados da Action devem ser consultados antes de considerar o incremento validado.

## Próximo marco

Migrar o staging local para MinIO, converter ingestões finalizadas para Parquet e executar perfilamento/consultas via DuckDB. Depois disso, implementar transformação e exportação em jobs, e realizar benchmark com datasets de 100 mil, 500 mil, 1 milhão e 2 milhões de linhas.
