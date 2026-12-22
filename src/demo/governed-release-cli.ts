/** Entry point for `npm run demo:governed-release`. Quiet logs unless LOG_LEVEL is set. */
process.env['LOG_LEVEL'] ??= 'warn';

void import('./governed-release.js').then(({ main }) => main(process.argv.slice(2))).then(
  (code) => { process.exitCode = code; },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
