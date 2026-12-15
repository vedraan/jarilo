// ─── The container's health check ───────────────────────────────────
// `node dist/ops/healthcheck.js`: GET /healthz on the gateway of this container and exit 0 on a
// 200 with the fixed body, 1 on anything else. It follows what the gateway was told: the port
// (JARILO_GATEWAY_PORT), the address when it is a specific one (JARILO_GATEWAY_HOST; a wildcard
// is asked at loopback), and HTTPS when the gateway was given a certificate.
//
// Over HTTPS the certificate is not checked, for this request only: it goes to this container's
// own gateway, carries no token and reads no data, and a certificate for the public name would
// never match 127.0.0.1 anyway. Nothing else in the repository turns verification off.

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const env = process.env;
const port = Number(env.JARILO_GATEWAY_PORT ?? 8801);
const configured = (env.JARILO_GATEWAY_HOST ?? '').trim();
const host = configured && configured !== '0.0.0.0' && configured !== '::' ? configured : '127.0.0.1';
const tls = Boolean(env.JARILO_GATEWAY_TLS_CERT) && Boolean(env.JARILO_GATEWAY_TLS_KEY);

const req = (tls ? httpsRequest : httpRequest)(
  { host, port, path: '/healthz', method: 'GET', timeout: 4_000, ...(tls ? { rejectUnauthorized: false } : {}) },
  (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (d) => { body += d; });
    res.on('end', () => process.exit(res.statusCode === 200 && body === 'ok\n' ? 0 : 1));
  },
);
req.on('timeout', () => req.destroy());
req.on('error', () => process.exit(1));
req.end();
