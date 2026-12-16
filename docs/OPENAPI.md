# Contratos REST

Todos os recursos abaixo ficam sob `/api/v1`, exceto `/health`. A autenticação usa o cookie de sessão `atlas_session`.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/health` | Saúde da API e conexão com PostgreSQL |
| POST | `/auth/register` | Criar conta, organização e workspace inicial |
| POST | `/auth/login` | Criar sessão |
| POST | `/auth/logout` | Encerrar sessão |
| GET | `/auth/me` | Identidade da sessão atual |
| GET/POST | `/workspaces` | Listar/criar workspaces |
| GET | `/workspaces/:id/members` | Listar membros (admin/owner) |
| POST | `/workspaces/:id/members` | Adicionar ou alterar papel de membro (admin/owner, com limites de concessão) |
| GET | `/datasets?workspaceId=` | Listar datasets |
| POST | `/datasets/upload` | Importar CSV/XLS/XLSX via multipart |
| GET | `/datasets/:id` | Metadados e prévia da versão atual |
| GET | `/datasets/:id/rows` | Paginação das linhas da versão atual |
| GET | `/datasets/:id/profile` | Qualidade e estatísticas por coluna |
| GET | `/datasets/:id/versions` | Histórico de versões imutáveis |
| POST | `/datasets/:id/versions/:version/restore` | Mudar o ponteiro atual para uma versão existente |
| POST | `/datasets/:id/transform` | Criar uma nova versão com operações de preparação |
| GET | `/datasets/:id/export.csv` | Exportar CSV da versão atual |
| DELETE | `/datasets/:id` | Excluir dataset e histórico (admin/owner) |
| POST | `/queries/aggregate` | Agregação controlada com dimensão, medida e filtros |
| POST | `/queries/correlation` | Matriz de correlação de Pearson |
| GET/POST | `/dashboards` | Listar/criar dashboards |
| GET/PUT/DELETE | `/dashboards/:id` | Ler/atualizar/excluir dashboard |
| GET | `/overview?workspaceId=` | KPIs e atividade recente |
| GET | `/audit?workspaceId=` | Eventos de auditoria (admin/owner) |

## Exemplo: análise agregada

```json
{
  "datasetId": "UUID",
  "groupBy": "regiao",
  "measure": "faturamento",
  "aggregation": "sum",
  "filters": [
    { "column": "canal", "operator": "eq", "value": "Online" }
  ],
  "limit": 30
}
```

## Exemplo: transformação versionada

```json
{
  "operations": [
    { "type": "trim", "column": "cidade" },
    { "type": "fill", "column": "uf", "value": "RS" },
    { "type": "rename", "from": "valor_total", "to": "receita" }
  ]
}
```

A resposta inclui o novo número de versão. O conteúdo anterior não é sobrescrito. A restauração apenas troca `datasets.current_version`, mantendo todo o histórico.

## Exemplo: perfilamento

`GET /datasets/:id/profile` retorna por coluna: tipo inferido, nulidade, valores distintos, completude, amostras e, para números, mínimo, máximo, média, mediana, quartis, desvio padrão e contagem estimada de outliers pelo critério IQR.

## Papéis

- `owner`: controle total do workspace e concessão de papel admin.
- `admin`: administra membros e recursos, sem rebaixar o owner ou conceder novo admin.
- `analyst`: importa e transforma dados, executa análises e publica dashboards.
- `viewer`: consulta dados, análises e dashboards.
