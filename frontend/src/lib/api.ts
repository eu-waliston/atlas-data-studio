import axios from 'axios';

export const api = axios.create({ baseURL: '/api/v1', withCredentials: true, timeout: 30_000 });

api.interceptors.response.use(
  (response) => response,
  (error) => {
    const message = error?.response?.data?.error?.message ?? error?.message ?? 'Não foi possível concluir a operação.';
    return Promise.reject(new Error(message));
  }
);

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = filename; anchor.click();
  URL.revokeObjectURL(url);
}

export function number(value: number | string | null | undefined) {
  return new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 }).format(Number(value ?? 0));
}
export function dateTime(value: string) {
  return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}
