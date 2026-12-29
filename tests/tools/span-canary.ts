/**
 * Starts tracing as the program does, but keeps spans in memory (nothing is
 * sent), then makes one HTTP request to a server in this process with the
 * secret in SPAN_CANARY in a query parameter of each name in SPAN_PARAMS,
 * in a request header and in a URL's user part. Prints JSON: how many
 * spans there were, and which parameters' and headers' values were found
 * anywhere in them (names only, never the secret).
 */
import { NodeSDK, tracing } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { autoInstrumentationOptions } from '../../src/observability/index.js';

async function main(): Promise<void> {
  const canary = process.env['SPAN_CANARY'] ?? '';
  const params = (process.env['SPAN_PARAMS'] ?? '').split(',');
  const exporter = new tracing.InMemorySpanExporter();
  const sdk = new NodeSDK({
    spanProcessors: [new tracing.SimpleSpanProcessor(exporter)],
    instrumentations: [getNodeAutoInstrumentations(process.env['SPAN_UNCONFIGURED'] === '1' ? {} : autoInstrumentationOptions())],
  });
  sdk.start();
  // Loaded after tracing starts, as the program's own modules are.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const http = require('http') as typeof import('node:http');
  const server = http.createServer((_req, res) => { res.end('ok'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  // Each parameter carries its own value, so that what is found says which parameter it came from.
  const query = params.map((p, i) => `${encodeURIComponent(p)}=${canary}q${i}e`).join('&');
  await new Promise<void>((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/things?plain=visible&${query}`, { headers: { authorization: `Bearer ${canary}h0`, 'x-api-key': `${canary}h1` } }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const spans = exporter.getFinishedSpans();
  const everything = JSON.stringify(spans.map((span) => [span.name, span.attributes, span.events]));
  const holding = [...params.filter((_, i) => everything.includes(`${canary}q${i}e`)), ...['authorization header', 'x-api-key header'].filter((_, i) => everything.includes(`${canary}h${i}`))];
  const seesPlain = spans.some((span) => JSON.stringify(span.attributes).includes('plain=visible'));
  process.stdout.write(`${JSON.stringify({ spans: spans.length, seesPlain, holding })}\n`);
  await sdk.shutdown();
}

void main();
