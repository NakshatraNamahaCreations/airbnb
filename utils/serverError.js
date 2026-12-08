import { apiLogger } from './logger.js';

/** The request path without its query string (which may carry a token). */
export const pathOf = (req) => String(req?.originalUrl || req?.url || '').split('?')[0];

/**
 * An unexpected failure: log the real error for us, tell the client only that
 * something went wrong. Internal messages (database, code paths) never leave
 * the server.
 */
export const serverError = (req, res, err) => {
  apiLogger.error('unexpected error', {
    method: req?.method,
    path: pathOf(req),
    err: err?.message,
    stack: err?.stack ? String(err.stack).split('\n').slice(0, 6).map((s) => s.trim()).join(' | ') : undefined,
  });
  return res.status(500).json({ code: 'internal_error', message: 'internal_error' });
};
