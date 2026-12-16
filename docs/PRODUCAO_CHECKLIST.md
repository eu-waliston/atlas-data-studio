# Atlas Data Studio — checklist de produção e homologação

Este documento distingue recursos implementados no repositório de atividades que só podem ser aprovadas no ambiente de destino. Não representa certificação de alta disponibilidade, pentest ou conformidade LGPD.

## 1. Deploy e segredos

- Use `docker-compose.prod.yml`; por padrão ele espera PostgreSQL gerenciado com PITR e S3 externo. O PostgreSQL embutido só inicia no perfil `local-db` e SeaweedFS só no perfil `local-storage`, ambos destinados a desenvolvimento/homologação.
- Use um S3 externo com buckets primary/DR provisionados via `infra/aws-storage`.
- Configure os segredos por secret manager, IAM Role ou ambiente protegido. Não versione `.env.production`.
- Coloque Nginx atrás de Caddy/Ingress/WAF TLS; configure domínio, certificados, HSTS e origem HTTPS exata.
- Use `ATLAS_DATABASE_SSL=true` quando o PostgreSQL gerenciado exigir TLS com cadeia confiável.
- Guarde Terraform state em backend remoto criptografado e protegido.

## 2. Integridade e quarentena

- A ingestão CSV percorre o arquivo em duas passagens e infere tipos sobre todas as linhas válidas estruturalmente.
- Valores incompatíveis e linhas com número de campos divergente são preservados na quarentena com a linha e registro bruto.
- A API de quarentena exige papel analyst.
- Validar com datasets representativos, encoding, cabeçalhos duplicados, IDs, datas, números localizados e volumes de milhões de linhas.
- Determinar política formal de retenção e acesso à quarentena; dados nela podem conter dados pessoais/sensíveis.

## 3. S3, CRR, exclusão e custo

- Provisionar buckets primary/DR privados, versioning, AES256, CRR e S3 Replication Time Control.
- Revisar custo de armazenamento duplicado, requests, transferência entre regiões, RTC, versões não atuais e backups.
- Anexar a IAM Role da aplicação somente `application_storage_policy_arn`; backup usa `backup_writer_policy_arn` e prefixo separado.
- Configurar região/endpoint e buckets primary/DR no secret manager.
- Monitorar atraso de replicação e replicação falha.
- A outbox de exclusão espera cada versão primary confirmar CRR e então remove versões/delete markers em primary e DR. Não há confirmação de exclusão enquanto persistirem versões não replicadas.
- Para objetos preexistentes à regra CRR, executar S3 Batch Replication antes de depender da rotina de purga.

## 4. Cache, DuckDB e workers

- Cache Parquet por checksum possui TTL e limite de tamanho; cada nó usa o volume local compartilhado entre API e workers desse nó.
- Configurar `ATLAS_PARQUET_CACHE_MAX_BYTES`, TTL, DuckDB threads/memory e query concurrency conforme CPU/RAM/SSD disponíveis.
- Volume de spill DuckDB precisa de limite/monitoramento de disco no host; não é armazenamento ilimitado.
- Workers de materialização, transformação, exportação, benchmark, manutenção e ingestão são processos separados.
- Executar benchmark com datasets reais/sintéticos de 100k, 500k, 1M e 2M linhas e registrar throughput, p95, RSS, bytes de cache, disco temporário, fila e falhas.

## 5. Segurança, identidade e observabilidade

- MFA TOTP usa segredo cifrado, replay guard e códigos de recuperação one-time. Configure `MFA_ENCRYPTION_KEY` e política de backup/rotação.
- OIDC requer issuer, client ID/secret, redirect URI HTTPS e configuração do IdP. Verificar e-mail verificado, claims, logout/revogação e MFA combinada no tenant.
- Métricas Prometheus API/engine/workers e dashboards Grafana; Alertmanager precisa de webhook real em secret manager.
- Manter métricas e dashboards acessíveis somente na rede de operações.
- CI executa CodeQL, Gitleaks, Dependency Review, npm audit, pip-audit e terraform validate. HIGH/CRITICAL não mitigados bloqueiam release.
- Contratar pentest independente com autorização, escopo, janela, evidências e reteste. `docs/SECURITY_TEST_PLAN.md` define o escopo mínimo; nenhum pentest de produção foi executado por esta branch.

## 6. Testes de homologação

- O teste E2E executa criação de usuário, MFA, recovery code, exportação de privacidade, importação, inferência global, quarentena, agregação DuckDB, transformação, exportação e exclusão.
- `tests/load/atlas.js`: tráfego autenticado/leituras.
- `tests/load/analytics.js`: concorrência de agregação/correlação em dataset sintético preparado.
- `scripts/homologation-concurrency.mjs`: duas transformações concorrentes na mesma versão; uma deve vencer, a outra falhar por conflito de versão.
- Indisponibilizar worker, Postgres e S3 apenas em homologação e verificar retry, backoff, lease recovery, readiness e alertas.
- Fazer failover para bucket DR e medir perda/tempo real; CRR é assíncrona e não garante RPO zero.
- Restaurar backup num ambiente isolado, medir duração, validar metadados/datasets/exports e guardar evidências.

## 7. Backup, RPO/RTO e rollback

- O backup externo usa pg_dump lógico e staging, criptografa com age e envia para o bucket DR. Mantenha a chave privada age fora do host/repositório.
- Parquet/raw/export permanecem no S3 primary/DR por versioning/CRR, sujeitos à política de retenção.
- O dump lógico periódico, sozinho, **não** garante RPO de 15 minutos. Configure PostgreSQL gerenciado com PITR/WAL archiving e monitore o atraso do último WAL arquivado.
- Objetivos propostos para o ensaio (não SLA): RPO ≤15 min para DB/storage, RTO ≤4h para aplicação. Registrar medições reais e aprovar formalmente antes de assumir compromissos.
- Praticar restore e rollback; usar imagem por commit SHA, plano de migração compatível e change approval. Não aplicar down-migration automaticamente.

## 8. LGPD

- Obter aprovação do controlador/operador e encarregado/DPO para finalidade, base legal, inventário, retenção, subprocessadores, transferências e canal/SLA de titulares.
- As rotas atuais registram solicitações e exportam metadados da conta; não resolvem automaticamente pedidos nem exportam integralmente conteúdo empresarial/datasets.
- Definir procedimento humano para acesso, retificação, exclusão, portabilidade e oposição; cobrir primary, DR, versões, backups e logs.
- Avaliar RIPD, plano de incidentes, minimização de dados, segregação multi-tenant e acesso privilegiado.
- Não alegar “compliance LGPD” antes da revisão jurídica/operacional.

## Critério de aprovação

Só autorizar dados reais depois de CI verde, infraestrutura primary/DR aplicada, secrets/TLS/IdP configurados, pentest independente e reteste concluídos, load/failure/restore/DR exercises aprovados, RPO/RTO medidos, políticas de retenção/LGPD assinadas e rollback praticado.
