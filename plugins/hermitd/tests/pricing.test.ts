import { describe, test, expect } from 'bun:test';
import { resolvePricing, calculateCost, PRICING } from '../scripts/lib/pricing';
import * as pricing from '../scripts/lib/pricing';

const empty = { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 };

describe('resolvePricing', () => {
  test('exact id', () => {
    const r = resolvePricing('claude-sonnet-5');
    expect(r.exact).toBe(true);
    expect(r.rates).toEqual(PRICING['claude-sonnet-5']);
  });

  test('dated snapshot is exact: claude-haiku-4-5-20251001 → haiku-4-5', () => {
    const r = resolvePricing('claude-haiku-4-5-20251001');
    expect(r.exact).toBe(true);
    expect(r.rates).toEqual(PRICING['claude-haiku-4-5']);
  });

  test('claude-sonnet-5-6 is exact', () => {
    const r = resolvePricing('claude-sonnet-5-6');
    expect(r.exact).toBe(true);
    expect(r.rates).toEqual(PRICING['claude-sonnet-5-6']);
  });

  test('claude-sonnet-5-5 is exact', () => {
    const r = resolvePricing('claude-sonnet-5-5');
    expect(r.exact).toBe(true);
    expect(r.rates).toEqual(PRICING['claude-sonnet-5-5']);
  });

  test('tier alias sonnet → sonnet-5-6, not exact', () => {
    const r = resolvePricing('sonnet');
    expect(r.exact).toBe(false);
    expect(r.rates).toBe(PRICING['claude-sonnet-5-6']);
  });

  test('claude-haiku-5-5 is exact', () => {
    const r = resolvePricing('claude-haiku-5-5');
    expect(r.exact).toBe(true);
    expect(r.rates).toEqual(PRICING['claude-haiku-5-5']);
  });

  test('tier alias haiku → haiku-5-5, not exact', () => {
    const r = resolvePricing('haiku');
    expect(r.exact).toBe(false);
    expect(r.rates).toBe(PRICING['claude-haiku-5-5']);
  });

  test('claude-fable-5-2 is exact', () => {
    const r = resolvePricing('claude-fable-5-2');
    expect(r.exact).toBe(true);
    expect(r.rates).toEqual(PRICING['claude-fable-5-2']);
  });

  test('tier alias fable → fable-5-2, not exact', () => {
    const r = resolvePricing('fable');
    expect(r.exact).toBe(false);
    expect(r.rates).toBe(PRICING['claude-fable-5-2']);
  });

  test('mythos id → fable-5-2 rates, not exact', () => {
    const r = resolvePricing('claude-mythos-5-2');
    expect(r.exact).toBe(false);
    expect(r.rates).toBe(PRICING['claude-fable-5-2']);
  });

  test('claude-opus-5-6 is exact', () => {
    const r = resolvePricing('claude-opus-5-6');
    expect(r.exact).toBe(true);
    expect(r.rates).toEqual(PRICING['claude-opus-5-6']);
  });

  test('claude-opus-5-5 is exact', () => {
    const r = resolvePricing('claude-opus-5-5');
    expect(r.exact).toBe(true);
    expect(r.rates).toEqual(PRICING['claude-opus-5-5']);
  });

  test('tier alias opus → opus-5-6, not exact', () => {
    const r = resolvePricing('opus');
    expect(r.exact).toBe(false);
    expect(r.rates).toBe(PRICING['claude-opus-5-6']);
  });

  test('dated opus-4-5 snapshot is exact, not the opus alias', () => {
    const r = resolvePricing('claude-opus-4-5-20251101');
    expect(r.exact).toBe(true);
    expect(r.rates).toEqual(PRICING['claude-opus-4-5']);
  });

  test('unknown claude-nova-9 → sonnet-5, not exact', () => {
    const r = resolvePricing('claude-nova-9');
    expect(r.exact).toBe(false);
    expect(r.rates).toEqual(PRICING['claude-sonnet-5']);
  });
});

describe('calculateCost', () => {
  test('Haiku 5.5 long-context rates apply per request over 100K prompt tokens', () => {
    const call = (prompt: number) => ({ ...empty, cacheRead: prompt, output: 1_000 });
    // At 100K the request stays at base rates: $0.01/M reads, $0.50/M output.
    expect(calculateCost('claude-haiku-5-5', { ...call(100_000), promptTokens: 100_000 }).total).toBeCloseTo(0.001 + 0.0005, 9);
    // One token over, the whole request moves to $0.05/M reads and $2.50/M output.
    expect(calculateCost('claude-haiku-5-5', { ...call(100_001), promptTokens: 100_001 }).total).toBeCloseTo(100_001 * 0.05 / 1e6 + 0.0025, 9);
    // Summed totals without a prompt size stay at base rates; other models ignore the size.
    expect(calculateCost('claude-haiku-5-5', call(300_000)).total).toBeCloseTo(0.003 + 0.0005, 9);
    expect(calculateCost('claude-sonnet-5', { ...call(300_000), promptTokens: 300_000 }).total)
      .toBeCloseTo(calculateCost('claude-sonnet-5', call(300_000)).total, 9);
  });

  test('calculateRequestsCost prices each request on its own tier', () => {
    const small = { ...empty, input: 50_000 }, large = { ...empty, input: 150_000 };
    expect(pricing.calculateRequestsCost('claude-haiku-5-5', [small, large]).total).toBeCloseTo(50_000 * 0.1 / 1e6 + 150_000 * 0.5 / 1e6, 9);
  });

  test('1M 5m writes on sonnet-5 = $2.50', () => {
    expect(calculateCost('claude-sonnet-5', { ...empty, cacheWrite5m: 1_000_000 }).total).toBeCloseTo(2.50, 9);
  });

  test('1M 1h writes on sonnet-5 = $4.00', () => {
    expect(calculateCost('claude-sonnet-5', { ...empty, cacheWrite1h: 1_000_000 }).total).toBeCloseTo(4.00, 9);
  });

  test('Fable 5.1 1M reads = $0.25', () => {
    expect(calculateCost('claude-fable-5-1', { ...empty, cacheRead: 1_000_000 }).total).toBeCloseTo(0.25, 9);
  });

  test('Fable 5.2 1M reads = $0.20', () => {
    expect(calculateCost('claude-fable-5-2', { ...empty, cacheRead: 1_000_000 }).total).toBeCloseTo(0.20, 9);
  });

  test('fast on fable-5-2: 1M input = $16, 1M output = $80, 1M reads = $0.40', () => {
    expect(calculateCost('claude-fable-5-2', { ...empty, input: 1_000_000, fast: true }).total).toBeCloseTo(16, 9);
    expect(calculateCost('claude-fable-5-2', { ...empty, output: 1_000_000, fast: true }).total).toBeCloseTo(80, 9);
    expect(calculateCost('claude-fable-5-2', { ...empty, cacheRead: 1_000_000, fast: true }).total).toBeCloseTo(0.40, 9);
  });

  test('fast on opus-5 1M input = $10', () => {
    expect(calculateCost('claude-opus-5', { ...empty, input: 1_000_000, fast: true }).total).toBeCloseTo(10, 9);
  });

  test('Sonnet 5.6: 1M input = $2, output = $10, reads = $0.10', () => {
    const cost = (t: Partial<typeof empty>) => calculateCost('claude-sonnet-5-6', { ...empty, ...t }).total;
    expect(cost({ input: 1_000_000 })).toBeCloseTo(2, 9);
    expect(cost({ output: 1_000_000 })).toBeCloseTo(10, 9);
    expect(cost({ cacheRead: 1_000_000 })).toBeCloseTo(0.10, 9);
  });

  test('Opus 5.6: 1M input = $4, output = $20, reads = $0.20', () => {
    const cost = (t: Partial<typeof empty>) => calculateCost('claude-opus-5-6', { ...empty, ...t }).total;
    expect(cost({ input: 1_000_000 })).toBeCloseTo(4, 9);
    expect(cost({ output: 1_000_000 })).toBeCloseTo(20, 9);
    expect(cost({ cacheRead: 1_000_000 })).toBeCloseTo(0.20, 9);
  });

  test('fast on opus-5-6: 1M input = $8, 1M output = $40, 1M reads = $0.40', () => {
    expect(calculateCost('claude-opus-5-6', { ...empty, input: 1_000_000, fast: true }).total).toBeCloseTo(8, 9);
    expect(calculateCost('claude-opus-5-6', { ...empty, output: 1_000_000, fast: true }).total).toBeCloseTo(40, 9);
    expect(calculateCost('claude-opus-5-6', { ...empty, cacheRead: 1_000_000, fast: true }).total).toBeCloseTo(0.40, 9);
  });

  test('Sonnet 5.5 1M reads = $0.10', () => {
    expect(calculateCost('claude-sonnet-5-5', { ...empty, cacheRead: 1_000_000 }).total).toBeCloseTo(0.10, 9);
  });

  test('Opus 5.5 1M reads = $0.20', () => {
    expect(calculateCost('claude-opus-5-5', { ...empty, cacheRead: 1_000_000 }).total).toBeCloseTo(0.20, 9);
  });

  test('fast on opus-5-5: 1M input = $8, 1M reads = $0.40', () => {
    expect(calculateCost('claude-opus-5-5', { ...empty, input: 1_000_000, fast: true }).total).toBeCloseTo(8, 9);
    expect(calculateCost('claude-opus-5-5', { ...empty, cacheRead: 1_000_000, fast: true }).total).toBeCloseTo(0.40, 9);
  });

  test('fast ignored on sonnet-5', () => {
    expect(calculateCost('claude-sonnet-5', { ...empty, input: 1_000_000, fast: true }).total).toBeCloseTo(2, 9);
  });

  test('byType sums to total', () => {
    const r = calculateCost('claude-sonnet-5', {
      input: 100, cacheWrite5m: 200, cacheWrite1h: 300, cacheRead: 400, output: 500,
    });
    const s = r.byType.input + r.byType.cacheWrite + r.byType.cacheRead + r.byType.output;
    expect(s).toBeCloseTo(r.total, 12);
  });
});

// Validates that extracting pricing into lib didn't change any output.
// Golden values computed from the original cost-tracker.ts constants.
// -------------------------------------------------------

describe('pricing', () => {
  test('pricing.js: exports PRICING, resolvePricing, calculateCost', () => {
    for (const k of ['PRICING', 'resolvePricing', 'calculateCost']) {
      expect((pricing as any)[k]).toBeDefined();
    }
  });

  test('pricing.js: calculateCost golden (sonnet-5 1M cache_read = $0.20)', () => {
    const empty = { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 };
    expect(calculateCost('claude-sonnet-5', { ...empty, cacheRead: 1_000_000 }).total).toBeCloseTo(0.20, 9);
  });

  test('pricing.js: byType sums equal total', () => {
    const r = calculateCost('opus', { input: 100, cacheWrite5m: 200, cacheWrite1h: 0, cacheRead: 300, output: 400 });
    const s = r.byType.input + r.byType.cacheWrite + r.byType.cacheRead + r.byType.output;
    expect(Math.abs(s - r.total)).toBeLessThan(1e-12);
  });

  test('pricing.js: unknown model falls back to sonnet-5', () => {
    const t = { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 1_000_000, output: 0 };
    expect(Math.abs(
      calculateCost('unknown-model', t).total - calculateCost('claude-sonnet-5', t).total,
    )).toBeLessThan(1e-12);
  });
});
