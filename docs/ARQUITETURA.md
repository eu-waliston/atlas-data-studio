# Arquitetura do Atlas Data Studio

## Visão geral

A versão inicial usa um monólito modular Express com PostgreSQL. O objetivo é reduzir o custo operacional do MVP mantendo fronteiras claras para que ingestão, processamento analítico e inferência possam ser separados quando necessário.

```text
Browser (React + Vite)
        │ HTTP / cookie HttpOnly
        ▼
Express API (Node + TypeScript)
  ├── Auth / RBAC / Workspaces
  ├── Dataset Catalog / Ingestion
  ├── Profiling / Transformation
  ├── Analytics Query Service
  ├── Dashboard Service
  └── Audit Service
        │ SQL parameterizado
        ▼
PostgreSQL
  ├── users / organizations / workspaces
  ├── workspace_members
  ├── datasets / dataset_versions / dataset_rows (JSONB)
  ├── dashboards
  └── audit_events
```

## Decisões

1. **Monólito modular:** entrega mais rápida e transações simples. Serviços independentes devem surgir por gargalo medido, não por preferência estética.
2. **JSONB para linhas tabulares no MVP, com revisões imutáveis:** evita criar tabela física por upload e permite schema flexível. Cada transformação cria uma revisão nova e preserva o conjunto anterior. A consulta é limitada a datasets de até 50 mil registros na configuração inicial.
3. **Consultas agregadas controladas:** o usuário escolhe dimensão, métrica e operação. SQL arbitrário não é executado pela API, pois exigiria sandbox, parsing, role read-only e isolamento adicional.
4. **Cookie HttpOnly:** reduz exposição direta do token a JavaScript. Em produção, exigir HTTPS e revisar a política CSRF conforme domínio e topologia.
5. **RBAC no backend:** a interface oculta ações sem permissão, mas a autorização é novamente verificada na API.
6. **Dashboards persistem definições:** cada widget guarda fonte e configuração analítica; os resultados são recalculados ao abrir.

## Evolução de escala

- Armazenar o arquivo bruto em object storage e guardar apenas metadados/partições no PostgreSQL.
- Ingestão e transformações através de jobs assíncronos, fila, retry e chaves de idempotência.
- DuckDB para análises locais/embarcadas ou warehouse/lakehouse para maior concorrência e volume.
- SQL isolado por conexão/role somente leitura, limite de tempo, limite de linhas, cancelamento e autorização de datasets.
- Workers Python em containers efêmeros para notebooks e ML.
- OpenTelemetry em API, workers, filas e consultas.
