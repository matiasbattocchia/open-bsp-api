export const STORAGE_AUTH_URL = (
  process.env.NEXT_PUBLIC_STORAGE_AUTH_URL || 'https://storage.subhanh.com'
).replace(/\/+$/, '');

export async function apiRequest<T = any>(
  endpoint: string,
  options: RequestInit = {}
): Promise<{ data?: T; error?: string }> {
  try {
    const isExternal = /^https?:\/\//i.test(endpoint);
    const token = typeof window !== 'undefined' ? window.localStorage.getItem('token') : null;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(options.headers as Record<string, string> | undefined),
    };
    if (token && !headers.Authorization && !headers.authorization) {
      headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(endpoint, {
      ...options,
      signal: options.signal ?? (typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(15000) : undefined),
      headers,
      credentials: isExternal ? 'omit' : 'include',
    });

    const body = await res.json().catch(() => ({}));

    if (!res.ok) {
      return { data: body, error: body.error || body.message || `Request failed (${res.status})` };
    }

    return { data: body };
  } catch (err: unknown) {
    return { error: err instanceof Error ? err.message : 'Network request failed' };
  }
}
