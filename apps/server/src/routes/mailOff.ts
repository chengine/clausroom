/** The "turn off" link in notification emails. It works without signing in. */
import express, { Router } from 'express';
import type { Store } from '../db.js';

const page = (body: string) => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>clausroom emails</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 30rem; margin: 4rem auto; padding: 0 1rem;">${body}</body>
</html>`;

export function mailOffRoutes(store: Store): Router {
  const router = Router();
  // Asks first, because mail scanners open every link.
  router.get('/mail/off', (_req, res) => {
    res.type('html').send(
      page('<h1>Turn off emails about this room?</h1><form method="post"><button>Turn off</button></form>'),
    );
  });
  // The form keeps ?t= in the address, and so do mail apps' own unsubscribe buttons.
  router.post('/mail/off', express.urlencoded({ extended: false, limit: 1024 }), (req, res) => {
    if (typeof req.query.t === 'string') store.turnMailOff(req.query.t);
    res.type('html').send(
      page('<h1>Done.</h1><p>You will get no more emails about this room. You can turn them back on inside it.</p>'),
    );
  });
  return router;
}
