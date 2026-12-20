/**
 * Plain-JS entry for the child-process network guard (the app under e2e test):
 * `node --import tsx --import ./tests/setup/network-guard-preload.mjs src/index.ts`.
 *
 * Why not import the .ts file directly: worker threads (pino's log transport)
 * inherit --import flags, and on Node 20 tsx's loader is not yet active in a
 * new worker when the next --import runs, so a .ts preload fails there with
 * ERR_UNKNOWN_FILE_EXTENSION and takes the app down. tsImport loads the
 * TypeScript through tsx explicitly, which works in every thread.
 */
import { tsImport } from 'tsx/esm/api';

await tsImport('./network-guard-preload.ts', import.meta.url);
