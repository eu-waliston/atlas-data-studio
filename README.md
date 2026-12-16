# Atlas Data Studio

**Do dado bruto à decisão confiável.**

Atlas Data Studio é uma plataforma web modular de análise de dados. Esta entrega implementa o MVP operacional descrito na proposta: autenticação, workspaces, controle de acesso, ingestão CSV/XLSX, perfilamento de qualidade, transformações, agregações visuais, dashboards e auditoria.

## Stack

- **Frontend:** React 19, TypeScript, Vite 8, React Router, Recharts 3 e Lucide.
- **API:** Node.js 22, Express, TypeScript, Zod, Multer.
- **Persistência:** PostgreSQL 17 com dados tabulares em JSONB.
- **Infra local:** Docker Compose.

## O que já funciona

| Área | Entrega |
|---|---|
| Identidade | Cadastro, login, logout e sessão em cookie HTTP-only |
| Workspace | Criação inicial automática, troca de workspace e membership |
| RBAC | Papéis owner, admin, analyst e viewer aplicados na API |
| Ingestão | CSV, XLS e XLSX, tamanho máximo configurável e limite de linhas |
| Catálogo | Listagem, preview, metadados, paginação e exclusão de datasets |
| Qualidade | Tipo inferido, valores ausentes, cardinalidade, completude e estatística numérica |
| Preparação | Renomear, remover, aparar espaços e preencher valores ausentes; cada transformação cria uma revisão imutável |
| Análise | Agrupamento, filtros, agregações count/sum/avg/min/max e matriz de correlação de Pearson |
| Visualização | Gráficos de barras, linha, área, pizza, KPI e tabela |
| Dashboards | Salvar visualizações e recalcular os dados ao abrir um dashboard |
| Exportação | Exportar dataset para CSV |
| Governança | Registro de auditoria, histórico de versões e restauração de datasets |

## Requisitos

- Docker Engine e Docker Compose plugin.
- Navegador moderno.

## Executar com Docker

Na raiz do projeto:

```bash
docker compose up --build
```

Acesse:

- Frontend: http://localhost:5174
- API: http://localhost:4000/health
- PostgreSQL: `localhost:5433` (usuário `atlas`, banco `atlas`)

Para testar a jornada, importe `samples/vendas_demo.csv` na tela **Datasets**. O arquivo usa separador `;` e inclui campos categóricos, números e datas.

O primeiro cadastro cria uma organização, um workspace e o papel `owner`. Os dados do banco ficam no volume `atlas_pgdata`.

Para encerrar:

```bash
docker compose down
```

Para apagar também o banco local (ação destrutiva):

```bash
docker compose down -v
```

## Executar sem Docker (desenvolvimento)

1. Crie um PostgreSQL local e configure `backend/.env` usando `backend/.env.example`.
2. API:

```bash
cd backend
npm install
npm run db:migrate
npm test
npm run dev
```

3. Em outro terminal, frontend:

```bash
cd frontend
npm install
npm run dev
```

O Vite encaminha `/api` para `http://localhost:4000` por padrão. O projeto requer Node.js 22.12 ou superior (a imagem Docker usa Node 22).

## API principal

Base URL: `/api/v1`

### Autenticação

- `POST /auth/register` — `{ fullName, email, password }`
- `POST /auth/login` — `{ email, password }`
- `POST /auth/logout`
- `GET /auth/me`

A sessão é guardada em cookie `HttpOnly`, `SameSite=Strict`. Em produção, `COOKIE_SECURE=true` e `JWT_SECRET` com pelo menos 32 caracteres são obrigatórios; a API recusa iniciar com configuração de produção insegura.

### Workspaces

- `GET /workspaces`
- `POST /workspaces` — `{ name }`
- `GET /workspaces/:workspaceId/members`
- `POST /workspaces/:workspaceId/members` — `{ email, role }`

O usuário convidado deve ter conta criada. O convite por e-mail ainda não está integrado.

### Datasets

- `GET /datasets?workspaceId=...`
- `POST /datasets/upload` — multipart com `file`, `workspaceId` e `name` opcional
- `GET /datasets/:datasetId`
- `GET /datasets/:datasetId/rows?page=1&pageSize=25`
- `GET /datasets/:datasetId/profile`
- `GET /datasets/:datasetId/versions` — histórico de versões
- `POST /datasets/:datasetId/versions/:versionNumber/restore` — restaurar uma versão
- `POST /datasets/:datasetId/transform` — cria uma nova versão sem sobrescrever as anteriores
- `GET /datasets/:datasetId/export.csv`
- `DELETE /datasets/:datasetId`

Exemplo de transformação:

```json
{
  "operations": [
    { "type": "trim", "column": "cidade" },
    { "type": "fill", "column": "uf", "value": "RS" },
    { "type": "rename", "from": "valor_total", "to": "receita" }
  ]
}
```

### Consultas analíticas

- `POST /queries/aggregate`

```json
{
  "datasetId": "UUID_DO_DATASET",
  "groupBy": "regiao",
  "measure": "receita",
  "aggregation": "sum",
  "filters": [],
  "limit": 30
}
```

Operações permitidas: `count`, `sum`, `avg`, `min`, `max`. Filtros aceitos: `eq`, `neq`, `contains`, `gt`, `gte`, `lt`, `lte`, `isEmpty`, `notEmpty`.

### Dashboards e governança

- `GET /dashboards?workspaceId=...`
- `POST /dashboards`
- `GET /dashboards/:dashboardId`
- `PUT /dashboards/:dashboardId`
- `DELETE /dashboards/:dashboardId`
- `GET /overview?workspaceId=...`
- `GET /audit?workspaceId=...`

## Modelo de dados

As tabelas centrais são `users`, `organizations`, `workspaces`, `workspace_members`, `datasets`, `dataset_versions`, `dataset_rows`, `dashboards` e `audit_events`. Metadados e configurações usam JSONB; cada versão registra esquema, operações e responsável em `dataset_versions`; os registros ficam em `dataset_rows`, indexados por dataset, versão e posição original. A versão atual é um ponteiro, então restaurar uma versão não apaga o histórico.

## Limites conscientes desta versão

Esta é uma primeira implementação funcional do MVP, não uma plataforma enterprise pronta para dados sensíveis em produção.

- O processamento ocorre na API e os datasets ficam limitados a 50 mil linhas por padrão. Para maior volume, a ingestão deve migrar para jobs assíncronos e armazenamento analítico dedicado. A leitura XLS/XLSX usa o pacote SheetJS 0.20.3 distribuído pelo CDN oficial, pois o pacote `xlsx` ainda listado no npm público está desatualizado.
- O upload aceita CSV/XLS/XLSX. Conectores SQL, APIs externas, object storage e sincronização agendada ainda não estão implementados.
- O laboratório usa agregações controladas via API. SQL arbitrário e notebooks não são expostos, evitando executar código ou consultas sem isolamento adequado.
- Não há ainda engine de métricas semânticas completa, linhagem de ponta a ponta, agendamentos, alertas ou envio de relatórios.
- ML, previsão e IA generativa não estão habilitados nesta versão. Devem entrar após avaliações, rastreabilidade e isolamento próprios.
- O RBAC está implementado no backend para os recursos principais. A suíte automatizada atual cobre funções de perfilamento e normalização; testes de autorização e integração ainda precisam ser ampliados.
- O banco de desenvolvimento do Compose usa credenciais locais de demonstração. Troque senhas e segredo JWT antes de qualquer deploy público.

## Próximos incrementos recomendados

1. Testes automatizados (unitários, integração e autorização por workspace) e CI.
2. Jobs assíncronos com fila, object storage e reprocessamento idempotente.
3. Camada SQL read-only isolada e notebooks em containers efêmeros.
4. Métricas semânticas completas e linhagem de ponta a ponta.
5. Alertas, relatórios agendados, conectores externos e observabilidade OpenTelemetry.
6. Laboratório de ML com tracking de experimentos e IA assistiva com proveniência.

## Segurança antes de produção

O parser de planilhas é instalado a partir do tarball oficial SheetJS 0.20.3, não da tag pública `xlsx@0.18.5`, que está desatualizada. A origem e a recomendação de instalação estão documentadas pelo próprio projeto SheetJS.


- Use HTTPS, segredos fora do repositório e `COOKIE_SECURE=true`.
- Configure backup com restauração testada, retenção e política de descarte.
- Use usuário PostgreSQL de aplicação com privilégios mínimos, não superusuário.
- Implemente MFA, proteção CSRF conforme o desenho de domínio, testes de isolamento multi-tenant e rate limits por endpoint.
- Revise LGPD, classificação dos dados, mascaramento e autorização de exportação conforme o contexto da organização.
- Faça revisão de dependências, SAST/DAST, logs sem dados sensíveis e limites de custo.

---

**Atlas Data Studio · MVP 1.0.0 · Dezembro de 2026**


## Ingestão assíncrona de CSV

Arquivos CSV/TXT agora usam uma fila persistida no PostgreSQL e um worker separado. A API grava o upload em um volume compartilhado; o worker lê o arquivo em streaming e persiste os registros em lotes, sem carregar o dataset inteiro na memória.

- Limite padrão do fluxo assíncrono: 512 MB e 2 milhões de linhas.
- Configurações: `MAX_ASYNC_UPLOAD_MB`, `MAX_ASYNC_DATASET_ROWS` e `UPLOAD_DIR`.
- O worker recupera jobs com lease expirado e reinicia a leitura do arquivo original.
- O frontend consulta o estado do job e mostra as linhas já processadas.
- XLS/XLSX continuam no fluxo síncrono legado, com os limites `MAX_UPLOAD_MB` e `MAX_DATASET_ROWS`.

### Endpoints de ingestão

- `POST /api/v1/ingestion/jobs` — multipart com `file` (CSV/TXT), `workspaceId` e `name` opcional. Retorna HTTP 202 e o identificador do job.
- `GET /api/v1/ingestion/jobs/:jobId` — consulta o status, contagem processada e eventual mensagem de erro. Exige acesso ao workspace.

Estados possíveis: `queued`, `processing`, `completed` e `failed`.

### Limites atuais do processamento analítico

A ingestão maior não significa que todas as operações posteriores já sejam ilimitadas. O perfil de qualidade e as agregações usam as primeiras 50 mil linhas como amostra; transformações e exportação síncronas também ficam limitadas a 50 mil linhas para evitar consumo excessivo de memória. Exportação e transformação em streaming, object storage e DuckDB ainda são próximos incrementos.

O arquivo bruto fica temporariamente em um volume Docker compartilhado entre API e worker. Esse volume é staging local, não substitui um object storage S3-compatible, como SeaweedFS ou AWS S3.


## Camada analítica Parquet + DuckDB

A evolução de processamento adiciona SeaweedFS como object storage S3-compatible e um serviço Python isolado com DuckDB. O PostgreSQL continua responsável por identidade, workspaces, permissões, versões e fila de jobs. `dataset_rows` permanece como compatibilidade e fonte de recuperação; consultas analíticas passam a usar Parquet quando o ativo da versão estiver materializado.

### Serviços locais

- SeaweedFS S3 API: `http://localhost:8333`
- Bucket padrão: `atlas-data` (privado)
- Engine interno: `http://engine:8080` na rede Docker, não publicado no host
- PostgreSQL: `localhost:5433`
- Frontend: `http://localhost:5174`

Suba a stack com:

```bash
docker compose up --build
```

Não use `docker compose down -v` para uma atualização normal: isso remove os volumes do PostgreSQL e do object storage. As credenciais padrão são somente para desenvolvimento local; troque-as antes de qualquer ambiente compartilhado.

### Pipeline de dados

1. O worker de ingestão persiste as linhas como antes e enfileira a materialização da versão.
2. O engine lê as linhas em lotes, constrói um arquivo Parquet comprimido com ZSTD e envia o Parquet e, quando disponível, o CSV bruto para o object storage.
3. `dataset_assets` relaciona dataset/versão aos objetos e registra tamanho e SHA-256.
4. As rotas de agregação e correlação usam DuckDB sobre Parquet quando o ativo está pronto. Datasets antigos são materializados sob demanda.
5. Transformações grandes e exportações CSV são jobs persistidos em `analytics_jobs`. A API retorna `202`, e `GET /api/v1/jobs/:jobId` acompanha o estado. Exportações concluídas podem ser baixadas em `GET /api/v1/jobs/:jobId/download`.
6. `POST /api/v1/benchmarks` cria uma execução sintética com 100 mil, 500 mil, 1 milhão e 2 milhões de linhas. Resultados incluem tempo, linhas/s, tamanho Parquet, grupos e pico de RSS observado.

### Endpoints adicionados

- `POST /api/v1/datasets/:datasetId/jobs` — `{ "type": "export", "format": "csv" }` ou `{ "type": "transform", "operations": [...] }`.
- `GET /api/v1/jobs/:jobId` — status, erro e resultado do job.
- `GET /api/v1/jobs/:jobId/download` — download de exportação CSV concluída.
- `POST /api/v1/benchmarks` — `{ "workspaceId": "UUID" }`, disponível para admin/owner.
- `GET /health` no serviço interno do engine — saúde de PostgreSQL e object storage.

As operações de transformação continuam sendo `rename`, `drop`, `trim` e `fill`, com no máximo 20 operações por job. A versão anterior é mantida. A exportação é gerada em background e armazenada no bucket privado.

### Migração e compatibilidade

A migration `004_analytics_storage.sql` é aditiva. Nenhum volume ou tabela existente é removido. Datasets importados antes da nova camada recebem materialização sob demanda ao solicitar transformação/exportação; agregações permanecem no caminho legado até o Parquet ficar pronto. Ingestões CSV/TXT novas já enfileiram a materialização após a importação.

O benchmark é sintético e mede a execução no host que roda Docker. Ele não comprova capacidade de produção nem substitui testes com dados reais e concorrência representativa. O pipeline ainda mantém a cópia JSONB no PostgreSQL; uma futura etapa deve avaliar retenção/arquivamento dessa cópia com política de backup e recuperação já validada.
