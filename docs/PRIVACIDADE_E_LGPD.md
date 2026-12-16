# Privacidade e LGPD — controles e responsabilidades

## Controles técnicos disponíveis

- Acesso a datasets por papéis no workspace.
- Eventos de auditoria e eventos de segurança.
- Exportação de metadados pessoais associados à conta.
- Registro de solicitações de acesso, retificação, exclusão, portabilidade e oposição.
- MFA por TOTP com segredo cifrado e códigos de recuperação de uso único.
- Identidade federada OIDC opcional.

## Limitações importantes

- Solicitações de titulares são registradas; não há workflow completo de análise, aprovação, resposta, SLA ou exclusão coordenada de todos os backups e réplicas.
- A exportação atual não é um inventário legal completo de todo conteúdo que possa ser dado pessoal nos datasets.
- A aplicação não decide base legal, finalidade, prazos, controlador/operador, necessidade de RIPD nem obrigações contratuais.
- Logs, backups, S3 versions, replicação e retenção precisam de configuração operacional adicional.
- Não declarar compliance LGPD certificada somente porque existe endpoint de exportação ou exclusão.

## Antes de tratar dados pessoais reais

Designar controlador e operador, documentar finalidades e base legal, mapear subprocessadores e transferências, publicar aviso de privacidade, definir retenção e legal hold, instituir canal/SLA de titulares, definir processo de incidentes e testar exclusão coordenada em primary/DR/backups. Obter revisão do jurídico/encarregado de proteção de dados.
