import { describe, it, expect } from 'vitest'
import { BN } from '@coral-xyz/anchor'
import { PublicKey } from '@solana/web3.js'

import {
  computeEstimatedPayout,
  estimateCurrentPathPrices,
  marketExitOpen,
  settleFeeBpsOf,
} from '@/lib/api/onchain'
import { SCALE } from '@/lib/constants'

function rawPosition(
  overrides: Partial<{
    collateral: BN
    lmsrShares: BN
    finalPayout: BN
    claimed: boolean
  }> = {},
) {
  return {
    collateral: overrides.collateral ?? new BN(25 * SCALE),
    lmsrShares: overrides.lmsrShares ?? new BN(45 * SCALE),
    finalPayout: overrides.finalPayout ?? new BN(0),
    claimed: overrides.claimed ?? false,
  }
}

const baseMarket = {
  exitOpen: false,
  settleFeeBps: 300,
  marketShareQuantitiesScaled: [0, 0, 0, 0],
  marketLmsrAlphaScaled: 100,
  marketAmplitudesScaled: [1, 1, 1, 1],
  marketPricingActiveMask: 0b1111,
  marketNumPaths: 4,
}

describe('estimateCurrentPathPrices', () => {
  it('uses LMSR fallback when no fresh EigenCache snapshot is supplied', () => {
    const prices = estimateCurrentPathPrices({
      shareQuantities: [10, 0, 0],
      numPaths: 3,
      lmsrAlpha: 10,
      pricingActiveMask: 0b111,
    })

    expect(prices[0]).toBeGreaterThan(prices[1])
    expect(prices[1]).toBeCloseTo(prices[2], 12)
  })

  it('zeroes inactive fallback paths from pricingActiveMask', () => {
    const prices = estimateCurrentPathPrices({
      shareQuantities: [10, 0, 0],
      numPaths: 3,
      lmsrAlpha: 10,
      pricingActiveMask: 0b011,
    })

    expect(prices[2]).toBe(0)
  })

  it('uses fresh EigenCache snapshot prices when supplied', () => {
    const prices = estimateCurrentPathPrices({
      shareQuantities: [10, 5, 0],
      numPaths: 3,
      lmsrAlpha: 10,
      pricingActiveMask: 0b011,
      eigenCache: {
        cachePda: new PublicKey('11111111111111111111111111111111'),
        status: 'fresh',
        quoteTier: 'eigencache',
        cachedPrices: [0.2, 0.5, 0.3],
        checkpointQuantities: [0, 0, 0],
        lipschitz: 0.01,
        cacheVersion: 1,
        marketVersion: 1,
      },
    })

    expect(prices).toEqual([0.3, 0.55, 0])
  })
})

describe('computeEstimatedPayout', () => {
  it('returns realized final_payout when the position is claimed', () => {
    const result = computeEstimatedPayout({
      positionRaw: rawPosition({
        claimed: true,
        finalPayout: new BN(72 * SCALE),
      }),
      pathDissolved: false,
      pathIndex: 1,
      marketState: 'settled',
      ...baseMarket,
    })
    expect(result).toBe(72)
  })

  it('returns 0 for dissolved paths regardless of position state', () => {
    const result = computeEstimatedPayout({
      positionRaw: rawPosition(),
      pathDissolved: true,
      pathIndex: 0,
      marketState: 'sampling',
      ...baseMarket,
    })
    expect(result).toBe(0)
  })

  it('returns full collateral as the refund estimate for void markets pre-claim', () => {
    const result = computeEstimatedPayout({
      positionRaw: rawPosition({ collateral: new BN(15 * SCALE) }),
      pathDissolved: false,
      pathIndex: 2,
      marketState: 'void',
      ...baseMarket,
    })
    expect(result).toBe(15)
  })

  it('falls through to the LMSR mark-to-market estimate for active positions', () => {
    // Model a reachable post-buy state: a 1 USDC fresh-market wager at
    // lmsr_alpha=1 mints 533426 fixed-point shares on path 0, and the
    // market's aggregate q includes those shares before exit.
    const result = computeEstimatedPayout({
      positionRaw: rawPosition({ collateral: new BN(SCALE), lmsrShares: new BN(533_426) }),
      pathDissolved: false,
      pathIndex: 0,
      marketState: 'active',
      ...baseMarket,
      marketShareQuantitiesScaled: [0.533426, 0, 0, 0, 0],
      marketLmsrAlphaScaled: 1,
      marketAmplitudesScaled: [1, 1, 1, 1, 1],
      marketPricingActiveMask: 0b11111,
      marketNumPaths: 5,
    })
    expect(Number.isFinite(result)).toBe(true)
    expect(result).toBeGreaterThan(0.99)
    expect(result).toBeLessThanOrEqual(1)
  })

  it('returns 0 when LMSR shares are zero (e.g. fully exited but not yet swept)', () => {
    const result = computeEstimatedPayout({
      positionRaw: rawPosition({ lmsrShares: new BN(0) }),
      pathDissolved: false,
      pathIndex: 0,
      marketState: 'active',
      ...baseMarket,
    })
    expect(result).toBe(0)
  })

  it('uses pricingActiveMask instead of rounded amplitudes for LMSR liveness', () => {
    const result = computeEstimatedPayout({
      positionRaw: rawPosition({ collateral: new BN(SCALE), lmsrShares: new BN(533_426) }),
      pathDissolved: false,
      pathIndex: 1,
      marketState: 'active',
      ...baseMarket,
      marketShareQuantitiesScaled: [0, 0.533426, 0],
      marketLmsrAlphaScaled: 1,
      marketAmplitudesScaled: [1, 0, 1],
      marketPricingActiveMask: 0b111,
      marketNumPaths: 3,
    })

    expect(result).toBeGreaterThan(0.8)
  })

  it('shows what Close pays while the position can still exit: capped at the collateral, less the rake', () => {
    // On this skewed book the 45 shares mark far above the 25 wagered.
    const skewed = { ...baseMarket, marketShareQuantitiesScaled: [0, 5_000, 0, 0] }
    for (const marketState of ['active', 'sampling'] as const) {
      const result = computeEstimatedPayout({
        positionRaw: rawPosition(),
        pathDissolved: false,
        pathIndex: 1,
        marketState,
        ...skewed,
        exitOpen: true,
      })
      // 25 collateral less the 3% settlement rake: a capped exit is a small loss, never break-even.
      expect(result).toBeCloseTo(24.25, 10)
    }
  })

  it('takes the rake off an uncapped exit value too', () => {
    // A 1 USDC fresh-market wager, as in the mark-to-market test above: the mark is just under 1.
    const freshWager = {
      positionRaw: rawPosition({ collateral: new BN(SCALE), lmsrShares: new BN(533_426) }),
      pathDissolved: false,
      pathIndex: 0,
      marketState: 'active' as const,
      ...baseMarket,
      marketShareQuantitiesScaled: [0.533426, 0, 0, 0, 0],
      marketLmsrAlphaScaled: 1,
      marketAmplitudesScaled: [1, 1, 1, 1, 1],
      marketPricingActiveMask: 0b11111,
      marketNumPaths: 5,
    }
    const mark = computeEstimatedPayout({ ...freshWager, exitOpen: false })
    const exitValue = computeEstimatedPayout({ ...freshWager, exitOpen: true })
    expect(mark).toBeGreaterThan(0.99)
    expect(mark).toBeLessThanOrEqual(1)
    expect(exitValue).toBeCloseTo(mark * 0.97, 10)
  })

  it('leaves the mark uncapped once exits are closed, in sampling past the cutoff and after', () => {
    const skewed = { ...baseMarket, marketShareQuantitiesScaled: [0, 5_000, 0, 0] }
    for (const marketState of ['sampling', 'settling'] as const) {
      const result = computeEstimatedPayout({
        positionRaw: rawPosition(),
        pathDissolved: false,
        pathIndex: 1,
        marketState,
        ...skewed,
        exitOpen: false,
      })
      expect(result).toBeGreaterThan(25)
    }
  })
})

describe('marketExitOpen', () => {
  it('reads the checkpoint counts off the raw market account, as numbers or BN', () => {
    expect(marketExitOpen({ completedCheckpoints: 33, totalCheckpoints: 42 }, 'sampling')).toBe(
      true,
    )
    expect(marketExitOpen({ completedCheckpoints: 34, totalCheckpoints: 42 }, 'sampling')).toBe(
      false,
    )
    expect(
      marketExitOpen({ completedCheckpoints: new BN(3), totalCheckpoints: new BN(5) }, 'active'),
    ).toBe(true)
    expect(marketExitOpen({ completedCheckpoints: 0, totalCheckpoints: 42 }, 'settling')).toBe(
      false,
    )
  })
})

describe('settleFeeBpsOf', () => {
  it('uses the market override when set, else the protocol default', () => {
    expect(settleFeeBpsOf({ feeSettleBpsOverride: null }, { defaultFeeSettleBps: 300 })).toBe(300)
    expect(settleFeeBpsOf({ feeSettleBpsOverride: 150 }, { defaultFeeSettleBps: 300 })).toBe(150)
    expect(settleFeeBpsOf({ feeSettleBpsOverride: 0 }, { defaultFeeSettleBps: 300 })).toBe(0)
  })
})
