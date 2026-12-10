/**
 * On-chain data fetching — replaces mock.ts with real RPC queries.
 *
 * Uses a read-only Anchor Program instance (no wallet needed for reads).
 * Functions mirror the mock.ts API surface so hooks.ts can swap imports.
 */

import { PublicKey } from '@solana/web3.js'

import type {
  Mode2Readiness,
  Market,
  MarketGroup,
  MarketGroupLink,
  MarketState,
  PathTone,
  UserPosition,
} from '@/types/market'
import {
  enrichMarketWithProviderSeasonMetadata,
  enrichMarketsWithProviderSeasonMetadata,
} from '@/features/providerGateway/marketMetadata'

import {
  anchorLeverageConfigToFE,
  anchorMarketGroupLinkToFE,
  anchorMarketGroupToFE,
  anchorMarketToFE,
  anchorPairRiskStateToFE,
  anchorPathToFE,
  anchorPositionToFE,
  parseMarketState,
} from './adapters'
import { resolvePairLabel } from './pairLabels'
import { getReadOnlyProgram } from '../solana/program'
import {
  PROGRAM_ID,
  deriveLeverageConfigPda,
  deriveMarketGroupLinkPda,
  deriveMarketPda,
  derivePathChunkPda,
  derivePathPda,
  derivePositionPda,
  deriveProtocolPda,
} from '../solana/pda'
import {
  activeMaskFromPricingMask,
  loadEigenCachePolicy,
  type EigenCacheQuoteSnapshot,
} from '../solana/eigenCache'
import {
  estimateExitUserPayout,
  estimateLmsrExitPayout,
  estimateLmsrPrices,
  estimateQuadraticPrices,
  probabilityToMultiplier,
} from '../solana/lmsr'
import { SCALE } from '@/lib/constants'
import { isMarketExitOpen } from '@/lib/market/status'
import { formatAiPathLabel } from '@/lib/pathLabels'

type DerivedPathTone = Exclude<PathTone, 'custom'>

/**
 * Derive a PathTone from a path's predicted price trajectory.
 * Compares first and last predicted prices to classify direction.
 */
function deriveTone(predictedPrices: number[]): DerivedPathTone {
  if (predictedPrices.length < 2) return 'neutral'
  const first = predictedPrices[0]
  const last = predictedPrices[predictedPrices.length - 1]
  const pctChange = (last - first) / first
  if (pctChange > 0.1) return 'ultra-bull'
  if (pctChange > 0.03) return 'bull'
  if (pctChange < -0.1) return 'ultra-bear'
  if (pctChange < -0.03) return 'bear'
  return 'neutral'
}

function applyDerivedPathDisplay(path: {
  predictedPrices: number[]
  tone: PathTone
  origin: string
  label: string
}): DerivedPathTone {
  const tone = deriveTone(path.predictedPrices)
  path.tone = tone
  if (path.origin === 'ai') {
    path.label = formatAiPathLabel(tone)
  }
  return tone
}

/* eslint-disable @typescript-eslint/no-explicit-any */

const MAX_PATH_OUTCOME_CHECKPOINTS = 480
const MAX_PATH_UPLOAD_CHUNKS = 12
// Byte offsets in the current PathOutcome account, including the 8-byte
// Anchor discriminator. Guard these before Borsh sees the Vec length; old
// devnet path accounts have price bytes here and can otherwise trigger huge
// browser allocations during decode.
const PATH_OUTCOME_CHUNK_COUNT_OFFSET = 137
const PATH_OUTCOME_CHUNKS_CLOSED_OFFSET = 138
export const PATH_OUTCOME_GENERATION_METHOD_OFFSET = 139
const PATH_OUTCOME_PRICES_LEN_OFFSET = 148
export const PATH_OUTCOME_FIXED_ACCOUNT_SIZE = 310
/** On-chain `PathOrigin` ordinals: 0 Ai, 1 UserDrawn, 2 External (D17). */
const PATH_ORIGIN_MAX_ORDINAL = 2

const warnedNumericCoercions = new Set<string>()

function numericValue(value: unknown, label = 'account field'): number {
  if (typeof value === 'number') return value
  if (value && typeof (value as { toNumber?: unknown }).toNumber === 'function') {
    return (value as { toNumber(): number }).toNumber()
  }
  if (value !== null && value !== undefined) {
    const warningKey = `${label}:${typeof value}`
    if (!warnedNumericCoercions.has(warningKey)) {
      warnedNumericCoercions.add(warningKey)
      console.warn(`[onchain] Unexpected numeric value for ${label}; coercing with Number().`, {
        type: typeof value,
        value,
      })
    }
  }
  return Number(value ?? 0)
}

function scaledArray(value: unknown, length: number, label: string): number[] {
  const items = Array.isArray(value) ? value : []
  return Array.from({ length }, (_, idx) => numericValue(items[idx], `${label}[${idx}]`) / SCALE)
}

function readU32LE(data: Uint8Array, offset: number): number {
  return (
    (data[offset] |
      (data[offset + 1] << 8) |
      (data[offset + 2] << 16) |
      (data[offset + 3] << 24)) >>>
    0
  )
}

export function assertCurrentPathOutcomeLayout(data: Uint8Array, label: string): void {
  if (data.length < PATH_OUTCOME_FIXED_ACCOUNT_SIZE) {
    throw new Error(`${label} is shorter than the current PathOutcome layout`)
  }

  const chunkCount = data[PATH_OUTCOME_CHUNK_COUNT_OFFSET]
  const chunksClosed = data[PATH_OUTCOME_CHUNKS_CLOSED_OFFSET]
  const generationMethod = data[PATH_OUTCOME_GENERATION_METHOD_OFFSET]
  const predictedPricesLen = readU32LE(data, PATH_OUTCOME_PRICES_LEN_OFFSET)

  if (
    chunkCount > MAX_PATH_UPLOAD_CHUNKS ||
    chunksClosed > chunkCount ||
    generationMethod > PATH_ORIGIN_MAX_ORDINAL ||
    predictedPricesLen > MAX_PATH_OUTCOME_CHECKPOINTS
  ) {
    throw new Error(`${label} appears to use a legacy/incompatible PathOutcome layout`)
  }

  const expectedMinSize = PATH_OUTCOME_FIXED_ACCOUNT_SIZE + predictedPricesLen * 8
  if (data.length < expectedMinSize) {
    throw new Error(`${label} is truncated for its declared price count`)
  }
}

async function fetchPathOutcome(
  program: any,
  pathPda: PublicKey,
  context: { market: PublicKey; marketId: number; pathIndex: number },
): Promise<any> {
  const info = await program.provider.connection.getAccountInfo(pathPda)
  if (!info) {
    throw new Error(`PathOutcome account not found: ${pathPda.toBase58()}`)
  }
  if (!info.owner.equals(PROGRAM_ID)) {
    throw new Error(`PathOutcome ${pathPda.toBase58()} is not owned by LevX`)
  }

  const label = `PathOutcome market=${context.marketId} path=${context.pathIndex}`
  assertCurrentPathOutcomeLayout(info.data, label)

  const raw = program.coder.accounts.decode('pathOutcome', info.data)
  if (!raw.market.equals(context.market) || raw.pathIndex !== context.pathIndex) {
    throw new Error(`${label} decoded with mismatched market or path index`)
  }
  return raw
}

async function fetchPathChunks(program: any, chunkPdas: PublicKey[]): Promise<any[]> {
  const chunks: any[] = []
  const connection = program.provider.connection

  for (let i = 0; i < chunkPdas.length; i += 100) {
    const batch = chunkPdas.slice(i, i + 100)
    const infos = await connection.getMultipleAccountsInfo(batch)
    infos.forEach((info: any, batchIndex: number) => {
      if (!info) {
        throw new Error(`PathChunk account not found: ${batch[batchIndex].toBase58()}`)
      }
      chunks.push(program.coder.accounts.decode('pathChunk', info.data))
    })
  }

  return chunks
}

async function hydrateChunkedPath(program: any, pathRaw: any): Promise<any> {
  const chunkCount = Number(pathRaw.chunkCount ?? 0)
  if (chunkCount <= 0) return pathRaw

  try {
    const chunkPdas = Array.from({ length: chunkCount }, (_, chunkIndex) => {
      const [chunkPda] = derivePathChunkPda(pathRaw.pathUpload, chunkIndex)
      return chunkPda
    })
    const chunks = await fetchPathChunks(program, chunkPdas)
    const predictedPrices = chunks.flatMap((chunk: any) =>
      (chunk.prices as any[]).slice(0, Number(chunk.len)),
    )
    return { ...pathRaw, predictedPrices }
  } catch (err) {
    console.warn('[onchain] Failed to hydrate path chunks:', (err as Error).message)
    return { ...pathRaw, predictedPrices: pathRaw.predictedPrices ?? [] }
  }
}

export function estimateCurrentPathPrices(args: {
  shareQuantities: number[]
  numPaths: number
  lmsrAlpha: number
  pricingActiveMask: number
  eigenCache?: EigenCacheQuoteSnapshot
}): number[] {
  const activeMask = activeMaskFromPricingMask(args.pricingActiveMask, args.numPaths)
  if (args.eigenCache) {
    return estimateQuadraticPrices({
      shareQuantities: args.shareQuantities,
      checkpointQuantities: args.eigenCache.checkpointQuantities,
      cachedPrices: args.eigenCache.cachedPrices,
      lipschitz: args.eigenCache.lipschitz,
      numPaths: args.numPaths,
      activeMask,
    })
  }

  return estimateLmsrPrices({
    shareQuantities: args.shareQuantities,
    numPaths: args.numPaths,
    lmsrAlpha: args.lmsrAlpha,
    activeMask,
  })
}

async function fetchMarketPaths(
  program: any,
  args: { marketId: number; marketPda: PublicKey; raw: any; eigenCache?: EigenCacheQuoteSnapshot },
): Promise<Market['paths']> {
  const { marketId, marketPda, raw, eigenCache } = args
  const numPaths = numericValue(raw.numPaths, 'market.numPaths')
  const pathPromises = Array.from({ length: numPaths }, async (_, i) => {
    const [pathPda] = derivePathPda(marketId, i)
    try {
      return await fetchPathOutcome(program, pathPda, { market: marketPda, marketId, pathIndex: i })
    } catch (err) {
      console.warn(
        `[onchain] Skipping undecodable path ${i} for market ${marketId}:`,
        (err as Error).message,
      )
      return null
    }
  })
  const pathRaws: any[] = (await Promise.all(pathPromises)).filter(Boolean)

  const startTimeMs = numericValue(raw.startTime, 'market.startTime') * 1000
  const checkpointInterval = numericValue(raw.checkpointInterval, 'market.checkpointInterval')
  const pricingActiveMask = numericValue(raw.pricingActiveMask, 'market.pricingActiveMask')
  const shareQuantities = scaledArray(
    raw.lmsrShareQuantities,
    numPaths,
    'market.lmsrShareQuantities',
  )
  const currentPrices = estimateCurrentPathPrices({
    shareQuantities,
    numPaths,
    lmsrAlpha: numericValue(raw.lmsrAlpha, 'market.lmsrAlpha') / SCALE,
    pricingActiveMask,
    eigenCache,
  })

  const hydratedPathRaws = await Promise.all(
    pathRaws.map((pathRaw: any) => hydrateChunkedPath(program, pathRaw)),
  )
  return hydratedPathRaws.map((pathRaw: any) => {
    const path = anchorPathToFE(pathRaw, startTimeMs, checkpointInterval)
    applyDerivedPathDisplay(path)
    // `anchorPathToFE` keeps the account's stored bps as a fallback; live market
    // rows prefer the current pricing tier derived from the market account.
    const currentProbability = currentPrices[path.pathIndex]
    if (currentProbability !== undefined) {
      path.multiplier = probabilityToMultiplier(currentProbability)
    }
    return path
  })
}

type MarketGroupAccountClient = {
  all?: () => Promise<any[]>
  fetchNullable?: (address: PublicKey) => Promise<any | null>
}

type MarketGroupAccountClients = Record<string, MarketGroupAccountClient | undefined>

type MarketGroupJoin = { group?: MarketGroup; link: MarketGroupLink }

type Mode2AccountClient = {
  all?: () => Promise<any[]>
  fetch?: (address: PublicKey) => Promise<any>
  fetchNullable?: (address: PublicKey) => Promise<any | null>
}

type Mode2AccountClients = Record<string, Mode2AccountClient | undefined>

async function fetchMarketGroupJoins(program: any): Promise<Map<number, MarketGroupJoin>> {
  const accounts = program.account as MarketGroupAccountClients
  if (!accounts.marketGroupLink?.all || !accounts.marketGroup?.all) {
    return new Map()
  }

  try {
    // TODO(indexer): replace bulk sidecar scans with indexed group metadata once
    // market group counts grow beyond devnet scale.
    const [linkAccounts, groupAccounts] = await Promise.all([
      accounts.marketGroupLink.all(),
      accounts.marketGroup.all(),
    ])
    const groupsByAddress = new Map<string, MarketGroup>()
    for (const acc of groupAccounts) {
      const group = anchorMarketGroupToFE(acc.account, acc.publicKey.toBase58())
      groupsByAddress.set(group.address, group)
    }
    const joins = new Map<number, MarketGroupJoin>()
    for (const acc of linkAccounts) {
      const link = anchorMarketGroupLinkToFE(acc.account, acc.publicKey.toBase58())
      joins.set(link.marketId, { group: groupsByAddress.get(link.group), link })
    }
    return joins
  } catch (err) {
    console.warn('[onchain] Failed to fetch market group sidecars:', (err as Error).message)
    return new Map()
  }
}

async function fetchMarketGroupJoin(
  program: any,
  marketId: number,
): Promise<MarketGroupJoin | undefined> {
  const accounts = program.account as MarketGroupAccountClients
  if (!accounts.marketGroupLink?.fetchNullable || !accounts.marketGroup?.fetchNullable) {
    return undefined
  }

  try {
    const [linkPda] = deriveMarketGroupLinkPda(marketId)
    const linkRaw = await accounts.marketGroupLink.fetchNullable(linkPda)
    if (!linkRaw) return undefined

    const link = anchorMarketGroupLinkToFE(linkRaw, linkPda.toBase58())
    const groupPda = new PublicKey(link.group)
    const groupRaw = await accounts.marketGroup.fetchNullable(groupPda)
    const group = groupRaw ? anchorMarketGroupToFE(groupRaw, groupPda.toBase58()) : undefined

    return { group, link }
  } catch (err) {
    console.warn('[onchain] Failed to fetch market group sidecar:', (err as Error).message)
    return undefined
  }
}

function applyMarketGroupJoin(market: Market, join: MarketGroupJoin | undefined): Market {
  if (!join) return market
  return {
    ...market,
    group: join.group,
    groupLink: join.link,
    groupKeyHash: join.group?.groupKeyHash,
    groupKind: join.group?.kind ?? join.link.groupKind,
    parentGroup: join.group?.parentGroup ?? undefined,
    timeframeSeconds: join.link.timeframeSeconds,
    // UI-only grouping key; provider gateway season_key remains pair/season/horizon.
    seasonKey: join.group
      ? `${join.group.kind}:${join.group.groupKeyHash}:${join.link.timeframeSeconds}`
      : undefined,
  }
}

export async function attachMarketGroups(program: any, markets: Market[]): Promise<Market[]> {
  if (markets.length === 0) return markets
  const joins = await fetchMarketGroupJoins(program)
  if (joins.size === 0) return markets

  return markets.map((market) => applyMarketGroupJoin(market, joins.get(market.marketId)))
}

export async function attachMarketGroup(program: any, market: Market): Promise<Market> {
  return applyMarketGroupJoin(market, await fetchMarketGroupJoin(program, market.marketId))
}

export async function getMode2Readiness(): Promise<Mode2Readiness> {
  const program = getReadOnlyProgram()
  const accounts = program.account as Mode2AccountClients
  const [protocolPda] = deriveProtocolPda()
  const [leverageConfigPda] = deriveLeverageConfigPda()
  const protocolClient = accounts.protocolState
  if (!protocolClient?.fetch) {
    throw new Error('ProtocolState account client is unavailable')
  }

  const protocolRaw = await protocolClient.fetch(protocolPda)
  const leverageEnabled = Boolean(protocolRaw.leverageEnabled)
  let leverageConfig: Mode2Readiness['leverageConfig'] = null

  if (accounts.leverageConfig?.fetchNullable) {
    const raw = await accounts.leverageConfig.fetchNullable(leverageConfigPda)
    leverageConfig = raw ? anchorLeverageConfigToFE(raw, leverageConfigPda.toBase58()) : null
  }

  let pairRiskStates: Mode2Readiness['pairRiskStates'] = []
  if (accounts.pairRiskState?.all) {
    const riskAccounts = await accounts.pairRiskState.all()
    pairRiskStates = riskAccounts.map((acc) =>
      anchorPairRiskStateToFE(acc.account, acc.publicKey.toBase58()),
    )
  }

  return {
    leverageEnabled,
    leverageConfig,
    pairRiskStates,
  }
}

export async function getMarkets(): Promise<Market[]> {
  const program = getReadOnlyProgram()
  let allMarkets: any[]
  try {
    allMarkets = await program.account.market.all()
  } catch (err) {
    // IDL/account layout mismatch — deployed program may be newer than IDL.
    // Return empty rather than crashing the whole page.
    console.warn('[onchain] Failed to fetch markets — IDL may be stale:', (err as Error).message)
    return []
  }

  const marketResults = await Promise.all(
    allMarkets.map(async (acc): Promise<Market | null> => {
      let raw: any
      let marketId = 0
      let market: Market

      try {
        raw = acc.account
        marketId = numericValue(raw.marketId, 'market.marketId')
        market = anchorMarketToFE(raw, String(marketId))
      } catch {
        // Skip accounts that can't be deserialized (layout mismatch)
        return null
      }

      const pairInfo = resolvePairLabel(raw.baseMint, raw.quoteMint)
      market.pair = pairInfo.pair
      market.base = pairInfo.base
      market.quote = pairInfo.quote

      return market
    }),
  )

  const markets = await attachMarketGroups(
    program,
    marketResults.filter((market): market is Market => market !== null),
  )
  return enrichMarketsWithProviderSeasonMetadata(markets)
}

export async function getMarket(id: string): Promise<Market> {
  const program = getReadOnlyProgram()
  const marketId = Number(id)
  const [marketPda] = deriveMarketPda(marketId)

  const raw: any = await program.account.market.fetch(marketPda)
  const market = anchorMarketToFE(raw, id)
  const eigenPolicy = await loadEigenCachePolicy(program, marketId, marketPda, raw)
  market.eigenCacheStatus = eigenPolicy.status

  const pairInfo = resolvePairLabel(raw.baseMint, raw.quoteMint)
  market.pair = pairInfo.pair
  market.base = pairInfo.base
  market.quote = pairInfo.quote

  market.paths = await fetchMarketPaths(program, {
    marketId,
    marketPda,
    raw,
    eigenCache: eigenPolicy.snapshot,
  })

  return enrichMarketWithProviderSeasonMetadata(await attachMarketGroup(program, market))
}

export async function getMarketPathPreviews(
  marketIds: readonly string[],
): Promise<Record<string, Market['paths']>> {
  const program = getReadOnlyProgram()
  const entries = await Promise.all(
    marketIds.map(async (id) => {
      const marketId = Number(id)
      const [marketPda] = deriveMarketPda(marketId)
      const raw: any = await program.account.market.fetch(marketPda)
      const eigenPolicy = await loadEigenCachePolicy(program, marketId, marketPda, raw)
      const paths = await fetchMarketPaths(program, {
        marketId,
        marketPda,
        raw,
        eigenCache: eigenPolicy.snapshot,
      })
      return [id, paths] as const
    }),
  )
  return Object.fromEntries(entries)
}

/**
 * Returns the connected wallet's first position on the given market — or
 * `null` when the wallet has no position there. A wallet can technically
 * hold multiple positions per market (one per path); use `getUserPositions`
 * + filter when you need them all. The single-position shape here is
 * what `MarketPage` consumes via `UserPositionCard`.
 */
export async function getUserPosition(
  marketId: string,
  wallet: PublicKey | null,
): Promise<UserPosition | null> {
  if (!wallet) return null
  const all = await getUserPositions(wallet)
  return all.find((p) => p.marketId === marketId) ?? null
}

/** Whether `exit_position` accepts this market right now: state plus the 80% trading cutoff. */
export function marketExitOpen(marketRaw: any, state: MarketState): boolean {
  return isMarketExitOpen({
    state,
    completedCheckpoints: numericValue(
      marketRaw.completedCheckpoints,
      'market.completedCheckpoints',
    ),
    totalCheckpoints: numericValue(marketRaw.totalCheckpoints, 'market.totalCheckpoints'),
  })
}

/** The settlement rake an exit or claim on this market pays: its override if set, else the protocol default. */
export function settleFeeBpsOf(marketRaw: any, protocolRaw: any): number {
  const override = marketRaw.feeSettleBpsOverride
  return override !== null && override !== undefined
    ? numericValue(override, 'market.feeSettleBpsOverride')
    : numericValue(protocolRaw.defaultFeeSettleBps, 'protocolState.defaultFeeSettleBps')
}

/**
 * Compute a user-facing "estimated payout" for a position. The on-chain
 * `position.final_payout` is initialized to 0 and only written by
 * `exit_position` / `claim`, so reading it directly would render $0
 * payout (and a -100% P&L) on every active and settled-but-unclaimed
 * row. Instead we derive a sensible per-state estimate:
 *
 *   - `claimed`   → realized `final_payout` from chain
 *   - `dissolved` → 0
 *   - `void`      → `collateral` (refund — `claim` returns the original wager)
 *   - else        → LMSR mark-to-market via `estimateLmsrExitPayout`,
 *                   which is the same closed-form `exit_position` uses on-chain
 *                   for the λ=0 tier. While the position can still exit
 *                   (`exitOpen`) the estimate is what Close would pay: the
 *                   mark capped at the collateral, less the settlement rake,
 *                   as `exit_position` computes it.
 *
 * Once exits are closed the LMSR mark is shown as is, gross of the settlement
 * rake — close enough for at-a-glance UI. Slippage tolerance on the actual
 * exit/claim still goes through the real on-chain computation.
 */
export function computeEstimatedPayout(args: {
  positionRaw: {
    collateral: { toNumber(): number }
    lmsrShares: { toNumber(): number }
    finalPayout: { toNumber(): number }
    claimed: boolean
  }
  pathDissolved: boolean
  pathIndex: number
  marketState: MarketState
  /** Whether the market still accepts exits; see `isMarketExitOpen`. */
  exitOpen: boolean
  /** Settlement rake in bps (`settleFeeBpsOf`); applied to the exit estimate while `exitOpen`. */
  settleFeeBps: number
  marketShareQuantitiesScaled: number[]
  marketLmsrAlphaScaled: number
  marketAmplitudesScaled: number[]
  marketPricingActiveMask?: number
  marketNumPaths: number
}): number {
  if (args.positionRaw.claimed) {
    return args.positionRaw.finalPayout.toNumber() / SCALE
  }
  if (args.pathDissolved) return 0
  if (args.marketState === 'void') {
    return args.positionRaw.collateral.toNumber() / SCALE
  }
  const sharesScaled = args.positionRaw.lmsrShares.toNumber() / SCALE
  if (sharesScaled <= 0) return 0
  const activeMask =
    args.marketPricingActiveMask !== undefined
      ? activeMaskFromPricingMask(args.marketPricingActiveMask, args.marketNumPaths)
      : args.marketAmplitudesScaled.slice(0, args.marketNumPaths).map((a) => a > 0)
  const mark = estimateLmsrExitPayout({
    shareQuantities: args.marketShareQuantitiesScaled,
    numPaths: args.marketNumPaths,
    lmsrAlpha: args.marketLmsrAlphaScaled,
    pathIndex: args.pathIndex,
    sharesScaled,
    activeMask,
  })
  if (args.exitOpen) {
    return estimateExitUserPayout({
      sellValue: mark,
      collateral: args.positionRaw.collateral.toNumber() / SCALE,
      feeBps: args.settleFeeBps,
    })
  }
  return mark
}

/**
 * Fetch a specific position for a connected wallet on a given market + path.
 */
export async function getPosition(
  marketId: number,
  wallet: PublicKey,
  pathIndex: number,
): Promise<UserPosition | null> {
  const program = getReadOnlyProgram()
  const [positionPda] = derivePositionPda(marketId, wallet, pathIndex)
  try {
    const positionRaw: any = await program.account.position.fetch(positionPda)
    const [marketPda] = deriveMarketPda(marketId)
    const marketRaw: any = await program.account.market.fetch(marketPda)
    const [pathPda] = derivePathPda(marketId, pathIndex)
    const pathRaw: any = await hydrateChunkedPath(
      program,
      await fetchPathOutcome(program, pathPda, { market: marketPda, marketId, pathIndex }),
    )
    const startTimeMs = numericValue(marketRaw.startTime, 'market.startTime') * 1000
    const checkpointInterval = numericValue(
      marketRaw.checkpointInterval,
      'market.checkpointInterval',
    )
    const path = anchorPathToFE(pathRaw, startTimeMs, checkpointInterval)
    applyDerivedPathDisplay(path)
    const pairInfo = resolvePairLabel(marketRaw.baseMint, marketRaw.quoteMint)
    const marketState = parseMarketState(marketRaw.state) as MarketState
    const numPaths = numericValue(marketRaw.numPaths, 'market.numPaths')
    const shareQuantitiesScaled = scaledArray(
      marketRaw.lmsrShareQuantities,
      numPaths,
      'market.lmsrShareQuantities',
    )
    const amplitudesScaled = scaledArray(marketRaw.amplitudes, numPaths, 'market.amplitudes')
    const lmsrAlphaScaled = numericValue(marketRaw.lmsrAlpha, 'market.lmsrAlpha') / SCALE
    const exitOpen = marketExitOpen(marketRaw, marketState)
    const protocolRaw: any = await program.account.protocolState.fetch(deriveProtocolPda()[0])
    const estimatedPayout = computeEstimatedPayout({
      positionRaw,
      pathDissolved: path.dissolved,
      pathIndex,
      marketState,
      exitOpen,
      settleFeeBps: settleFeeBpsOf(marketRaw, protocolRaw),
      marketShareQuantitiesScaled: shareQuantitiesScaled,
      marketLmsrAlphaScaled: lmsrAlphaScaled,
      marketAmplitudesScaled: amplitudesScaled,
      marketPricingActiveMask: numericValue(
        marketRaw.pricingActiveMask,
        'market.pricingActiveMask',
      ),
      marketNumPaths: numPaths,
    })
    return anchorPositionToFE(positionRaw, {
      marketIdNum: marketId,
      marketState,
      pair: pairInfo.pair,
      base: pairInfo.base,
      quote: pairInfo.quote,
      pathLabel: path.label,
      pathTone: path.tone,
      pathDissolved: path.dissolved,
      estimatedPayout,
      exitOpen,
    })
  } catch {
    // Account doesn't exist — user has no position on this path
    return null
  }
}

/**
 * Fetch all positions for a wallet across all markets.
 * Uses getProgramAccounts with a filter on the user pubkey field.
 *
 * Caches the per-market context (pair label, state) so we don't refetch
 * the Market account once per position when a user holds multiple
 * positions on the same market.
 */
export async function getUserPositions(wallet: PublicKey | null): Promise<UserPosition[]> {
  if (!wallet) return []
  const program = getReadOnlyProgram()

  // Position account layout: 8 (discriminator) + 32 (market) + 32 (user) + ...
  // Filter on user field at offset 40
  const accounts: any[] = await program.account.position.all([
    { memcmp: { offset: 40, bytes: wallet.toBase58() } },
  ])

  const positions: UserPosition[] = []
  interface MarketCacheEntry {
    marketIdNum: number
    marketState: MarketState
    exitOpen: boolean
    settleFeeBps: number
    pair: string
    base: string
    quote: string
    startTimeMs: number
    checkpointInterval: number
    numPaths: number
    shareQuantitiesScaled: number[]
    amplitudesScaled: number[]
    pricingActiveMask: number
    lmsrAlphaScaled: number
  }
  const marketCache = new Map<string, MarketCacheEntry | null>()
  // One ProtocolState read per call, and only when there is a market to price.
  let protocolRead: Promise<any> | undefined
  const protocolState = () =>
    (protocolRead ??= program.account.protocolState.fetch(deriveProtocolPda()[0]))
  const pathCache = new Map<
    string,
    { label: string; tone: ReturnType<typeof deriveTone>; dissolved: boolean }
  >()

  for (const acc of accounts) {
    const raw = acc.account
    const pathIndex = raw.pathIndex as number
    const marketPubkey = raw.market as PublicKey
    const marketKey = marketPubkey.toBase58()

    let mkt = marketCache.get(marketKey)
    if (mkt === undefined) {
      try {
        const marketRaw: any = await program.account.market.fetch(marketPubkey)
        const pairInfo = resolvePairLabel(marketRaw.baseMint, marketRaw.quoteMint)
        const numPaths = numericValue(marketRaw.numPaths, 'market.numPaths')
        const marketState = parseMarketState(marketRaw.state) as MarketState
        mkt = {
          marketIdNum: numericValue(marketRaw.marketId, 'market.marketId'),
          marketState,
          exitOpen: marketExitOpen(marketRaw, marketState),
          settleFeeBps: settleFeeBpsOf(marketRaw, await protocolState()),
          pair: pairInfo.pair,
          base: pairInfo.base,
          quote: pairInfo.quote,
          startTimeMs: numericValue(marketRaw.startTime, 'market.startTime') * 1000,
          checkpointInterval: numericValue(
            marketRaw.checkpointInterval,
            'market.checkpointInterval',
          ),
          numPaths,
          shareQuantitiesScaled: scaledArray(
            marketRaw.lmsrShareQuantities,
            numPaths,
            'market.lmsrShareQuantities',
          ),
          amplitudesScaled: scaledArray(marketRaw.amplitudes, numPaths, 'market.amplitudes'),
          pricingActiveMask: numericValue(marketRaw.pricingActiveMask, 'market.pricingActiveMask'),
          lmsrAlphaScaled: numericValue(marketRaw.lmsrAlpha, 'market.lmsrAlpha') / SCALE,
        }
        marketCache.set(marketKey, mkt)
      } catch {
        marketCache.set(marketKey, null)
        continue
      }
    }
    if (!mkt) continue

    const pathKey = `${mkt.marketIdNum}-${pathIndex}`
    let pathInfo = pathCache.get(pathKey)
    if (!pathInfo) {
      try {
        const [pathPda] = derivePathPda(mkt.marketIdNum, pathIndex)
        const [marketPda] = deriveMarketPda(mkt.marketIdNum)
        const pathRaw: any = await hydrateChunkedPath(
          program,
          await fetchPathOutcome(program, pathPda, {
            market: marketPda,
            marketId: mkt.marketIdNum,
            pathIndex,
          }),
        )
        const path = anchorPathToFE(pathRaw, mkt.startTimeMs, mkt.checkpointInterval)
        const tone = applyDerivedPathDisplay(path)
        pathInfo = { label: path.label, tone, dissolved: path.dissolved }
      } catch {
        // The keeper's `close_path_outcome` rent-reclaim sweep closes
        // PathOutcome PDAs once a market reaches a terminal state. The
        // user's Position PDA still exists and may still be claimable, so
        // we degrade gracefully with a stub label instead of dropping
        // the row from the portfolio. `dissolved=false` keeps the row
        // eligible for the Claim/Reclaim button.
        pathInfo = {
          label: `Path ${String.fromCharCode(65 + pathIndex)}`,
          tone: 'neutral' as const,
          dissolved: false,
        }
      }
      pathCache.set(pathKey, pathInfo)
    }

    const estimatedPayout = computeEstimatedPayout({
      positionRaw: raw,
      pathDissolved: pathInfo.dissolved,
      pathIndex,
      marketState: mkt.marketState,
      exitOpen: mkt.exitOpen,
      settleFeeBps: mkt.settleFeeBps,
      marketShareQuantitiesScaled: mkt.shareQuantitiesScaled,
      marketLmsrAlphaScaled: mkt.lmsrAlphaScaled,
      marketAmplitudesScaled: mkt.amplitudesScaled,
      marketPricingActiveMask: mkt.pricingActiveMask,
      marketNumPaths: mkt.numPaths,
    })

    positions.push(
      anchorPositionToFE(raw, {
        marketIdNum: mkt.marketIdNum,
        marketState: mkt.marketState,
        pair: mkt.pair,
        base: mkt.base,
        quote: mkt.quote,
        pathLabel: pathInfo.label,
        pathTone: pathInfo.tone,
        pathDissolved: pathInfo.dissolved,
        estimatedPayout,
        exitOpen: mkt.exitOpen,
      }),
    )
  }

  // `getProgramAccounts` ordering isn't part of the API. Sort by
  // (marketIdNum, pathIndex) so the portfolio and `useUserPosition`'s
  // first-match semantics are stable across polls.
  positions.sort((a, b) => a.marketIdNum - b.marketIdNum || a.pathIndex - b.pathIndex)

  return positions
}
