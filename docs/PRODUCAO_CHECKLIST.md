# Atlas Data Studio — preparação para produção

Este incremento adiciona controles de aplicação e um perfil de implantação. Ele **não declara alta disponibilidade nem certifica o sistema para dados regulados**. A promoção exige homologação, backups restaurados em ambiente isolado e decisão operacional explícita.

## 1. Perfil de produção

- O ambiente de desenvolvimento continua em `docker-compose.yml`.
- Use `docker-compose.prod.yml` com um arquivo `.env.production` baseado em `.env.production.example`.
- O único serviço publicado pelo Compose é o Nginx do frontend. Coloque TLS, WAF e domínio em um proxy/ingress externo.
- PostgreSQL e SeaweedFS ficam em uma rede Docker interna e não publicam portas no host.
- O serviço `migrate` executa migrations antes de API e worker.
- O backend e frontend têm imagens de runtime próprias, sem Vite/tsx em produção.
- Segredos precisam vir de um secret manager ou do ambiente de execução; nunca versione `.env.production`.

Gere valores fortes (exemplo): `openssl rand -hex 32`. Codifique caracteres especiais da senha antes de inseri-la em `ATLAS_DATABASE_URL`. Configure `ATLAS_FRONTEND_ORIGIN` com o domínio HTTPS real.

## 2. Integridade e versionamento

- Conversões DuckDB agora falham explicitamente quando um valor não cabe no tipo inferido. Não substituem valores inválidos por NULL nem convertem qualquer string não vazia em booleano verdadeiro.
- Jobs de transformação/exportação gravam a versão de origem solicitada.
- Transformações verificam a versão atual sob lock de linha antes de publicar uma nova versão. Duas transformações concorrentes sobre a mesma versão não sobrescrevem a linhagem uma da outra.
- A inferência original de colunas ainda usa a amostra inicial de até 1.000 linhas. Um valor tardio incompatível agora causa falha visível da materialização, em vez de corrupção silenciosa. A inferência global em duas passagens e uma fila de quarentena são evolução pendente.

## 3. Filas e ciclo de vida de objetos

- Jobs analíticos usam `next_run_at`, backoff exponencial e heartbeat de lease.
- A fila de exclusão de objetos é uma outbox transacional. A exclusão relacional captura chaves brutas, Parquet e exports antes do cascade; o worker exclui os objetos em lotes e tenta novamente em caso de falha.
- Há limites de jobs ativos por workspace e um benchmark ativo por workspace.
- Falhas definitivas da outbox ficam em estado `failed` e precisam gerar alerta operacional. Não limpe essas linhas sem investigação.

## 4. Health, segurança e observabilidade

- `/health` mede liveness da API; `/readyz` verifica PostgreSQL e engine.
- A engine valida PostgreSQL e bucket S3 em `/health`.
- A API registra logs JSON de requisições sem registrar query strings nem payloads.
- A API aplica rate limit geral e um limite adicional na autenticação.
- Configure logs centralizados, alertas para readiness/jobs failed/storage deletions failed, métricas de filas, CPU, RAM, disco e latência. Esses serviços gerenciados não são provisionados por este repositório.

## 5. Backup e recuperação

Faça a operação em janela de manutenção: `sh scripts/backup-production.sh` para criar dump PostgreSQL e snapshot do volume SeaweedFS com writers pausados. Guarde cópias criptografadas fora do host. Para restaurar, use `sh scripts/restore-production.sh <diretório>` em ambiente isolado primeiro.

Este backup de volume é específico da configuração single-node SeaweedFS. Em produção crítica, substitua por storage S3 compatível com redundância, versionamento/replicação e lifecycle gerenciados. Defina RPO/RTO e prove a restauração periodicamente.

## 6. Release checklist (oito frentes)

1. **Production hardening:** imagens separadas, segredos obrigatórios, rede privada, HTTPS no ingress e não-root.
2. **Data integrity:** conversões estritas e falhas explícitas; inferência integral/quarentena ainda pendentes.
3. **Job reliability:** backoff, limite de tentativas, lease heartbeat e versionamento da origem.
4. **Storage lifecycle:** outbox de exclusão e scripts de backup/restore; alertas e orphan sweeper ainda requerem operação.
5. **Analytics performance:** limites de fila e concorrência. Cache Parquet, consulta remota e workers especializados ainda pendentes.
6. **Security & observability:** rate limit, liveness/readiness, logs estruturados; métricas/alertas, MFA/SSO, pentest e revisão externa ainda pendentes.
7. **Integration/load tests:** CI cobre build, testes unitários, readiness do Compose de produção e um fluxo E2E positivo (registro, ingestão CSV, agregação DuckDB, transformação, exportação e solicitação de exclusão). Cenários de falha, concorrência, carga e verificação de restore ainda precisam ser executados antes do go-live.
8. **Release candidate:** homologação com dados sintéticos, backup/restore testado, TLS/WAF, política LGPD, capacity plan, RPO/RTO, runbooks e rollback aprovados.

## Critério de go-live

Não publique dados reais até: (a) testes de integração e carga passarem em homologação; (b) restore validado com tempo medido; (c) storage redundante/externo decidido; (d) segredos/TLS revisados; (e) falhas definitivas e alertas monitorados; (f) capacidade e política de retenção/LGPD aprovadas.
