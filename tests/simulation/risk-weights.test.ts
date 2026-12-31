import { describe, it, expect } from 'vitest';
import {
  DynamicRiskScorer,
  defaultRiskScorerConfig,
  normalizeFactorWeights,
} from '../../src/simulation/dynamic-risk-scorer.js';

const sum = (w: object) => Object.values(w as Record<string, number>).reduce((a, b) => a + b, 0);

// Regression: the default weights summed to 1.05, so weighted scores of
// 0-100 factor values were inflated by 5% and could exceed 100.
describe('risk factor weight normalization', () => {
  it('normalizes the default weights to sum to 1 and keeps their proportions', () => {
    const normalized = normalizeFactorWeights(defaultRiskScorerConfig.factor_weights);
    expect(sum(normalized)).toBeCloseTo(1, 10);
    const d = defaultRiskScorerConfig.factor_weights;
    expect(normalized.action_type / normalized.temporal).toBeCloseTo(d.action_type / d.temporal, 10);
  });

  it('normalizes custom weights passed to the constructor and to updateConfig', () => {
    const custom = { ...defaultRiskScorerConfig.factor_weights, action_type: 2, temporal: 1 };
    const scorer = new DynamicRiskScorer({ factor_weights: custom });
    expect(sum(scorer.getConfig().factor_weights)).toBeCloseTo(1, 10);

    scorer.updateConfig({ factor_weights: { ...custom, historical: 5 } });
    expect(sum(scorer.getConfig().factor_weights)).toBeCloseTo(1, 10);
  });

  it('rejects weights that cannot be normalized', () => {
    const zero = Object.fromEntries(
      Object.keys(defaultRiskScorerConfig.factor_weights).map((k) => [k, 0])
    ) as unknown as typeof defaultRiskScorerConfig.factor_weights;
    expect(() => normalizeFactorWeights(zero)).toThrow(/factor weight/i);
    expect(() =>
      normalizeFactorWeights({ ...defaultRiskScorerConfig.factor_weights, temporal: -1 })
    ).toThrow(/factor weight/i);
    expect(() =>
      normalizeFactorWeights({ ...defaultRiskScorerConfig.factor_weights, temporal: Number.NaN })
    ).toThrow(/factor weight/i);
  });
});
