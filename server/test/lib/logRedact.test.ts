import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { redactLogUrl, logRequest } from '../../src/lib/logRedact.js';

describe('redactLogUrl', () => {
  it('masks the stream key in the studio OBS address, keeping the room', () => {
    expect(redactLogUrl('/whip/studio/badadib-ab12cd/Pns8rFtdpniv')).toBe('/whip/studio/badadib-ab12cd/[redacted]');
    expect(redactLogUrl('/whip/studio/badadib-ab12cd/Pns8rFtdpniv?x=1')).toBe('/whip/studio/badadib-ab12cd/[redacted]?x=1');
  });

  it('masks WHIP session tokens (studio and templates)', () => {
    expect(redactLogUrl('/whip/studio/s/AbCdEfGhIjKlMnOpQrStUvWx')).toBe('/whip/studio/s/[redacted]');
    expect(redactLogUrl('/whip/s/AbCdEfGhIjKlMnOpQrStUvWx')).toBe('/whip/s/[redacted]');
  });

  it('leaves every other path alone', () => {
    for (const u of ['/whip/badadib/morning-show', '/whip/_relay/r1', '/rooms/x/ingress', '/gpu-relay/status', '/'])
      expect(redactLogUrl(u)).toBe(u);
  });
});

describe('the request log', () => {
  it('Fastify writes the masked URL with its usual fields', async () => {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb(); } });
    const app = Fastify({ logger: { serializers: { req: logRequest }, stream } });
    app.post('/whip/studio/:room/:key', async () => 'ok');
    await app.inject({ method: 'POST', url: '/whip/studio/badadib-ab12cd/Pns8rFtdpniv' });
    await app.close();
    const all = lines.join('');
    expect(all).not.toContain('Pns8rFtdpniv');
    const incoming = lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'incoming request');
    expect(incoming.req).toMatchObject({ method: 'POST', url: '/whip/studio/badadib-ab12cd/[redacted]', remoteAddress: '127.0.0.1' });
  });
});
