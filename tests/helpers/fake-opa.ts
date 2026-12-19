/**
 * A stand-in OPA server for tests: answers POST /v1/data/<path> with whatever
 * the test's handler returns, and records the requests it received.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';

export interface FakeOpaRequest {
  path: string;
  body: { input?: unknown };
}

export type FakeOpaHandler = (
  request: FakeOpaRequest,
  res: ServerResponse
) => void | Promise<void>;

export interface FakeOpa {
  url: string;
  requests: FakeOpaRequest[];
  setHandler(handler: FakeOpaHandler): void;
  close(): Promise<void>;
}

/** Reply with `{ result }` as OPA does for a defined rule. */
export function respondResult(res: ServerResponse, result: unknown): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ result }));
}

export async function startFakeOpa(handler: FakeOpaHandler): Promise<FakeOpa> {
  let current = handler;
  const requests: FakeOpaRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const request: FakeOpaRequest = { path: req.url ?? '', body: raw ? JSON.parse(raw) : {} };
      requests.push(request);
      Promise.resolve(current(request, res)).catch((error) => {
        res.writeHead(500);
        res.end(String(error));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setHandler: (next) => (current = next),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A port nothing listens on. */
export async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
