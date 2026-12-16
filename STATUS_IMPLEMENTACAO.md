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

- Conectores externos, ingestão incremental/agendada e processamento distribuído.
- Conectores a bancos externos, APIs e sincronização incremental/agendada.
- SQL arbitrário read-only isolado e notebooks efêmeros.
- Camada semântica completa, catálogo corporativo e linhagem ponta a ponta.
- Alertas, relatórios agendados e envio por e-mail.
- Treinamento/registro de modelos ML, inferência e monitoramento de drift.
- Assistente generativo com consultas rastreáveis.
- SSO, MFA e fluxos LGPD específicos.
- Testes abrangentes de integração, autorização multi-tenant e segurança ofensiva.

## Limitações conhecidas

- O volume `atlas_ingestion_files` é staging temporário; MinIO persiste originais, Parquet e exportações.
- DuckDB usa cópias temporárias locais dos objetos; o diretório temporário precisa de espaço em disco suficiente.
- JSONB continua como caminho de compatibilidade; versões transformadas podem existir somente em Parquet.
- CSV/TXT assíncrono gera objeto original e Parquet no MinIO, com fila PostgreSQL e worker de ingestão.
- Jobs de transformação/exportação usam fila separada, lease renovável, progresso, tentativas limitadas e download autenticado.
- Agregações e correlações usam DuckDB sobre Parquet quando disponível; datasets legados usam JSONB.
- A inferência de tipos é baseada nas primeiras 1.000 linhas do CSV.
- Perfilamento, agregações e correlação usam no máximo as primeiras 50 mil linhas.
- A interface encaminha transformações e exportações acima de 50 mil linhas para jobs DuckDB/Parquet quando a versão possui Parquet.
- XLS/XLSX seguem sendo parseados no processo da API e continuam sujeitos aos limites síncronos.

## Validação

A execução integrada depende do workflow de CI do GitHub e do ambiente Docker do desenvolvedor. Não foi possível executar build integrado, migração contra PostgreSQL real ou benchmark de milhões de linhas neste ambiente de edição; os resultados da Action devem ser consultados antes de considerar o incremento validado.

## Próximo marco

Executar teste integrado real com MinIO/PostgreSQL, validar importação, agregação, transformação versionada e exportação autenticada; depois registrar benchmark ponta a ponta com datasets de 100 mil, 500 mil, 1 milhão e 2 milhões de linhas. Conectores externos, agendamento e processamento distribuído ficam para a fase seguinte.

## Validação desta evolução

O CI verifica build e testes unitários; o benchmark e o teste integrado MinIO/PostgreSQL devem ser executados em Docker antes de habilitar datasets grandes em produção. Limites de memória e threads não garantem capacidade em qualquer hardware.
