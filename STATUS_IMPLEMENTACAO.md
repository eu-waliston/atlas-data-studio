# Status da implementação — Atlas Data Studio

## Incrementos já implementados

- Autenticação por cookie HTTP-only, workspaces, RBAC, logs de auditoria e sessões.
- Ingestão CSV assíncrona em streaming, agora com duas passagens e inferência baseada no arquivo inteiro.
- Tipos heterogêneos ou valores incompatíveis são preservados em `dataset_quarantine_rows`; registros limpos seguem para analytics. Endpoint protegido expõe a quarentena.
- O perfil de produção usa PostgreSQL gerenciado externo (PITR/WAL deve ser habilitado no serviço) e S3 externo; os containers Postgres/SeaweedFS são apenas os perfis locais `local-db` e `local-storage`.
- Terraform cria buckets primário/DR privados, versionamento, criptografia, CRR, S3 Replication Time Control, métricas e políticas IAM de privilégio mínimo.
- Parquet/ZSTD com checksum SHA-256, cache local por chave+checksum, TTL, limite de bytes e validação de conteúdo.
- DuckDB com limites configuráveis de threads/memória, concorrência limitada e volume dedicado para spill.
- Processos independentes para API analítica, materialização, transformação, exportação, benchmark/manutenção e ingestão CSV.
- Transformação/exportação vinculadas à versão solicitada, lock otimista e jobs com backoff/heartbeat.
- Outbox transacional para excluir arquivos raw, Parquet e exports. Em storage versionado, aguarda confirmação CRR e remove versões/marcadores nos buckets primário e DR.
- MFA TOTP com segredo AES-256-GCM, proteção contra replay e códigos de recuperação aleatórios de 128 bits e uso único.
- SSO OIDC opcional com discovery, state assinado, nonce, PKCE e validação de issuer/audience/JWKS.
- Exportação de metadados pessoais associados à conta e registro de solicitações de titular.
- Prometheus, métricas da API/engine/workers, regras de alerta e dashboard Grafana; Alertmanager com webhook configurado por segredo.
- Verificação de dependências, Gitleaks, CodeQL, Dependency Review e validação Terraform no workflow de segurança.
- Testes E2E positivos de MFA, privacidade, inferência/quarentena, DuckDB, transformação, exportação e exclusão; scripts k6 e concorrência para homologação.
- Backup PostgreSQL/staging criptografado com age, upload externo em S3 e restauração destrutiva protegida por confirmação explícita.
- Runbooks de TLS, DR, RPO/RTO, rollback, pentest e governança LGPD.

## Limitações e tarefas externas

- O Terraform foi escrito e validado no CI, mas ainda precisa ser revisado/aplicado na conta AWS do ambiente. CRR/RTC gera custos e a replicação é assíncrona.
- A limpeza versionada espera todas as versões da chave confirmarem `ReplicationStatus=COMPLETED`. Objetos antigos exigem S3 Batch Replication; caso contrário, a outbox mantém a exclusão pendente/falha em vez de declarar apagamento concluído.
- O S3 DR bucket não substitui replicação/PITR do PostgreSQL. A meta RPO ≤15 min para o banco exige WAL/PITR gerenciado e monitorado.
- Cache é local a cada instância/worker (volume compartilhado no Compose); não é cache distribuído entre regiões. O limite é uma meta operacional e precisa de dimensionamento conforme o tamanho dos datasets.
- Tipos de job já estão separados por processo, mas isolamento/escala horizontal e limites definitivos precisam de benchmark com perfil de hardware real.
- O OIDC precisa ser conectado ao IdP escolhido e validado com tenant/client real; MFA TOTP foi incluída no fluxo local, mas o fluxo corporativo precisa ser testado no provedor real.
- A exportação de privacidade cobre metadados associados à conta, não um inventário legal completo de todos os dados pessoais dentro de datasets e anexos. Solicitações são registradas, mas ainda requerem análise/resolução pelo responsável da plataforma.
- Não foi executado pentest independente, análise TLS externa, S3 failover real, backup/restore em conta de destino, nem medição de RPO/RTO. Os scripts e planos estão preparados para esses ensaios.
- A existência dos controles técnicos não certifica conformidade LGPD. Controlador/operador, base legal, retenção, subprocessadores, transferências, canal de titulares e RIPD dependem de análise formal.

## Validação automatizada

O CI está sendo executado nesta branch com backend/frontend builds, testes Python/TypeScript, Compose de produção, configuração Prometheus/Alertmanager e E2E de produção local com SeaweedFS. O workflow de segurança verifica dependências, segredos, CodeQL e Terraform.

**Não marcar como aprovado antes de todas as execuções da branch terminarem verdes.** Testes de carga e failover com infraestrutura real são passos separados e não podem ser inferidos a partir do CI.

## Estado para go-live

**Ainda não é GO para produção com dados reais.** A branch prepara os mecanismos; o go-live depende de aplicar storage redundante, configurar secrets/IdP/TLS, executar testes de carga/falha/restore, medir RPO/RTO, obter pentest e aprovar governança de privacidade.
