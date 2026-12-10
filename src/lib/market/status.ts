import type { Market, MarketState } from '@/types/market'

type MarketWageringState = Pick<Market, 'state' | 'completedCheckpoints' | 'totalCheckpoints'>

const WAGERING_CUTOFF_NUMERATOR = 4
const WAGERING_CUTOFF_DENOMINATOR = 5

const WAGERING_STATES: ReadonlySet<MarketState> = new Set(['active', 'sampling'])

export function getWageringCutoffCheckpoint(totalCheckpoints: number): number {
  if (!Number.isFinite(totalCheckpoints) || totalCheckpoints <= 0) return 0
  return Math.ceil((totalCheckpoints * WAGERING_CUTOFF_NUMERATOR) / WAGERING_CUTOFF_DENOMINATOR)
}

export function isMarketWageringOpen(market: MarketWageringState): boolean {
  if (!WAGERING_STATES.has(market.state)) return false
  const cutoff = getWageringCutoffCheckpoint(market.totalCheckpoints)
  if (cutoff <= 0) return false
  return market.completedCheckpoints < cutoff
}

/**
 * `exit_position` accepts an exit exactly while `place_wager` accepts a wager: the market is
 * Active or Sampling and has not reached the 80% trading cutoff.
 */
export function isMarketExitOpen(market: MarketWageringState): boolean {
  return isMarketWageringOpen(market)
}

/**
 * The program error an exit on this market would hit before any pricing, or `null` when the exit
 * can go ahead. Checked in the same order as `exit_position`: market state, then trading cutoff.
 */
export function exitPreflightError(
  market: MarketWageringState,
): 'WagersNotAccepted' | 'TradingCutoffReached' | null {
  if (!WAGERING_STATES.has(market.state)) return 'WagersNotAccepted'
  return isMarketExitOpen(market) ? null : 'TradingCutoffReached'
}

/**
 * `exitPreflightError` for a market account as Anchor decodes it: the state is an enum object
 * such as `{ sampling: {} }` and the checkpoint counts are plain numbers (`u16`).
 */
export function exitPreflightErrorForAccount(account: {
  state: Record<string, unknown>
  completedCheckpoints: number
  totalCheckpoints: number
}): 'WagersNotAccepted' | 'TradingCutoffReached' | null {
  return exitPreflightError({
    state: Object.keys(account.state)[0].toLowerCase() as MarketState,
    completedCheckpoints: account.completedCheckpoints,
    totalCheckpoints: account.totalCheckpoints,
  })
}

export function getMarketDisplayState(market: MarketWageringState): MarketState {
  if (!WAGERING_STATES.has(market.state)) return market.state
  const cutoff = getWageringCutoffCheckpoint(market.totalCheckpoints)
  if (cutoff <= 0) return market.state
  return market.completedCheckpoints < cutoff ? 'active' : 'sampling'
}
