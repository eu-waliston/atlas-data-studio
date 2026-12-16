# Arquitetura do Atlas Data Studio

## Visão geral

O Atlas mantém um monólito modular para a API e separa a ingestão CSV em um worker. O PostgreSQL também funciona como fila durável nesta etapa, com aquisição concorrente usando `FOR UPDATE SKIP LOCKED`.

```text
Browser (React + Vite)
        │ HTTP / cookie HttpOnly
        ▼
Express API (Node + TypeScript)
  ├── Auth / RBAC / Workspaces
  ├── Dataset Catalog / XLSX sync ingestion
  ├── CSV ingestion API ───────┐
  ├── Analytics / Dashboards   │
  └── Audit                    │
        │                      ▼
        ▼              Shared upload volume
PostgreSQL              (temporary CSV/TXT)
  ├── users / orgs              │
  ├── datasets / versions       ▼
  ├── dataset_rows       Ingestion Worker
  ├── ingestion_jobs      ├── streaming CSV parser
  ├── dashboards          ├── batch inserts
  └── audit_events        └── retry via expiring lease
```

## Decisões

1. **Monólito modular:** entrega mais rápida e transações simples. Serviços independentes devem surgir por gargalo medido, não por preferência estética.
2. **JSONB no MVP:** linhas tabulares ficam em `dataset_rows`, com versões imutáveis. A ingestão assíncrona grava em lotes e mantém o limite configurável de linhas.
3. **Fila PostgreSQL:** `ingestion_jobs` registra estado, tentativas, progresso e lease. O worker reivindica um job de cada vez usando `FOR UPDATE SKIP LOCKED`; um lease expirado permite recuperação após reinício.
4. **Staging compartilhado:** o upload usa armazenamento em disco, não memória, e API/worker compartilham o volume `atlas_ingestion_files`. Esse desenho é local e inicial; múltiplas réplicas de worker em hosts diferentes exigirão object storage.
5. **Amostras explícitas:** perfilamento, correlação e agregações ainda operam sobre até 50 mil linhas. Transformações e exportação síncronas recusam datasets maiores para proteger a API.
6. **Consultas agregadas controladas:** SQL arbitrário não é executado pela API. Uma futura camada SQL deverá usar role read-only, sandbox, timeout e limite de resultados.
7. **RBAC no backend:** a interface pode ocultar ações, mas a API valida novamente o acesso ao workspace.

## Próxima evolução de escala

- Migrar arquivos brutos do volume local para MinIO/S3.
- Adicionar DuckDB/Parquet como formato analítico e consultas sem carregar JSONB inteiro.
- Implementar exportação e transformações por streaming/jobs.
- Adicionar conectores externos e ingestão incremental/agendada.
- Implementar métricas semânticas e linhagem.
- Instrumentar API, worker, fila e consultas com OpenTelemetry.
