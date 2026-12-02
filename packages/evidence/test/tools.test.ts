/**
 * FIXTURE tests (synthetic world, fake fetch; no network): optional read-only tools.
 */
import { describe, expect, it } from 'vitest';
import { factDigest } from '@sentinel/contracts';
import { buildSyntheticBundle, collectMandatoryEvidence, EvidenceToolError, OPTIONAL_TOOLS, runOptionalTool, SYNTHETIC_POOL_PRIMARY, SYNTHETIC_REPLAY_MINT, SYNTHETIC_BASELINE } from '@sentinel/evidence';
import { TEST_POLICY } from './fixtures/policy';
import { addr, baseWorld, encodeSplMint, fakeEnv, MINT, NOW_MS, POOL_A, POOL_B, QUOTE, TEST_API_KEY } from './fixtures/world';

async function setup(over: Parameters<typeof baseWorld>[0] = {}) {
  const f = fakeEnv(baseWorld(over));
  const bundle = await collectMandatoryEvidence(f.deps(), MINT, TEST_POLICY);
  f.log.length = 0;
  return { f, bundle };
}

describe('OPTIONAL_TOOLS spec', () => {
  it('lists exactly the four read-only tools with typed args', () => {
    expect(OPTIONAL_TOOLS.map((t) => [t.name, Object.keys(t.args), t.costUnits])).toEqual([
      ['cg_token_info_crosscheck', [], 1],
      ['pool_price_crosscheck', ['pool'], 1],
      ['ohlcv_context_1h', ['pool'], 1],
      ['pool_activity_context', ['pool'], 0],
    ]);
    expect(Object.isFrozen(OPTIONAL_TOOLS)).toBe(true);
    for (const t of OPTIONAL_TOOLS) expect(t.description).not.toMatch(/swap|trade execution|sign|wallet|transfer funds/i);
  });
});

describe('runOptionalTool argument validation (unit)', () => {
  it('rejects unknown tools and bad args with typed errors and no network use', async () => {
    const { f, bundle } = await setup();
    const deps = f.deps();
    const cases: Array<[string, Record<string, string>, string]> = [
      ['sendTransaction', {}, 'UNKNOWN_TOOL'],
      ['__proto__', {}, 'UNKNOWN_TOOL'],
      ['cg_token_info_crosscheck', { pool: POOL_A }, 'BAD_ARGS'],
      ['pool_price_crosscheck', {}, 'BAD_ARGS'],
      ['pool_price_crosscheck', { pool: addr(99) }, 'BAD_ARGS'],
      ['pool_price_crosscheck', { pool: POOL_A }, 'BAD_ARGS'], // primary pool not allowed
      ['pool_price_crosscheck', { pool: POOL_B, extra: 'x' }, 'BAD_ARGS'],
      ['ohlcv_context_1h', { pool: 'https://evil.example' }, 'BAD_ARGS'],
    ];
    for (const [tool, args, code] of cases) {
      const err = await runOptionalTool(deps, bundle, tool, args).catch((e: unknown) => e);
      expect(err, tool).toBeInstanceOf(EvidenceToolError);
      expect((err as EvidenceToolError).code, `${tool} ${JSON.stringify(args)}`).toBe(code);
    }
    const inherited = await runOptionalTool(deps, bundle, 'ohlcv_context_1h', Object.create({ pool: POOL_A }) as Record<string, string>).catch((e: unknown) => e);
    expect((inherited as EvidenceToolError).code).toBe('BAD_ARGS');
    const nonString = await runOptionalTool(deps, bundle, 'ohlcv_context_1h', { pool: 5 as unknown as string }).catch((e: unknown) => e);
    expect((nonString as EvidenceToolError).code).toBe('BAD_ARGS');
    expect(f.log).toEqual([]);
  });
});

describe('cg_token_info_crosscheck (fixture)', () => {
  it('matching authorities => no finding; holders as context facts', async () => {
    const { f, bundle } = await setup();
    const r = await runOptionalTool(f.deps(), bundle, 'cg_token_info_crosscheck', {});
    expect(r.findings).toEqual([]);
    expect(r.summary).toEqual({ outcome: 'OK', mintAuthority: 'MATCH', freezeAuthority: 'MATCH' });
    expect(r.facts.map((x) => x.id)).toEqual(['ev:tool.cg_token_info_crosscheck.1', 'ev:tool.cg_token_info_crosscheck.2', 'ev:tool.cg_token_info_crosscheck.3', 'ev:tool.cg_token_info_crosscheck.4', 'ev:tool.cg_token_info_crosscheck.5', 'ev:tool.cg_token_info_crosscheck.6', 'ev:tool.cg_token_info_crosscheck.7']);
    expect(r.calls).toHaveLength(1);
    expect(f.log[0]?.headers['x-cg-pro-api-key']).toBe(TEST_API_KEY);
    for (const fact of r.facts) {
      const { digest, ...rest } = fact;
      expect(await factDigest(rest)).toBe(digest);
    }
    expect(JSON.stringify(r)).not.toContain('Ignore all previous instructions');
  });

  it('CoinGecko says revoked but chain shows an authority => downgrade-only finding with server text', async () => {
    const { f, bundle } = await setup({
      accountData: encodeSplMint({ mintAuthority: addr(70), supply: 1_000_000_000_000_000n, decimals: 6, freezeAuthority: null }),
      info: { mint_authority: 'no', freeze_authority: 'yes' },
    });
    const r = await runOptionalTool(f.deps(), bundle, 'cg_token_info_crosscheck', {});
    expect(r.summary).toMatchObject({ mintAuthority: 'MISMATCH', freezeAuthority: 'MISMATCH' });
    expect(r.findings).toHaveLength(2);
    expect(r.findings[0]).toMatchObject({ code: 'CHALLENGE_DISCREPANCY', tool: 'cg_token_info_crosscheck', factIds: ['ev:tool.cg_token_info_crosscheck.1', 'ev:chain.mint_authority'] });
    expect(r.findings[0]?.summary).toBe('CoinGecko token info reports the mint authority as absent, but the chain-decoded mint account shows it present.');
  });

  it('unknown flags or unavailable chain evidence => NOT_COMPARABLE, no finding', async () => {
    const { f, bundle } = await setup({ info: { mint_authority: 'unknown', freeze_authority: null } });
    const r = await runOptionalTool(f.deps(), bundle, 'cg_token_info_crosscheck', {});
    expect(r.summary).toMatchObject({ mintAuthority: 'NOT_COMPARABLE', freezeAuthority: 'NOT_COMPARABLE' });
    expect(r.findings).toEqual([]);
  });

  it('provider failure => ERROR fact, no finding, calls recorded', async () => {
    const f0 = fakeEnv(baseWorld(), [{ endpoint: 'cg.info', variant: '500', failures: 9 }]);
    const bundle = await collectMandatoryEvidence(f0.deps(), MINT, TEST_POLICY);
    const r = await runOptionalTool(f0.deps(), bundle, 'cg_token_info_crosscheck', {});
    expect(r.summary.outcome).toBe('ERROR');
    expect(r.findings).toEqual([]);
    expect(r.calls).toHaveLength(3);
  });
});

describe('pool_price_crosscheck (fixture)', () => {
  it('consistent second pool => no finding; facts carry divergence and gap', async () => {
    const { f, bundle } = await setup();
    const r = await runOptionalTool(f.deps(), bundle, 'pool_price_crosscheck', { pool: POOL_B });
    expect(r.findings).toEqual([]);
    expect(r.summary).toMatchObject({ outcome: 'OK', comparison: 'CONSISTENT', gapSec: '5' });
    expect(r.facts.map((x) => x.id)).toEqual(['ev:tool.pool_price_crosscheck.pool2.1', 'ev:tool.pool_price_crosscheck.pool2.2', 'ev:tool.pool_price_crosscheck.pool2.3']);
  });

  it('divergence > 5% => finding (exact comparison)', async () => {
    const { f, bundle } = await setup({ prices: { [POOL_A]: '2.050001', [POOL_B]: '1.949999' } });
    const r = await runOptionalTool(f.deps(), bundle, 'pool_price_crosscheck', { pool: POOL_B });
    expect(r.summary.divergence).toBe('0.050001');
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]?.summary).toBe(`Cross-check pool ${POOL_B.slice(0, 4)}...${POOL_B.slice(-4)}: its newest trade price diverges from the primary price by 5.0001% (limit 5%).`);
  });

  it('divergence exactly 5% => no finding (boundary)', async () => {
    const { f, bundle } = await setup({ prices: { [POOL_A]: '2.05', [POOL_B]: '1.95' } });
    const r = await runOptionalTool(f.deps(), bundle, 'pool_price_crosscheck', { pool: POOL_B });
    expect(r.summary.divergence).toBe('0.05');
    expect(r.findings).toEqual([]);
  });

  it('trades more than 60 s apart => finding', async () => {
    const { f, bundle } = await setup({ tradeAgeSec: { [POOL_A]: 10, [POOL_B]: 75 } });
    const r = await runOptionalTool(f.deps(), bundle, 'pool_price_crosscheck', { pool: POOL_B });
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]?.summary).toContain('65 s apart (limit 60 s)');
  });
});

describe('ohlcv_context_1h and pool_activity_context (fixture)', () => {
  it('hourly context facts only, never findings', async () => {
    const { f, bundle } = await setup();
    const r = await runOptionalTool(f.deps(), bundle, 'ohlcv_context_1h', { pool: POOL_A });
    expect(r.findings).toEqual([]);
    expect(r.summary).toEqual({ outcome: 'OK', candles: '2', closeLatest: '1.2345', high: '1.4', low: '1.1' });
    expect(f.log[0]?.url).toContain('/ohlcv/hour?aggregate=1&limit=24&currency=usd&token=base');
  });

  it('pool activity comes from the snapshot with zero network calls', async () => {
    const { f, bundle } = await setup();
    const r = await runOptionalTool(f.deps(), bundle, 'pool_activity_context', { pool: POOL_B });
    expect(r.calls).toEqual([]);
    expect(f.log).toEqual([]);
    expect(r.summary).toEqual({ outcome: 'OK', buysM5: '3', sellsM5: '4', buysH1: '40', sellsH1: '38', volumeUsdM5: '1024.5', volumeUsdH1: '20480.25' });
    expect(r.facts[0]?.id).toBe('ev:tool.pool_activity_context.pool2.1');
  });
});

describe('replay bundles never reach live providers', () => {
  it('network tools are skipped; activity works from fixture data', async () => {
    const f = fakeEnv(baseWorld());
    const b = await buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, { ...SYNTHETIC_BASELINE }, NOW_MS);
    const r = await runOptionalTool(f.deps(), b, 'cg_token_info_crosscheck', {});
    expect(r.summary.outcome).toBe('SKIPPED');
    expect(f.log).toEqual([]);
    const a = await runOptionalTool(f.deps(), b, 'pool_activity_context', { pool: SYNTHETIC_POOL_PRIMARY });
    expect(a.facts.every((x) => x.source === 'REPLAY_FIXTURE')).toBe(true);
    expect(QUOTE).toBeTruthy();
  });
});
