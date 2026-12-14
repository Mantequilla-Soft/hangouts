/**
 * Request URLs as the access log writes them, with the path segments that work
 * as credentials masked: the studio OBS address carries the room's stream key
 * (`/whip/studio/<room>/<key>`: anyone with it can publish into that stream),
 * and the WHIP session paths carry the token that controls a running stream.
 */
const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(\/whip\/studio\/s\/)[^/?#]+/, '$1[redacted]'],
  [/^(\/whip\/studio\/[^/?#]+\/)[^/?#]+/, '$1[redacted]'],
  [/^(\/whip\/s\/)[^/?#]+/, '$1[redacted]'],
];

export function redactLogUrl(url: string): string {
  for (const [re, to] of RULES) {
    if (re.test(url)) return url.replace(re, to);
  }
  return url;
}

interface LoggedRequest {
  method?: string;
  url?: string;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number } | null;
}

/** Fastify's request log line (its default fields), with the URL masked. */
export function logRequest(req: LoggedRequest) {
  return {
    method: req.method,
    url: req.url === undefined ? undefined : redactLogUrl(req.url),
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}
