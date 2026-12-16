import type { Request } from 'express';

export type WorkspaceRole = 'owner' | 'admin' | 'analyst' | 'viewer';
export interface AuthUser { id: string; email: string; fullName: string; }
export interface AuthRequest extends Request { user?: AuthUser; }
export interface DatasetColumn { key: string; label: string; type: 'number' | 'boolean' | 'date' | 'text' | 'mixed'; nullable: boolean; }
