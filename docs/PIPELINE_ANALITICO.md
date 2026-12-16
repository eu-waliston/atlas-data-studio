# Pipeline analítico do Atlas

## Arquitetura

- PostgreSQL mantém identidade, workspace, RBAC, catálogo, versões, auditoria e filas persistidas.
- SeaweedFS armazena arquivos brutos e artefatos Parquet em bucket privado.
- DuckDB executa operações analíticas sobre arquivos Parquet sem carregar o dataset inteiro na aplicação Node.
- Um worker Python executa materialização, transformação, exportação e benchmark. A API Express valida identidade/permissões, agenda jobs e encaminha consultas.
- O JSONB existente em `dataset_rows` continua sendo compatibilidade e fonte de recuperação nesta fase. A retirada dessa cópia exige uma migração independente com política de backup e restauração.

## Modelo de objetos

```text
raw/<workspace>/<dataset>/<upload>.csv
datasets/<dataset>/versions/<version>/data.parquet
exports/<workspace>/<job>.csv
```

Cada versão materializada possui um registro em `dataset_assets` com objeto, número de linhas, bytes e SHA-256. O bucket não é público; todos os downloads passam pela API autenticada.

## Jobs

A tabela `analytics_jobs` mantém os estados `queued`, `processing`, `completed` e `failed`. O worker reclama os jobs com `FOR UPDATE SKIP LOCKED` e só permite três tentativas. Os tipos são:

- `materialize`: converte os registros de uma versão em Parquet ZSTD e envia o CSV bruto quando existe.
- `transform`: aplica `rename`, `drop`, `trim` e `fill`, persiste nova versão e mantém a anterior.
- `export`: cria CSV em background e persiste no SeaweedFS; o endpoint de download autentica o usuário e transmite o objeto.
- `benchmark`: gera tabelas sintéticas com 100k, 500k, 1M e 2M linhas, mede tempo, throughput, bytes Parquet e pico observado de RSS.

## Endpoints

- `POST /api/v1/datasets/:datasetId/jobs` cria transformação/exportação.
- `GET /api/v1/jobs/:jobId` consulta estado e resultado.
- `GET /api/v1/jobs/:jobId/download` transmite exportação concluída.
- `POST /api/v1/benchmarks` agenda benchmark (owner/admin).
- Consultas existentes `POST /api/v1/queries/aggregate` e `/correlation` delegam para DuckDB quando a versão está materializada; versões antigas permanecem no caminho JSONB de compatibilidade.

## Operação local

```bash
docker compose up --build
```

URLs locais: app `http://localhost:5174`, API `http://localhost:4000/health`, SeaweedFS Console `http://localhost:9001` (API S3 em 9000). O serviço analítico não publica uma porta no host. Use as credenciais locais apenas em desenvolvimento.

Atualizações normais preservam dados:

```bash
docker compose down
docker compose up --build -d
```

**Não use `docker compose down -v`** em um ambiente com dados que deseja manter.

## Limites e segurança

- Upload CSV/TXT mantém o teto atual de 512 MB e 2 milhões de registros.
- O benchmark é sintético e os resultados dependem dos recursos do host. Não representa SLA nem garantia de capacidade em produção.
- A chave entre API e engine é exigida em todos os endpoints internos; em produção não há chave padrão.
- O engine não é publicado externamente. A API faz a ponte após autenticação e verificação do papel do membro no workspace.
- Rotacione credenciais SeaweedFS e chave interna; configure TLS, backups do Postgres e SeaweedFS, lifecycle/retention e monitoramento antes de produção.
- O caminho de compatibilidade JSONB permanece ativo, então não há ganho de storage completo ainda. O benefício medido nesta fase é engine Parquet/columnar para consulta e processamento.
