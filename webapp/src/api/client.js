export class ApiError extends Error {
  constructor(status, message, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

export async function apiRequest(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    responseType = 'json',
    cache = 'no-store',
    signal,
    onUnauthorized,
    onForbidden,
  } = options;

  const init = {
    method,
    credentials: 'include',
    cache,
    headers: { ...headers },
    signal,
  };

  if (body !== undefined) {
    if (typeof body === 'string' || body instanceof FormData || body instanceof URLSearchParams) {
      init.body = body;
    } else {
      init.headers['Content-Type'] = init.headers['Content-Type'] || 'application/json';
      init.body = JSON.stringify(body);
    }
  }

  const res = await fetch(url, init);
  if (res.status === 401 && onUnauthorized) onUnauthorized(res);
  if (res.status === 403 && onForbidden) onForbidden(res);

  if (!res.ok && res.status !== 206) {
    let errData = null;
    try {
      errData = await res.clone().json();
    } catch (_) {
      errData = await res.text().catch(() => null);
    }
    throw new ApiError(res.status, (errData && errData.error) || res.statusText || `HTTP ${res.status}`, errData);
  }

  if (res.status === 204) return null;
  if (responseType === 'blob') return { blob: await res.blob(), status: res.status, headers: res.headers };
  if (responseType === 'csv' || responseType === 'text') return await res.text();
  if (responseType === 'json') return await res.json();

  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) return await res.json();
  if (ct.includes('text/csv')) return await res.text();
  return await res.blob();
}
