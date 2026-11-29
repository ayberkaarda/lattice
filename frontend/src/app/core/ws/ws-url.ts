/**
 * The socket URL of a map: `<wsBase>/maps/{map_id}/?ticket=<ticket>`, resolved against the
 * document base. An `http(s)` base becomes `ws(s)`, so a same-origin relative `WS_URL` such as
 * `/ws` works behind TLS and in local development alike. The URL carries a credential: never
 * log it.
 */
export function mapSocketUrl(
  wsBase: string,
  documentBase: string,
  mapId: string,
  ticket: string,
): string {
  const url = new URL(wsBase, documentBase);
  if (url.protocol === 'https:') {
    url.protocol = 'wss:';
  } else if (url.protocol === 'http:') {
    url.protocol = 'ws:';
  }
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
    throw new Error('WS_URL must use ws, wss, http or https.');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/maps/${encodeURIComponent(mapId)}/`;
  url.search = `?ticket=${encodeURIComponent(ticket)}`;
  url.hash = '';
  return url.toString();
}
