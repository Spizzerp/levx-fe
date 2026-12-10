import { describe, expect, it } from 'vitest'

import {
  exitPreflightError,
  getMarketDisplayState,
  getWageringCutoffCheckpoint,
  isMarketExitOpen,
  isMarketWageringOpen,
} from '@/lib/market/status'

const base = {
  completedCheckpoints: 0,
  totalCheckpoints: 42,
}

describe('market status helpers', () => {
  it('mirrors the on-chain 4/5 checkpoint wagering cutoff', () => {
    expect(getWageringCutoffCheckpoint(42)).toBe(34)
    expect(getWageringCutoffCheckpoint(336)).toBe(269)
  })

  it('treats active and sampling markets as wager-open before the cutoff', () => {
    expect(isMarketWageringOpen({ ...base, state: 'active' })).toBe(true)
    expect(isMarketWageringOpen({ ...base, state: 'sampling' })).toBe(true)
  })

  it('closes wagering at the cutoff checkpoint', () => {
    expect(
      isMarketWageringOpen({
        ...base,
        state: 'sampling',
        completedCheckpoints: 34,
      }),
    ).toBe(false)
  })

  it('shows Active while wagers are open and Sampling after the cutoff', () => {
    expect(getMarketDisplayState({ ...base, state: 'sampling' })).toBe('active')
    expect(
      getMarketDisplayState({
        ...base,
        state: 'active',
        completedCheckpoints: 34,
      }),
    ).toBe('sampling')
  })

  it('keeps exits open exactly as long as wagering: active or sampling, before the cutoff', () => {
    expect(isMarketExitOpen({ ...base, state: 'active' })).toBe(true)
    expect(isMarketExitOpen({ ...base, state: 'sampling', completedCheckpoints: 33 })).toBe(true)
    expect(isMarketExitOpen({ ...base, state: 'sampling', completedCheckpoints: 34 })).toBe(false)
    expect(isMarketExitOpen({ ...base, state: 'settling' })).toBe(false)
    expect(isMarketExitOpen({ ...base, state: 'pending' })).toBe(false)
  })

  it('names the program error an exit would hit, so the hook can stop before a signature', () => {
    expect(exitPreflightError({ ...base, state: 'active' })).toBeNull()
    expect(exitPreflightError({ ...base, state: 'sampling', completedCheckpoints: 33 })).toBeNull()
    expect(exitPreflightError({ ...base, state: 'sampling', completedCheckpoints: 34 })).toBe(
      'TradingCutoffReached',
    )
    expect(exitPreflightError({ ...base, state: 'settling' })).toBe('WagersNotAccepted')
  })
})
