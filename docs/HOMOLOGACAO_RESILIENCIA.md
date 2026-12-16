# Atlas Data Studio — plano de homologação, DR e release

Este runbook deve ser executado em homologação isolada, com dados sintéticos e autorização de mudança. Os valores de RPO/RTO abaixo são objetivos iniciais sugeridos, não SLAs comprovados.

## Objetivos de recuperação propostos

| Serviço/dado | Objetivo inicial | Como demonstrar |
|---|---:|---|
| PostgreSQL / metadados | RPO ≤ 15 min | backups frequentes + WAL/PITR gerenciado e restore cronometrado |
| Object Storage | RPO ≤ 15 min como meta | versioning, CRR, replication metrics e atraso de replicação monitorado |
| Aplicação completa | RTO ≤ 4 h | imagem imutável, secrets, restore DB, DR bucket, DNS/ingress e smoke E2E |
| Uploads pendentes | RPO ≤ 15 min | snapshot do volume de staging no backup criptografado |

O perfil de produção espera PostgreSQL gerenciado externo; o container Postgres incluído só roda com `--profile local-db` para homologação. Para garantir RPO de 15 minutos, configure backup contínuo/WAL archiving ou PostgreSQL gerenciado com PITR; o script de dump sozinho não entrega esse RPO.

## TLS e exposição

1. Publique o frontend Nginx somente em loopback/segmento privado.
2. Use deploy/Caddyfile.example ou ingress equivalente para TLS automático, renovação e encaminhamento.
3. Defina ATLAS_FRONTEND_ORIGIN com a origem HTTPS exata e mantenha COOKIE_SECURE=true.
4. Configure PostgreSQL TLS com ATLAS_DATABASE_SSL=true quando o endpoint apresentar certificado confiável.
5. Valide TLS 1.2/1.3, cadeia de certificados, expiração, HSTS, headers, CORS e cookies em um scanner externo. Não aceite certificado expirado ou hostname divergente.

## Object Storage / DR regional

1. Crie primary e DR bucket com infra/aws-storage; mantenha versioning ativo em ambos.
2. Aplique o plano Terraform revisado por outro operador. Use um IAM Role com privilégio mínimo em vez de credenciais de conta.
3. Ative alarmes para atraso/falha de replicação e retenção de versões; configure backup de estado Terraform fora do repositório.
4. Para ensaio de DR, pare novas escritas, confira o estado de replicação, altere ATLAS_S3_BUCKET e ATLAS_S3_REGION para os outputs DR e reinicie engine/workers/API.
5. Execute health, ingestão sintética, aggregate, transform, export e download. Registre o último objeto replicado, perda observada, tempo de failover e de retorno.
6. Retorne ao primary com plano explícito de reconciliação. CRR é assíncrona; não assuma que o objeto imediatamente anterior ao incidente já foi replicado.

## Testes de filas, concorrência e falhas

- Rode k6 run tests/load/atlas.js com conta dedicada de teste (MFA desativada somente para essa conta) e aumente VUs gradualmente.
- Exercite pelo menos dois transforms simultâneos do mesmo sourceVersion. Um deve confirmar; o outro deve falhar com conflito/version change, sem sobrescrever linhagem.
- Pare um worker de cada tipo enquanto envia jobs; confirme que a fila acumula e que volta a drenar quando o worker reinicia.
- Reinicie um worker durante um job e valide recuperação por lease, número de tentativas e ausência de duplicidade de versões.
- Indisponibilize o bucket somente em homologação e verifique que health fica degradado, jobs entram em retry/backoff e concluem após restaurar o serviço.
- Verifique jobs failed, object_storage_deletions em estado failed, fila persistente e alertas Prometheus.

## Backup externo e restauração

1. Crie um age recipient para criptografar backups; mantenha a identity privada fora do host e do repositório.
2. Use um IAM Role/usuário dedicado com permissão de escrita somente no prefixo de backup.
3. Execute scripts/backup-production.sh; confirme arquivos criptografados, manifest, checksum e upload no bucket externo.
4. Em ambiente isolado, execute scripts/restore-production.sh <backup-id> com a confirmação destrutiva exigida.
5. Meça RPO/RTO real, valide contagens, checksums, restore, login, acesso multi-tenant, queries e exportações.
6. Repita restauração em cadência definida e guarde evidências.

O backup deste repositório cobre PostgreSQL lógico e volume staging. O Parquet/raw/export no S3 depende de versionamento/replicação e política externa de retenção. Para banco crítico, acrescente WAL/PITR ou serviço PostgreSQL gerenciado.

## Rollback de release

- Publique imagens com tag imutável baseada no commit SHA; não use latest.
- Guarde o SHA da versão anterior, digest das imagens, versão da migration e secrets versionados no secret manager.
- Antes da promoção: backup, smoke tests, aprovação de change owner e janela de rollback.
- Em falha: direcione o ingress para a imagem anterior e reinicie o conjunto compatível de API/workers. Não faça automaticamente down-migration: migrations aditivas são planejadas para compatibilidade, mas schema rollback exige revisão específica.
- Se a versão anterior não for compatível com a migration nova, restaure DB e storage em ambiente isolado, valide e só então faça cutover.
- Registre causa, duração, dados afetados, RPO/RTO medidos e follow-up.

## LGPD e governança operacional

A plataforma oferece exportação de metadados pessoais associados à conta e registro de solicitações de titular. Isso não representa conformidade LGPD certificada. Antes de dados reais:
- Defina controlador, operador, encarregado/DPO, finalidade, base legal e contrato de tratamento.
- Faça inventário de dados pessoais, categorias sensíveis, localização/transferência internacional, subprocessadores e acessos.
- Aprove prazos de retenção por categoria, descarte seguro, backups, logs, auditoria e exceções legais.
- Defina canal e SLA de acesso, correção, portabilidade, oposição e exclusão. Solicitações no Atlas são registradas, mas resolução humana e apagamento de dados em backups/replicas precisam de procedimento formal.
- Avalie necessidade de RIPD/DPIA, plano de incidente, notificação, criptografia, segregação de tenants e processo de acesso privilegiado.
- Minimize logs: não registrar tokens, cookies, payloads, query strings ou dados brutos.

## Critério de aprovação de homologação

Somente aprove a release quando: CI verde; pentest sem achados críticos/altos não mitigados; teste de carga dentro dos thresholds; cenários de falha/recovery concluídos; restore e failover cronometrados dentro dos objetivos aprovados; TLS/segredos revistos; políticas LGPD e retenção assinadas; rollback praticado.
