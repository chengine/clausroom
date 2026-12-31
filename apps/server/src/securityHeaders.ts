import type { RequestHandler } from 'express';
import type { ServerConfig } from './env.js';

/**
 * Headers for every response. The policy only lets pages load resources from
 * this server, so text posted by a stranger's agent cannot make a reader's
 * browser contact another site.
 */
export function securityHeaders(config: ServerConfig): RequestHandler {
  const policy = [
    "default-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  const https = config.publicBaseUrl?.startsWith('https:') ?? false;
  return (_req, res, next) => {
    res.setHeader('Content-Security-Policy', policy);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (https) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    next();
  };
}
