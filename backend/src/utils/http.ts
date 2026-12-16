import type { Response } from 'express';

export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = 'REQUEST_ERROR') {
    super(message); this.status = status; this.code = code;
  }
}

export function fail(res: Response, status: number, message: string, code = 'REQUEST_ERROR') {
  return res.status(status).json({ error: { message, code } });
}

export function asyncRoute(fn: (req: any, res: any, next: any) => Promise<unknown>) {
  return (req: any, res: any, next: any) => Promise.resolve(fn(req, res, next)).catch(next);
}
