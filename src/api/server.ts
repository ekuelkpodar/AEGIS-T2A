/**
 * AEGIS-T2A API Server
 *
 * Express server setup with middleware and error handling.
 */

import express, { Express, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import path from 'path';
import { createRouter } from './routes.js';
import { countTurnedAway, resolveAuthSettings, type AuthSettings } from './auth.js';
import { TenancyError } from './tenancy.js';
import { AttemptTakenOverError, RunTakenOverError } from '../workflow/index.js';
import { getConfig } from '../core/config.js';
import { componentLogger, requestLogger } from '../core/logger.js';
import { generateId } from '../core/ids.js';
import { redactText } from '../release/redact.js';

const logger = componentLogger('server');

// =============================================================================
// Error Types
// =============================================================================

export class ApiError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code?: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

// =============================================================================
// Middleware
// =============================================================================

function requestIdMiddleware(req: Request, _res: Response, next: NextFunction): void {
  req.headers['x-request-id'] = req.headers['x-request-id'] ?? generateId();
  next();
}

function loggingMiddleware(req: Request, res: Response, next: NextFunction): void {
  const requestId = req.headers['x-request-id'] as string;
  const log = requestLogger(requestId, req.method, req.path);

  const startTime = Date.now();

  res.on('finish', () => {
    const duration = Date.now() - startTime;
    log.info(
      { statusCode: res.statusCode, durationMs: duration },
      `${req.method} ${req.path} ${res.statusCode}`
    );
  });

  next();
}

/** What the body parser refuses, by the kind it gives its error. Any other kind is an unexpected error. */
const BODY_REFUSALS: Record<string, { status: number; error: string; code: string }> = {
  'entity.parse.failed': { status: 400, error: 'The request body could not be read as JSON. Send one JSON object.', code: 'validation_error' },
  'entity.too.large': { status: 413, error: 'The request body is larger than this server reads.', code: 'body_too_large' },
  'charset.unsupported': { status: 415, error: 'The request body is in an encoding this server does not read.', code: 'unsupported_body' },
  'encoding.unsupported': { status: 415, error: 'The request body is in an encoding this server does not read.', code: 'unsupported_body' },
};

/**
 * Turns an error into an answer. An error's text can carry what a tool or a remote service said, or what the
 * caller sent, so it is redacted before it is put in an answer; an unexpected error's text is never put in one.
 * Exported for its test.
 */
export function errorHandler(err: Error, req: Request, res: Response, _next: NextFunction): void {
  const requestId = req.headers['x-request-id'] as string;

  // The body parser's own refusals. Its error carries the raw body and quotes it in its message, so only its
  // kind is logged and nothing of it is put in the answer.
  const refusal = BODY_REFUSALS[(err as { type?: unknown }).type as string];
  if (refusal && Object.hasOwn(BODY_REFUSALS, (err as { type?: unknown }).type as string)) {
    logger.warn({ requestId, kind: (err as { type?: unknown }).type }, 'Request body refused');
    res.status(refusal.status).json({ error: refusal.error, code: refusal.code, requestId });
    return;
  }

  if (err instanceof ApiError) {
    logger.warn({ requestId, error: err.message, code: err.code }, 'API error');
    res.status(err.statusCode).json({
      error: redactText(err.message),
      code: err.code,
      requestId,
    });
    return;
  }

  if (err instanceof TenancyError) {
    countTurnedAway(err.code);
    logger.warn({ requestId, code: err.code }, 'Tenant scope refused');
    res.status(err.status).json({ error: redactText(err.message), code: err.code, requestId });
    return;
  }

  // The run this request started was ended or held by another engine while this one was not answering.
  // Not a fault of the request, and nothing to retry blindly: the workflow says what state it was left in.
  if (err instanceof RunTakenOverError || err instanceof AttemptTakenOverError) {
    logger.warn({ requestId, kind: err.name }, 'A run was taken over by another engine');
    res.status(409).json({
      error: 'Another engine took this run over while this one was not answering. This request stored and sent nothing more; read the workflow for the state it was left in.',
      code: 'run_taken_over',
      requestId,
    });
    return;
  }

  if (err.name === 'ZodError') {
    logger.warn({ requestId, error: err.message }, 'Validation error');
    res.status(400).json({
      error: 'Validation error',
      code: 'validation_error',
      details: redactText(err.message),
      requestId,
    });
    return;
  }

  logger.error({ requestId, err }, 'Unhandled error');
  res.status(500).json({
    error: 'Internal server error',
    requestId,
  });
}

// =============================================================================
// Server Factory
// =============================================================================

export function createServer(auth: AuthSettings = resolveAuthSettings(getConfig())): Express {
  const app = express();
  const config = getConfig();

  // Security middleware - configured for frontend assets
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        // Fonts and icons are served from /vendor, never a CDN (F12).
        styleSrc: ["'self'", "'unsafe-inline'"],
        fontSrc: ["'self'"],
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: ["'self'", "http://localhost:*", "ws://localhost:*"],
      },
    },
  }));
  // Only configured origins get CORS headers; with none, browsers are limited
  // to the same origin (F9).
  app.use(cors({ origin: config.corsOrigins.length > 0 ? config.corsOrigins : false }));

  // Rate limiting
  const limiter = rateLimit({
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitMaxRequests,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later' },
  });
  app.use(limiter);

  // Request tracking: the id first, so that a body that is refused is refused with one.
  app.use(requestIdMiddleware);

  // Body parsing
  app.use(express.json({ limit: '10mb' }));

  app.use(loggingMiddleware);

  // API routes
  app.use('/api/v1', createRouter(auth));

  // Serve static frontend files
  const frontendPath = path.join(process.cwd(), 'frontend');
  app.use(express.static(frontendPath));

  // Fonts and icons from npm packages, so the UI works air-gapped (F12)
  const modules = path.join(process.cwd(), 'node_modules');
  const vendor: Array<[string, string]> = [
    ['/vendor/fontawesome/css', '@fortawesome/fontawesome-free/css'],
    ['/vendor/fontawesome/webfonts', '@fortawesome/fontawesome-free/webfonts'],
    ['/vendor/fonts/inter', '@fontsource/inter'],
    ['/vendor/fonts/jetbrains-mono', '@fontsource/jetbrains-mono'],
  ];
  for (const [route, dir] of vendor) {
    app.use(route, express.static(path.join(modules, dir), { fallthrough: false, immutable: true, maxAge: '30d' }));
  }
  // A missing vendor file is a 404, not the SPA page or a 500.
  app.use('/vendor', (err: { status?: number }, _req: Request, res: Response, next: NextFunction) => {
    if (err.status === 404) return void res.status(404).end();
    next(err);
  });

  // Serve index.html for all non-API routes (SPA support)
  app.get('*', (req, res, next) => {
    // Skip API routes
    if (req.path.startsWith('/api/')) {
      return next();
    }
    res.sendFile(path.join(frontendPath, 'index.html'));
  });

  // 404 handler
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Error handler
  app.use(errorHandler);

  return app;
}

export default createServer;
