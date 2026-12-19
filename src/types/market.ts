/**
 * Shared types for markets, paths, and price data.
 *
 * These mirror the on-chain account schemas from the LevX program IDL
 * (LEVXqi1Z2XujBw2jAEP15Dv8LyrDetDR95KZGGQNobV on devnet).
 * Fixed-point u64 fields are converted to plain numbers on the read
 * boundary; Pubkeys are stored as base-58 strings.
 */

/* ── Enums ─────────────────────────────────────────────────── */

/** Matches on-chain MarketState enum exactly. */
export type MarketState =
  | 'pending'
  | 'active'
  | 'sampling'
  | 'settling'
  | 'maturing'
  | 'settled'
  | 'void'

/**
 * UI-only concept for colour-coding paths by directional sentiment.
 * Not stored on-chain — derived from the path's price trajectory.
 */
export type PathTone = 'ultra-bull' | 'bull' | 'neutral' | 'bear' | 'ultra-bear' | 'custom'

/** Maps to on-chain PathOrigin enum: Ai → 'ai', UserDrawn → 'user', External → 'ai' (D17: treated as AI by the program). */
export type PathOrigin = 'ai' | 'user'
export type EigenCacheStatus =
  | 'disabled'
  | 'lambda_zero'
  | 'missing'
  | 'stale'
  | 'fresh'
  | 'unusable'
  | 'rpc_error'

export type MarketGroupKind =
  | 'root'
  | 'league'
  | 'season'
  | 'game'
  | 'event'
  | 'assetSeason'
  | 'horizon'
  | 'custom'

export type MarketGroupStatus = 'active' | 'paused' | 'retired'
export type LeverageConfigStatus = 'accepted' | 'staged'
export type PairRiskStatus = 'active' | 'drainOnly' | 'resetPending' | 'paused'

/** Optional indexed/provider season metadata; chain-only market reads infer a fallback. */
export interface MarketSeasonMetadata {
  seasonKey: string
  seasonId?: string | null
  assetSeasonAddress?: string | null
  parentStatus?: string | null
  groupKeyHash?: string | null
  groupKind?: MarketGroupKind | string | null
  parentGroup?: string | null
  pair: string
  productSeason: string
  horizon: string
  timeframeSeconds: number
  /** unix ms */
  startTime: number
  /** unix ms */
  endTime: number
  displayName?: string | null
  description?: string | null
}

export interface MarketGroupProductMetadata {
  schemaVersion: number
  groupKeyHash: string
  groupKind: MarketGroupKind | string
  parentGroupKeyHash?: string | null
  slug: string
  displayName: string
  shortName?: string | null
  description: string
  category: 'crypto' | 'sports' | 'macro' | 'custom' | string
  pair?: string | null
  baseAsset?: string | null
  quoteAsset?: string | null
  productSeason?: string | null
  horizon?: string | null
  timeframeSeconds?: number | null
  /** unix ms */
  startTime?: number | null
  /** unix ms */
  endTime?: number | null
  status: MarketGroupStatus | string
  iconKey?: string | null
  tags: string[]
  sortOrder: number
  metadataHash: string
  createdAt?: string | null
  updatedAt?: string | null
}

/* ── Price data ────────────────────────────────────────────── */

export interface PricePoint {
  /** unix ms */
  time: number
  /** price in quote units (e.g. USDC) */
  value: number
}

/* ── Prediction paths ──────────────────────────────────────── */

/**
 * Frontend representation of an on-chain PathOutcome account + its
 * off-chain checkpoint data. Fields marked "on-chain" come from the
 * PathOutcome PDA; the rest are derived or UI-only.
 */
export interface PredictionPath {
  id: string
  label: string
  /** UI-only: derived from price trajectory direction */
  tone: PathTone
  /** on-chain: PathOrigin (Ai | UserDrawn | External) */
  origin: PathOrigin
  /** LMSR price multiplier — payout per USDC wagered (derived from shares) */
  multiplier: number
  /** Resolved price trajectory for chart rendering */
  data: PricePoint[]
  /**
   * Series from the pipeline's display record, at the model's resolution or finer (see
   * `displaySimulated`); drawn instead of `data` when present; never used for scoring or
   * checkpoints. It may open with the forecast's origin, a point before the market start that
   * every path shares.
   */
  displayData?: PricePoint[]
  /**
   * True when `displayData` holds simulated points between the forecast's stored ones (the display
   * record's `simulated_fill`). They are for drawing only: never forecast, never scored.
   */
  displaySimulated?: boolean

  /* ── On-chain PathOutcome fields ─────────────────────────── */

  /** on-chain path_index (0..15) */
  pathIndex: number
  /** On-chain predicted prices (fixed-point u64 / 1M). One per checkpoint. */
  predictedPrices: number[]
  /** Number of checkpoints in this path */
  numCheckpoints: number
  /** unix ms — when the path was generated */
  generationTimestamp: number
  /** Creator pubkey (base-58) */
  creator: string

  /* ── Settlement / scoring (populated during market lifecycle) ── */

  /** Cumulative action S = Σ[α(Δp)² + β(Δv)²]. Lower = better fit. */
  cumulativeAction: number
  /** Final composite score (0-1_000_000). Displayed to users as a 0-100 Path Accuracy Score. */
  compositeScore: number
  /** Highest amplitude this path reached */
  peakAmplitude: number
  /** Amplitude when path decohered (0 if still alive) */
  amplitudeAtDecoherence: number
  /** True if path has been dissolved (deviated too far) */
  dissolved: boolean
  /** Checkpoint index at which dissolution occurred */
  dissolvedAtCheckpoint: number
  /** Number of checkpoints processed via check_dissolution */
  checkpointsProcessed: number
  /** Checkpoint index when this path account was created */
  createdAtCheckpoint: number
  /** First checkpoint included in scoring, pricing, and wager exposure */
  firstActiveCheckpoint: number

  /* ── Wagering state ──────────────────────────────────────── */

  /** Total USDC wagered on this path */
  totalWagered: number
  /** Total leveraged exposure on this path */
  totalLeveragedExposure: number
  /** Outstanding LMSR shares */
  lmsrSharesOutstanding: number
  /** Time-weighted exposure accumulator for settlement scoring */
  totalTimeWeightedExposure: number
  /** Current implied probability in basis points */
  currentImpliedProbability: number
  /** Amplitude assigned when the path first became active */
  initialAmplitude: number

  /* ── Client-only ────────────────────────────────────────── */

  /** Tracks on-chain persistence for user-drawn paths. Undefined = confirmed. */
  onChainStatus?: 'pending' | 'confirmed' | 'relay_failed'
  uploadIntentPda?: string
  uploadNonce?: number
  uploadExpiresAt?: number
}

/* ── Market ────────────────────────────────────────────────── */

export interface Market {
  id: string
  /** On-chain market_id (u64) */
  marketId: number
  pair: string // "BTC/USDC"
  base: string // "BTC"
  quote: string // "USDC"
  /** Base asset mint pubkey, used for non-display joins. */
  baseMint: string
  /** Quote/collateral mint pubkey, used for non-display joins. */
  quoteMint: string
  /** On-chain market vault token account (base-58). */
  vault: string
  state: MarketState

  pool: number // USDC (on-chain: total_pool)
  traders: number // on-chain: open Position PDA count

  /** unix ms */
  startTime: number
  /** unix ms */
  endTime: number
  /** seconds */
  checkpointInterval: number
  completedCheckpoints: number
  totalCheckpoints: number

  leverageEnabled: boolean
  maxLeverage: number
  entryFeeBps: number

  history: PricePoint[]
  paths: PredictionPath[]

  /* ── On-chain LMSR / quantum pricing fields ──────────────── */

  /** Number of registered paths (0..16) */
  numPaths: number
  /** Configured path count required before the market can activate */
  targetNumPaths: number
  /** Born-rule amplitudes per path (up to 16) */
  amplitudes: number[]
  /** LMSR share quantities per path (up to 16, signed) */
  lmsrShareQuantities: number[]
  /** Program liveness mask used by LMSR and EigenCache pricing. */
  pricingActiveMask: number
  /** LMSR liquidity parameter `b` (already divided by SCALE). Drives cost-function curvature. */
  lmsrAlpha: number
  /** Quantum coupling strength (0 = pure LMSR) */
  lambda: number
  eigenCacheStatus?: EigenCacheStatus
  /** Rate at which deviating paths decohere */
  decoherenceRate: number
  /** Minimum Born probability below which a path decoheres (fixed-point) */
  minimumProbability: number
  /** LMSR oracle nudge rate (fixed-point fraction, e.g. 0.05 = 5%) */
  nudgeRate: number
  /** Max age (seconds) for AI paths at activation time */
  pathMaxAge: number

  /* ── Settlement tracking ─────────────────────────────────── */

  /** Number of paths that have been scored during settling */
  pathsScored: number
  /** Number of dissolved paths */
  pathsDissolved: number

  /* ── Optional hierarchy sidecars ────────────────────────── */

  group?: MarketGroup
  groupLink?: MarketGroupLink
  groupKeyHash?: string
  groupKind?: MarketGroupKind
  parentGroup?: string
  timeframeSeconds?: number
  seasonKey?: string
  seasonMetadata?: MarketSeasonMetadata
  groupMetadata?: MarketGroupProductMetadata
}

export interface MarketGroup {
  address: string
  authority: string
  groupKeyHash: string
  parentGroup: string | null
  kind: MarketGroupKind
  status: MarketGroupStatus
  baseMint: string
  quoteMint: string
  pythFeedId: string
  constraintFlags: number
  startTime: number
  endTime: number
  allowedTimeframesMask: number
  metadataHash: string
  childMarketCount: number
}

export interface MarketGroupLink {
  address: string
  group: string
  market: string
  marketId: number
  timeframeSeconds: number
  linkedAt: number
  groupKind: MarketGroupKind
}

/* ── Dormant Mode 2 sidecars ─────────────────────────────── */

export interface LeverageRiskParams {
  maxLeverage: number
  maxMarketLeveragedOi: number
  maxPairLeveragedOi: number
  maxPathLeveragedOi: number
  maxPathClusterLeveragedOi: number
  vaultUtilizationCeilingBps: number
  borrowBaseRateBps: number
  borrowKinkUtilizationBps: number
  borrowKinkRateBps: number
  borrowMaxRateBps: number
  liquidationThreshold: number
  keeperRewardBps: number
  profitWarmupCheckpoints: number
  minPairBufferBps: number
}

export interface LeverageConfig {
  address: string
  authority: string
  status: LeverageConfigStatus
  currentParams: LeverageRiskParams
  pendingParams: LeverageRiskParams
  simulatorOutputHash: string
  pendingSimulatorOutputHash: string
  activationDelaySeconds: number
  stagedAt: number
  acceptedAt: number
}

export interface PairRiskState {
  address: string
  authority: string
  baseMint: string
  quoteMint: string
  status: PairRiskStatus
  maxPairLeveragedOi: number
  maxLeverage: number
  bufferTargetBps: number
  bufferDrainThresholdBps: number
  bufferReopenThresholdBps: number
  lastStatusChange: number
  configHash: string
}

export interface Mode2Readiness {
  leverageEnabled: boolean
  leverageConfig: LeverageConfig | null
  pairRiskStates: PairRiskState[]
}

/* ── User position ─────────────────────────────────────────── */

/**
 * Frontend representation of a user's wager on a market.
 * On-chain this would mirror a Position PDA; the indexer joins in path
 * label/tone for display.
 */
export interface UserPosition {
  /** Stable composite key for React lists. `${marketIdNum}-${pathIndex}`. */
  id: string
  marketId: string
  /** Numeric on-chain market_id used by transaction hooks. */
  marketIdNum: number
  /** Snapshotted at read time so the row can render without a join against the market query. */
  marketState: MarketState
  /** Pair label for table display (resolved via @/lib/api/pairLabels). */
  pair: string
  base: string
  quote: string
  /** Path the user wagered on */
  pathId: string
  pathIndex: number
  pathLabel: string
  pathTone: PathTone
  /** USDC committed (collateral) */
  collateral: number
  /** Leverage multiplier (1 if leverage disabled on the market) */
  leverage: number
  /** Effective exposure = collateral × leverage */
  exposure: number
  /** LMSR multiplier locked at entry — payout per USDC if path wins */
  entryMultiplier: number
  /** unix ms */
  entryTime: number
  /** Live payout estimate (settled = realized; otherwise = mark-to-market) */
  estimatedPayout: number
  /** True while `exit_position` accepts this market: Active or Sampling, before the 80% trading cutoff. */
  exitOpen: boolean
  /** True if path was dissolved → position is worthless */
  dissolved: boolean
  /** True once `claim` has been called and funds withdrawn */
  claimed: boolean
}

export interface CurrentPrice {
  pair: string
  value: number
  /** change over last 24h in basis points (100 = 1%) */
  delta24hBps: number
  /** unix ms */
  timestamp: number
}
