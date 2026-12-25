export function normalizeUpstreamBaseUrl(value: string) {
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) return '';

  try {
    const url = new URL(trimmed);
    if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
      return '';
    }
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.origin}${path === '/' ? '' : path}`;
  } catch {
    return '';
  }
}

export function buildUpstreamUrl(baseUrl: string, path: string) {
  const cleanBase = normalizeUpstreamBaseUrl(baseUrl);
  if (!cleanBase) throw new Error('Base URL 无效或未配置。仅允许 http/https 协议。');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}
