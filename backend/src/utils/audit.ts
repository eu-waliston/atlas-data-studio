import { query } from '../db.js';

export async function audit(input: {
  workspaceId?: string | null; actorId?: string | null; action: string; entityType: string;
  entityId?: string | null; metadata?: Record<string, unknown>; ip?: string;
}) {
  await query(
    `INSERT INTO audit_events (workspace_id, actor_id, action, entity_type, entity_id, metadata, ip_address)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
    [input.workspaceId ?? null, input.actorId ?? null, input.action, input.entityType,
     input.entityId ?? null, JSON.stringify(input.metadata ?? {}), input.ip ?? null]
  );
}
