# Atlas Data Studio — plano de segurança e pentest

## Estado desta entrega

O repositório passa a ter verificações automatizadas de dependências, análise estática e detecção de segredos. Isso não equivale a um pentest independente. Nenhum teste ofensivo contra produção foi executado por esta alteração.

## CI de segurança

O workflow .github/workflows/security.yml executa:
- CodeQL para JavaScript/TypeScript e Python.
- Gitleaks para segredos acidentalmente versionados.
- Dependency Review em Pull Requests.
- npm audit para dependências de runtime e pip-audit para a engine.

Trate vulnerabilidades HIGH/CRITICAL como bloqueadoras. Atualize dependências, reveja breaking changes e repita os testes funcionais antes de aceitar exceções.

## Escopo mínimo do pentest independente

1. Identidade: login, logout, enumeração de usuários, brute force, MFA TOTP, códigos de recuperação, rotação de segredo, OIDC state/nonce/PKCE e associação de e-mail verificado.
2. Autorização multi-tenant: IDOR/BOLA em workspaces, datasets, dashboards, jobs, exports, quarantine e auditoria; viewer/analyst/admin/owner.
3. Uploads e parsing: CSV com cabeçalhos duplicados, linhas gigantes, record-size, encoding, campos irregulares, spreadsheet formula injection e DoS de parser.
4. Analytics: SQL injection via identificadores/filtros, limites de consulta, recursos DuckDB, acesso a arquivos temporários e cache.
5. Storage: acesso público a buckets, credenciais excessivas, leitura/escrita cross-workspace, replicação, versões, lifecycle e exclusão LGPD.
6. Workers/jobs: replays, leases, retries, flood de filas, benchmark abuse, job status disclosure e exclusão concorrente.
7. Infraestrutura: TLS, cookies Secure/HttpOnly/SameSite, CORS, CSP, headers, network segmentation, imagens, secrets e backups.
8. Privacidade: exportação, retenção, exclusão, logs/auditoria, dados de titulares e isolamento entre clientes.

## Evidências e saída esperada

O relatório deve conter escopo, janela, autorização assinada, ambientes/IPs, metodologia, achados com severidade/CVSS, passos de reprodução seguros, evidências redigidas, impacto, correção, reteste e risco residual.

Não execute scanners agressivos, fuzzing ou exploração em produção sem janela aprovada, backups recentes, monitoramento e autorização do proprietário do ambiente.
