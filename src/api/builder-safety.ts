/**
 * Safety helpers for the /build app builder (F10).
 *
 * The builder writes LLM-generated files to disk and runs docker on them, so:
 * - it is off unless the `builder` feature flag is on (FEATURE_FLAGS_JSON or
 *   POST /feature-flags);
 * - every generated filename must stay inside the build's project directory;
 * - commands run through execFile with argument arrays, never a shell.
 */

import { execFile } from 'child_process';
import { isAbsolute, relative, resolve, sep } from 'path';
import { promisify } from 'util';
import type { NextFunction, Request, Response } from 'express';
import { getFeatureFlags } from '../deployment/feature-flags.js';

export const BUILDER_FLAG = 'builder';

export class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafePathError';
  }
}

/**
 * Resolve `filename` inside `projectDir`, refusing absolute paths, `..`
 * segments, backslashes, NUL bytes and anything that would land outside the
 * directory.
 */
export function safeProjectPath(projectDir: string, filename: string): string {
  if (filename.length === 0 || filename.length > 255) {
    throw new UnsafePathError(`Refused filename of length ${filename.length}`);
  }
  if (filename.includes('\0') || filename.includes('\\')) {
    throw new UnsafePathError(`Refused filename with NUL or backslash: ${JSON.stringify(filename)}`);
  }
  if (isAbsolute(filename) || /^[a-zA-Z]:/.test(filename)) {
    throw new UnsafePathError(`Refused absolute path: ${filename}`);
  }
  if (filename.split('/').some((part) => part === '..')) {
    throw new UnsafePathError(`Refused path traversal: ${filename}`);
  }
  const root = resolve(projectDir);
  const target = resolve(root, filename);
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || !target.startsWith(root + sep)) {
    throw new UnsafePathError(`Refused path outside the project: ${filename}`);
  }
  return target;
}

/** Run a program with an argument array; no shell is involved. */
export const runFile = promisify(execFile);

/** Docker container ids as `docker run -d` prints them. */
export const CONTAINER_ID_PATTERN = /^[a-f0-9]{12,64}$/;

/** Docker image references the builder creates: aegis-<name>:latest. */
export const IMAGE_NAME_PATTERN = /^aegis-[a-z0-9-]{1,100}:latest$/;

export function builderImageName(appName: string): string {
  const slug = appName.toLowerCase().replace(/[^a-z0-9]/g, '-').slice(0, 100) || 'app';
  return `aegis-${slug}:latest`;
}

/** Answer 404 on builder routes while the `builder` flag is off. */
export function requireBuilderEnabled(_req: Request, res: Response, next: NextFunction): void {
  if (!getFeatureFlags().isEnabled(BUILDER_FLAG, false)) {
    res.status(404).json({
      error: 'The app builder is disabled',
      flag: BUILDER_FLAG,
      hint: 'Set FEATURE_FLAGS_JSON={"builder":true} to enable it',
    });
    return;
  }
  next();
}
