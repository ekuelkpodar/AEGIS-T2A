/**
 * Temporal Client
 *
 * Uses the umbrella `Client`, which exposes `client.workflow` and
 * `client.schedule`. The legacy `WorkflowClient` has neither, so starting a
 * workflow or creating a schedule through it threw at runtime.
 */

import { Client, Connection } from '@temporalio/client';
import { getConfig } from '../../core/config.js';

let client: Client | null = null;

export async function getTemporalClient(): Promise<Client> {
  if (client) return client;
  const config = getConfig();
  const connection = await Connection.connect({ address: config.temporalAddress });
  client = new Client({ connection, namespace: config.temporalNamespace });
  return client;
}

