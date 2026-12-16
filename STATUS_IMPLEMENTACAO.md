# Status da implementação — Atlas Data Studio

## Entrega atual

Esta versão entrega um MVP de analytics tabular com fluxo operacional de ponta a ponta. Não deve ser tratada como uma plataforma enterprise pronta para produção nem como implementação de todos os módulos avançados da proposta conceitual.

## Implementado

- Cadastro, login e logout com sessão em cookie HTTP-only.
- Criação inicial de organização/workspace e gerenciamento de membros com papéis owner, admin, analyst e viewer.
- API REST versionada e validação de payloads.
- Importação de CSV, XLS e XLSX com limites configuráveis.
- Catálogo, prévia paginada, perfil de qualidade e estatísticas descritivas.
- Transformações básicas: renomear, remover, aparar espaços e preencher nulos.
- Versionamento imutável de datasets e restauração de versões anteriores.
- Consultas agregadas controladas, filtros e correlação de Pearson.
- Dashboards persistidos com gráficos e atualização das consultas ao abrir.
- Exportação CSV com mitigação básica de formula injection.
- Auditoria de operações relevantes e visão geral do workspace.
- Frontend responsivo com navegação por módulos.
- Docker Compose para ambiente local com PostgreSQL.

## Ainda não implementado

- Conectores a bancos externos, APIs e provedores de armazenamento.
- Ingestão incremental/agendada com workers e fila durável.
- Object storage/lakehouse e processamento distribuído.
- SQL arbitrário read-only isolado e notebooks efêmeros.
- Camada semântica completa de métricas, catálogo corporativo e linhagem ponta a ponta.
- Alertas, relatórios agendados e envio por e-mail.
- Treinamento e registro de modelos ML, inferência e monitoramento de drift.
- Assistente generativo com consultas rastreáveis.
- SSO, MFA, gestão completa de consentimento/retensão e fluxos LGPD específicos.
- Testes abrangentes de integração, autorização multi-tenant e segurança ofensiva.

## Verificações realizadas neste ambiente

- Transpilação sintática de 28 arquivos TypeScript/TSX: sem diagnósticos de sintaxe.
- Testes unitários das funções de normalização, coerção, inferência e perfilamento executados com Node.js: 4 testes aprovados.
- Manifestos JSON e arquivo Compose sujeitos a validação estrutural local.

## Verificações não realizadas

Não foi possível instalar dependências do npm nem executar `npm run build` ou subir o Docker Compose neste ambiente: o acesso ao registro npm falhou por resolução DNS e o binário Docker não está disponível. Portanto, compilação integrada, migrações contra PostgreSQL e testes end-to-end ainda precisam ser executados em uma máquina com rede e Docker/Node disponíveis.

## Primeiro comando após extrair

```bash
docker compose up --build
```

Depois, abra `http://localhost:5173`, crie a primeira conta e importe `samples/vendas_demo.csv`.
