import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  ExecutionArtifactRecorder,
  verifyMerkleProof,
} from '../../src/audit/replay/index.js';
import type {
  LLMInteractionCapture,
  ToolCallCapture,
  EnvironmentSnapshot,
} from '../../src/audit/replay/index.js';

const llm = (response = 'Test response'): LLMInteractionCapture => ({
  provider: 'anthropic',
  model: 'test-model',
  promptHash: 'caller-supplied-prompt-hash',
  prompt: 'Test prompt',
  responseHash: 'caller-supplied-response-hash',
  response,
  tokenCount: { input: 10, output: 20 },
  latencyMs: 5,
});

const toolCall = (outputs: Record<string, unknown> = { status: 200 }): ToolCallCapture => ({
  toolAdapter: 'aws:ec2',
  action: 'describe_instances',
  parametersHash: 'caller-supplied-params-hash',
  parameters: { region: 'us-gov-west-1' },
  outputsHash: 'caller-supplied-outputs-hash',
  outputs,
  success: true,
  durationMs: 10,
  retryCount: 0,
});

const env = (): EnvironmentSnapshot =>
  ({
    snapshotId: 'snap-1',
    timestamp: new Date().toISOString(),
    phase: 'pre',
    userId: 'user-1',
    userRoles: ['operator'],
    environment: 'staging',
  }) as EnvironmentSnapshot;

describe('ExecutionArtifactRecorder integrity', () => {
  let recorder: ExecutionArtifactRecorder;

  beforeEach(async () => {
    recorder = new ExecutionArtifactRecorder({ enabled: true, captureFullPrompts: true });
    await recorder.initialize();
  });

  afterEach(async () => {
    await recorder.shutdown();
  });

  const record = (seq: number, response?: string, outputs?: Record<string, unknown>) =>
    recorder.recordArtifact('wf-1', `step-${seq}`, 'plan-1', seq, llm(response), toolCall(outputs), env(), 10, []);

  // Regression: the recorder trusted caller-supplied responseHash/outputsHash,
  // so integrity verification compared content against a value the caller chose.
  it('computes content hashes itself instead of trusting the caller', async () => {
    const artifact = await record(0);
    expect(artifact.llmInteraction?.responseHash).not.toBe('caller-supplied-response-hash');
    expect(artifact.toolCall.outputsHash).not.toBe('caller-supplied-outputs-hash');
    expect(recorder.verifyArtifactIntegrity(artifact)).toEqual({ valid: true, errors: [] });
  });

  it('detects tampering with a stored LLM response or tool output', async () => {
    const artifact = await record(0);

    const tamperedResponse = structuredClone(artifact);
    tamperedResponse.llmInteraction!.response = 'Something else';
    expect(recorder.verifyArtifactIntegrity(tamperedResponse).errors).toContain(
      'LLM response hash mismatch - possible tampering'
    );

    const tamperedOutputs = structuredClone(artifact);
    tamperedOutputs.toolCall.outputs = { status: 500 };
    expect(recorder.verifyArtifactIntegrity(tamperedOutputs).errors).toContain(
      'Tool outputs hash mismatch - possible tampering'
    );
  });

  // Regression: getMerkleProof returned [leafHash] and the last timer-committed
  // root (none right after recording), which nothing could verify.
  it('returns Merkle inclusion proofs that verify against the root, right after recording', async () => {
    const artifacts = [];
    for (let i = 0; i < 5; i++) artifacts.push(await record(i, `response ${i}`, { i }));

    for (const [index, artifact] of artifacts.entries()) {
      const proof = recorder.getMerkleProof(artifact.artifactId);
      expect(proof).toBeDefined();
      expect(proof!.leafIndex).toBe(index);
      expect(proof!.leafHash).toBe(artifact.hash);
      expect(verifyMerkleProof(proof!.leafHash, proof!.leafIndex, proof!.proof, proof!.rootHash)).toBe(true);
    }
  });

  it('rejects a Merkle proof for the wrong leaf, index or root', async () => {
    const artifacts = [];
    for (let i = 0; i < 4; i++) artifacts.push(await record(i, `response ${i}`, { i }));
    const proof = recorder.getMerkleProof(artifacts[1]!.artifactId)!;

    expect(verifyMerkleProof(artifacts[2]!.hash, proof.leafIndex, proof.proof, proof.rootHash)).toBe(false);
    expect(verifyMerkleProof(proof.leafHash, 2, proof.proof, proof.rootHash)).toBe(false);
    expect(verifyMerkleProof(proof.leafHash, proof.leafIndex, proof.proof, 'f'.repeat(64))).toBe(false);
    const alteredPath = [...proof.proof];
    alteredPath[0] = 'a'.repeat(64);
    expect(verifyMerkleProof(proof.leafHash, proof.leafIndex, alteredPath, proof.rootHash)).toBe(false);
  });

  it('returns undefined for an unknown artifact', async () => {
    await record(0);
    expect(recorder.getMerkleProof('no-such-artifact')).toBeUndefined();
  });
});
