import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import React from 'react'
import { PublicKey } from '@solana/web3.js'
import { useWalletStore } from '@/stores/walletStore'

// The Mode 2 switch, off unless a test turns it on
const flags = vi.hoisted(() => ({ mode2: false }))

// Mock env config before any other imports
vi.mock('@/env/env.config', () => ({
  env: {
    APP_ENV: 'test',
    APP_API_BASE_URL: '',
    APP_HERMES_URL: 'https://hermes.pyth.network',
    APP_RPC_URL: 'https://api.mainnet-beta.solana.com',
    APP_NETWORK: 'mainnet',
    APP_PROGRAM_ID: 'LhDfCNTdm8Xr5cpEaSCfVSsbReA8muHFsS8zgjJn7Kk',
    APP_ADMIN_WALLETS: [],
    get APP_MODE2_TRADING() {
      return flags.mode2
    },
    APP_SUPABASE_URL: 'http://127.0.0.1:54321',
    APP_SUPABASE_ANON_KEY: 'test-anon-key',
  },
}))

// The Mode 2 reads as the hooks return them: the market view, the forecasts and the position summary
const mode2 = vi.hoisted(() => ({
  view: undefined as Mode2MarketView | null | undefined,
  forecasts: undefined as Mode2Forecasts | null | undefined,
  summary: null as PositionSummary | null,
}))
vi.mock('@/features/mode2/api', () => ({
  ADMIT_FEE_LAMPORTS: 20_000,
  useMode2Market: () => ({ data: mode2.view }),
  useMode2Forecasts: () => ({ data: mode2.forecasts }),
  useWalletFunds: () => ({ lamports: null, rentLamports: null }),
  useOpenMode2Positions: () => ({ mutate: vi.fn(), isPending: false }),
}))
vi.mock('@/features/mode2/useMode2Position', () => ({
  useMode2Position: () => mode2.summary,
}))

// Mock @visx/responsive ParentSize — jsdom has no layout engine, reports 0x0
vi.mock('@visx/responsive', () => ({
  ParentSize: ({
    children,
  }: {
    children: (args: { width: number; height: number }) => React.ReactNode
  }) => children({ width: 800, height: 400 }),
}))

// Mock useParams and Link so MarketPage can render without the full TanStack Router tree
vi.mock('@tanstack/react-router', async () => {
  const actual =
    await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router')
  return {
    ...actual,
    useParams: vi.fn(() => ({ id: 'btc' })),
    Link: ({
      children,
      params,
      to,
      className,
      search,
      ...rest
    }: {
      children: React.ReactNode
      params?: Record<string, string>
      to: string
      className?: string
      search?: Record<string, unknown>
    }) => {
      const href =
        params?.groupKeyHash && to === '/markets/group/$groupKeyHash'
          ? `/markets/group/${params.groupKeyHash}`
          : to
      const searchString = search
        ? new URLSearchParams(
            Object.entries(search).flatMap(([key, value]) =>
              value == null ? [] : [[key, String(value)]],
            ),
          ).toString()
        : ''
      return (
        <a
          href={`${href}${searchString ? `?${searchString}` : ''}`}
          className={className}
          {...rest}
        >
          {children}
        </a>
      )
    },
  }
})

// Mock useMarket to return deterministic data without hitting the mock backend
vi.mock('@/lib/api/hooks', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/hooks')>('@/lib/api/hooks')
  return {
    ...actual,
    useMarket: vi.fn(),
    useMode2Readiness: vi.fn(),
    useUserPosition: vi.fn(),
  }
})

const claimMutateMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/solana/transactions', () => ({
  PathRelayError: class PathRelayError extends Error {
    intentPda: string
    nonce: number
    expiresAt: number

    constructor(message: string) {
      super(message)
      this.intentPda = ''
      this.nonce = 0
      this.expiresAt = 0
    }
  },
  useAddPath: () => ({
    mutateAsync: vi.fn(async ({ pathIndex }: { pathIndex: number }) => ({
      sig: 'test-sig',
      pathIndex,
    })),
    isPending: false,
  }),
  useCancelPathUpload: () => ({ mutateAsync: vi.fn(), isPending: false }),
  usePlaceBatchWager: () => ({
    mutate: vi.fn(),
    isPending: false,
    isError: false,
    error: null,
  }),
  useClaim: () => ({
    mutate: claimMutateMock,
    isPending: false,
    isError: false,
    error: null,
  }),
}))

vi.mock('@/lib/solana/program', () => ({
  useProgram: () => null,
}))

// Mock usePriceFeed so no live price stream is opened
const usePriceFeedSpy = vi.fn()
vi.mock('@/lib/price', async () => {
  const actual = await vi.importActual<typeof import('@/lib/price')>('@/lib/price')
  return {
    ...actual,
    usePriceFeed: (...args: unknown[]) => usePriceFeedSpy(...args),
  }
})

// Mock usePriceHistory so tests don't hit the network; the spy records the interval asked for
const usePriceHistoryMock = vi.hoisted(() =>
  vi.fn((_args: { pair: string | null; interval: string }) => ({
    data: undefined,
    isLoading: false,
    isError: false,
    error: null,
    isSuccess: false,
    fetchStatus: 'idle',
    isFetchingOlder: false,
    hasMoreHistory: true,
    fetchOlder: () => {},
  })),
)
vi.mock('@/lib/price/usePriceHistory', () => ({
  usePriceHistory: usePriceHistoryMock,
  useLazyHistoryTrigger: () => () => {},
}))

// Settled checkpoint prices come from chain; the page reads them through this hook
const useCheckpointPricesMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api/checkpointPrices', () => ({
  useCheckpointPrices: useCheckpointPricesMock,
}))

// Mock wallet-adapter-react-ui so ConnectGate can render without the provider tree
const setVisible = vi.fn()
vi.mock('@solana/wallet-adapter-react-ui', () => ({
  useWalletModal: () => ({ setVisible, visible: false }),
}))

const useMarketParticipantsMock = vi.hoisted(() => vi.fn())
vi.mock('@/features/market/useMarketParticipants', () => ({
  useMarketParticipants: useMarketParticipantsMock,
}))

// MarketPage now renders <MarketComments> which calls useSupabaseAuth + useComments.
// Stub them at the module boundary so the test harness does not need to mount
// a real SupabaseAuthProvider tree (which itself depends on the wallet adapter).
vi.mock('@/lib/supabase/hooks', () => ({
  useSupabaseAuth: () => ({
    status: 'idle',
    jwt: null,
    wallet: null,
    expiresAt: null,
    authenticate: vi.fn(),
    signOut: vi.fn(),
  }),
  useComments: () => ({ data: [], isLoading: false, error: null }),
  usePostComment: () => ({
    mutate: vi.fn(),
    isPending: false,
    error: null,
  }),
  useDeleteComment: () => ({
    mutate: vi.fn(),
    isPending: false,
    error: null,
  }),
  useProfiles: () => ({ data: {}, isLoading: false, error: null }),
  getProfileImageUrl: (path: string | null) => (path ? `https://mock-storage/${path}` : null),
  useDrawBroadcast: () => ({ liveDraws: {} }),
  usePublishDrawFrame: () => () => {},
}))

import { useParams } from '@tanstack/react-router'
import { MarketPage } from '@/routes/pages/MarketPage'
import {
  FIXTURE_MARKET_ID,
  FIXTURE_START_MS,
  makeGroup,
  makeView,
} from '@/features/mode2/__tests__/fixtures'
import type { PositionSummary } from '@/features/mode2/position'
import type { Mode2Forecasts, Mode2MarketView } from '@/features/mode2/types'
import { PYTH_FEED_IDS } from '@/lib/pyth/feedIds'
import { useDrawingStore } from '@/stores/drawingStore'
import { usePriceStore } from '@/stores/priceStore'
import type { Market, PredictionPath, UserPosition } from '@/types/market'

const TEST_MARKET = {
  id: 'btc',
  marketId: 7,
  pair: 'BTC/USDC',
  base: 'BTC',
  quote: 'USDC',
  baseMint: '3BZPwbcqB5kKScF3TEXxwNfx5ipV13kbRVDvfVp5c6fv',
  quoteMint: '6xz4EVw6rYFnfJwgumXsBt28xgjvKjpAWpwzdvPUJkhz',
  vault: '11111111111111111111111111111111',
  state: 'active' as const,
  pool: 248_901,
  traders: 1204,
  startTime: Date.now() - 7 * 24 * 60 * 60 * 1000,
  endTime: Date.now() + 7 * 24 * 60 * 60 * 1000,
  checkpointInterval: 3600,
  completedCheckpoints: 168,
  totalCheckpoints: 336,
  leverageEnabled: true,
  maxLeverage: 25,
  entryFeeBps: 150,
  history: [{ time: Date.now() - 60_000, value: 72800 }],
  paths: [],
  numPaths: 0,
  amplitudes: [],
  lmsrShareQuantities: [],
  lmsrAlpha: 100,
  lambda: 0.1,
  decoherenceRate: 0.01,
  minimumProbability: 0,
  nudgeRate: 0.05,
  pathMaxAge: 0,
  pathsScored: 0,
  pathsDissolved: 0,
}

type TestMarketOverride = Partial<Market & { paths: PredictionPath[] }>

function makePath(overrides: Partial<PredictionPath> = {}): PredictionPath {
  return {
    id: 'path-0',
    label: 'Path A',
    tone: 'bull',
    origin: 'ai',
    multiplier: 1.25,
    data: [
      { time: TEST_MARKET.startTime, value: 72_800 },
      { time: TEST_MARKET.endTime, value: 74_000 },
    ],
    pathIndex: 0,
    predictedPrices: [72_800, 74_000],
    numCheckpoints: 2,
    generationTimestamp: Date.now(),
    creator: '',
    cumulativeAction: 0,
    compositeScore: 0,
    peakAmplitude: 0,
    amplitudeAtDecoherence: 0,
    dissolved: false,
    dissolvedAtCheckpoint: 0,
    checkpointsProcessed: 0,
    createdAtCheckpoint: 0,
    firstActiveCheckpoint: 0,
    totalWagered: 0,
    totalLeveragedExposure: 0,
    lmsrSharesOutstanding: 0,
    totalTimeWeightedExposure: 0,
    currentImpliedProbability: 0,
    initialAmplitude: 0,
    ...overrides,
  }
}

function renderMarketPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <MarketPage />
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  flags.mode2 = false
  mode2.view = undefined
  mode2.forecasts = undefined
  mode2.summary = null
  useDrawingStore.setState({ state: { phase: 'idle' }, totalCheckpoints: 0 })
  usePriceStore.setState({ ticks: {}, feeds: {}, levels: {}, trails: {} })
  usePriceFeedSpy.mockClear()
  usePriceHistoryMock.mockClear()
  vi.mocked(useParams).mockReturnValue({ id: 'btc' } as never)
  useCheckpointPricesMock.mockReturnValue([])
  claimMutateMock.mockClear()
  setVisible.mockClear()
  useMarketParticipantsMock.mockReturnValue({
    data: { participants: [], totalParticipants: 0 },
    isLoading: false,
    error: null,
  })
  useWalletStore.setState({
    publicKey: null,
    connected: false,
    connecting: false,
    wrongNetwork: false,
    cluster: null,
  })
  const { useMarket } = await import('@/lib/api/hooks')
  ;(useMarket as ReturnType<typeof vi.fn>).mockReturnValue({
    data: TEST_MARKET,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  })
  const { useUserPosition } = await import('@/lib/api/hooks')
  ;(useUserPosition as ReturnType<typeof vi.fn>).mockReturnValue({
    data: null,
    isLoading: false,
    isError: false,
  })
  const { useMode2Readiness } = await import('@/lib/api/hooks')
  ;(useMode2Readiness as ReturnType<typeof vi.fn>).mockReturnValue({
    data: {
      leverageEnabled: false,
      leverageConfig: null,
      pairRiskStates: [],
    },
    isLoading: false,
    isError: false,
  })
})

async function selectMarketParams(_user: ReturnType<typeof userEvent.setup>) {
  // Duration / checkpoint-interval pickers were removed when markets moved
  // on-chain — params now come from the loaded Market account. No-op kept so
  // existing call sites stay readable as "set up market params before draw".
  return Promise.resolve()
}

async function setMarketState(
  state: 'pending' | 'active' | 'sampling' | 'settling' | 'maturing' | 'settled' | 'void',
  overrides: TestMarketOverride = {},
) {
  const { useMarket } = await import('@/lib/api/hooks')
  ;(useMarket as ReturnType<typeof vi.fn>).mockReturnValue({
    data: { ...TEST_MARKET, state, ...overrides },
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  })
}

function connectWallet() {
  useWalletStore.setState({
    publicKey: new PublicKey('11111111111111111111111111111111'),
    connected: true,
    connecting: false,
    wrongNetwork: false,
    cluster: 'devnet',
  })
}

describe('MarketPage', () => {
  it('links grouped markets back to their market group', async () => {
    const groupKeyHash = 'ab'.repeat(32)
    await setMarketState('active', {
      groupKeyHash,
      groupKind: 'season',
    })

    renderMarketPage()

    expect(screen.getByRole('link', { name: /btc\/usdc season/i })).toHaveAttribute(
      'href',
      `/markets/group/${groupKeyHash}`,
    )
  })

  it('does not render a group context link for flat markets', async () => {
    await setMarketState('active', {
      groupKeyHash: undefined,
      groupKind: undefined,
    })

    renderMarketPage()

    expect(screen.queryByRole('link', { name: /season/i })).not.toBeInTheDocument()
  })

  it('market page header shows the price, the change since start and the dot', () => {
    const feedId = PYTH_FEED_IDS['BTC/USDC']
    const now = Date.now()
    usePriceStore.setState({
      ticks: { [feedId]: { time: now, value: 73_500, publishTime: Math.floor(now / 1000) } },
      feeds: { [feedId]: { status: 'live', leveled: true, levelAgeSec: 20 } },
    })
    // Checkpoint 0 settled at 70,000; the fixture's history (72,800) is not the baseline
    useCheckpointPricesMock.mockReturnValue([
      { index: 0, time: TEST_MARKET.startTime, price: 70_000 },
      { index: 1, time: TEST_MARKET.startTime + 3_600_000, price: 71_000 },
    ])

    renderMarketPage()

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('73,500.00')
    expect(screen.getByText('+5.00%')).toBeInTheDocument()
    expect(screen.getByText(/since start/i)).toBeInTheDocument()
    expect(
      screen.getByTitle(
        "Live price from Coinbase trades, kept on Pyth's level. Markets settle on Pyth.",
      ),
    ).toHaveTextContent('Live')
  })

  it('opens the live price feed on mount for the current market pair', () => {
    renderMarketPage()
    expect(usePriceFeedSpy).toHaveBeenCalled()
    // The feedId passed should be the BTC/USDC feed from PYTH_FEED_IDS
    expect((usePriceFeedSpy.mock.calls[0] as unknown[])[0]).toMatch(/^0x[a-f0-9]+$/)
  })

  it('the market page opens short markets on one-minute candles', async () => {
    const HOUR_MS = 60 * 60 * 1000
    const DAY_MS = 24 * HOUR_MS
    for (const [durationMs, interval, label] of [
      [HOUR_MS, '1m', '1M'],
      [3 * DAY_MS, '5m', '5M'],
      [30 * DAY_MS, '1h', '1H'],
    ] as const) {
      const startTime = Date.now() - durationMs / 2
      await setMarketState('active', { startTime, endTime: startTime + durationMs })
      const { unmount } = renderMarketPage()

      expect(screen.getByRole('tab', { name: label, selected: true })).toBeInTheDocument()
      expect(usePriceHistoryMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ pair: 'BTC/USDC', interval }),
      )
      unmount()
    }
  })

  it("steps the opening interval up once the market started before that interval's history", async () => {
    const HOUR_MS = 60 * 60 * 1000
    const DAY_MS = 24 * HOUR_MS
    // The pipeline holds 1m candles for a day, 5m for 30 days, 1h for 90 days, 1d for a year.
    for (const [durationMs, ageMs, interval, label] of [
      [HOUR_MS, 2 * DAY_MS, '5m', '5M'],
      [HOUR_MS, 40 * DAY_MS, '1h', '1H'],
      [3 * DAY_MS, 40 * DAY_MS, '1h', '1H'],
      [HOUR_MS, 100 * DAY_MS, '1d', '1D'],
      [30 * DAY_MS, 100 * DAY_MS, '1d', '1D'],
    ] as const) {
      const startTime = Date.now() - ageMs
      await setMarketState('settled', { startTime, endTime: startTime + durationMs })
      const { unmount } = renderMarketPage()

      expect(screen.getByRole('tab', { name: label, selected: true })).toBeInTheDocument()
      expect(usePriceHistoryMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ pair: 'BTC/USDC', interval }),
      )
      unmount()
    }
  })

  it("keeps the user's interval for the market and opens the next market on its own", async () => {
    const user = userEvent.setup()
    const HOUR_MS = 60 * 60 * 1000
    const hourly = { startTime: Date.now() - HOUR_MS / 2, endTime: Date.now() + HOUR_MS / 2 }
    await setMarketState('active', hourly)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    // A fresh element each time, so a rerender renders the page again rather than bailing out
    const page = () => (
      <QueryClientProvider client={queryClient}>
        <MarketPage />
      </QueryClientProvider>
    )
    const { rerender } = render(page())

    await user.click(screen.getByRole('tab', { name: '15M' }))
    expect(screen.getByRole('tab', { name: '15M', selected: true })).toBeInTheDocument()
    expect(usePriceHistoryMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ interval: '15m' }),
    )

    // A refetch hands the page a new market object for the same market: the choice stays.
    await setMarketState('active', { ...hourly, pool: 250_000 })
    rerender(page())
    expect(screen.getByRole('tab', { name: '15M', selected: true })).toBeInTheDocument()

    // Navigating to another market keeps the page mounted; that market opens on its own default.
    vi.mocked(useParams).mockReturnValue({ id: 'eth' } as never)
    const monthStart = Date.now() - 10 * 24 * HOUR_MS
    await setMarketState('active', {
      id: 'eth',
      startTime: monthStart,
      endTime: monthStart + 30 * 24 * HOUR_MS,
    })
    rerender(page())
    expect(screen.getByRole('tab', { name: '1H', selected: true })).toBeInTheDocument()
    expect(usePriceHistoryMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ interval: '1h' }),
    )
  })

  it('wires the "+ Draw Custom Path" button to drawingStore.enterDrawMode', async () => {
    const user = userEvent.setup()
    renderMarketPage()
    await selectMarketParams(user)
    const btn = screen.getByRole('button', { name: /draw custom path/i })
    await user.click(btn)
    expect(useDrawingStore.getState().state.phase).toBe('drawMode')
  })

  it('prefills elapsed checkpoints before drawing in an active market', async () => {
    const user = userEvent.setup()
    renderMarketPage()
    await selectMarketParams(user)
    await user.click(screen.getByRole('button', { name: /draw custom path/i }))

    const state = useDrawingStore.getState().state
    if (state.phase !== 'drawMode') throw new Error('expected drawMode')
    expect(state.values.slice(0, TEST_MARKET.completedCheckpoints).every((v) => v === 72_800)).toBe(
      true,
    )
    expect(state.values[TEST_MARKET.completedCheckpoints]).toBeNull()
  })

  it('changes the button label to Cancel after entering draw mode', async () => {
    const user = userEvent.setup()
    renderMarketPage()
    await selectMarketParams(user)
    await user.click(screen.getByRole('button', { name: /draw custom path/i }))
    expect(screen.getByRole('button', { name: /^cancel$/i })).toBeInTheDocument()
  })

  it('exits draw mode when Cancel is clicked', async () => {
    const user = userEvent.setup()
    renderMarketPage()
    await selectMarketParams(user)
    await user.click(screen.getByRole('button', { name: /draw custom path/i }))
    // Button label was shortened from "Cancel Drawing" → "Cancel" in the
    // post-redesign wager panel.
    await user.click(screen.getByRole('button', { name: /^cancel$/i }))
    expect(useDrawingStore.getState().state.phase).toBe('idle')
  })

  it('exits draw mode on unmount (cleanup)', () => {
    const { unmount } = renderMarketPage()
    useDrawingStore.getState().enterDrawMode(48)
    expect(useDrawingStore.getState().state.phase).toBe('drawMode')
    unmount()
    expect(useDrawingStore.getState().state.phase).toBe('idle')
  })

  it('displays live price from the price store tick when available (CHART-01)', async () => {
    usePriceStore.setState({
      ticks: {
        // BTC/USDC feed id from feedIds.ts
        '0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43': {
          time: Date.now(),
          value: 72856.43,
          publishTime: Math.floor(Date.now() / 1000),
        },
      },
    })
    renderMarketPage()
    // Header H1 should contain the live tick with cents precision.
    await waitFor(() => {
      expect(screen.getByText('72,856.43')).toBeInTheDocument()
    })
  })

  it('renders elapsed market time as a circular progress indicator', async () => {
    const now = Date.UTC(2026, 4, 14, 12)
    vi.useFakeTimers()
    vi.setSystemTime(now)

    try {
      await setMarketState('active', {
        startTime: now - 60 * 60 * 1000,
        endTime: now + 60 * 60 * 1000,
        checkpointInterval: 3600,
        totalCheckpoints: 3,
        completedCheckpoints: 1,
      })

      renderMarketPage()

      const progress = screen.getByRole('progressbar', { name: /market progress/i })
      expect(progress).toHaveAttribute('aria-valuenow', '50')
      expect(progress).toHaveAttribute('aria-valuetext', '50% elapsed')
    } finally {
      vi.useRealTimers()
    }
  })
  // DRAW-09: desktop-only drawing gate.
  it('draw button wrapper has desktop-first "block md:hidden" classes (DRAW-09)', () => {
    renderMarketPage()
    const wrapper = screen.getByTestId('draw-button-wrapper')
    expect(wrapper.className).toMatch(/(^|\s)block($|\s)/)
    expect(wrapper.className).toMatch(/md:hidden/)
    expect(wrapper.className).not.toMatch(/(^|\s)hidden($|\s)/)
    expect(wrapper.className).not.toMatch(/md:block/)
  })

  it('"Drawing requires desktop" notice has desktop-first "hidden md:block" classes (DRAW-09)', () => {
    renderMarketPage()
    const notice = screen.getByTestId('drawing-desktop-notice')
    expect(notice).toHaveTextContent(/drawing requires desktop/i)
    expect(notice.className).toMatch(/(^|\s)hidden($|\s)/)
    expect(notice.className).toMatch(/md:block/)
    expect(notice.className).not.toMatch(/(^|\s)block($|\s)/)
    expect(notice.className).not.toMatch(/md:hidden/)
  })
})

describe('MarketPage state-gated controls', () => {
  // Wager panel is detected via the "Collateral" label (unique to the wager
  // panel — appears next to the collateral Input).
  const wagerPanelQuery = () => screen.queryByText(/^collateral$/i)

  it('mounts the wager panel when market.state is Active (MARKET-04)', async () => {
    await setMarketState('active')
    renderMarketPage()
    expect(wagerPanelQuery()).toBeInTheDocument()
  })

  it('joins Mode 2 pair risk by market mints instead of display pair labels', async () => {
    const baseMint = 'So11111111111111111111111111111111111111112'
    const quoteMint = 'BPFLoader1111111111111111111111111111111111'
    await setMarketState('active', {
      leverageEnabled: false,
      pair: 'SOL/USDC',
      base: 'SOL',
      quote: 'USDC',
      baseMint,
      quoteMint,
    })
    const { useMode2Readiness } = await import('@/lib/api/hooks')
    ;(useMode2Readiness as ReturnType<typeof vi.fn>).mockReturnValue({
      data: {
        leverageEnabled: false,
        leverageConfig: { status: 'accepted' },
        pairRiskStates: [
          {
            address: 'pair-risk',
            authority: 'authority',
            baseMint,
            quoteMint,
            status: 'drainOnly',
            maxPairLeveragedOi: 100_000,
            maxLeverage: 5,
            bufferTargetBps: 2500,
            bufferDrainThresholdBps: 1500,
            bufferReopenThresholdBps: 3000,
            lastStatusChange: 0,
            configHash: '00'.repeat(32),
          },
        ],
      },
      isLoading: false,
      isError: false,
    })

    renderMarketPage()

    expect(screen.getByText('Leverage unavailable')).toBeInTheDocument()
    expect(screen.getByText('SOL/BPFL… · Drain Only')).toBeInTheDocument()
    expect(screen.queryByText('No pair sidecar')).not.toBeInTheDocument()
  })

  it('does not render Mode 2 readiness loading or failure as confirmed missing state', async () => {
    await setMarketState('active', { leverageEnabled: false })
    const { useMode2Readiness } = await import('@/lib/api/hooks')
    ;(useMode2Readiness as ReturnType<typeof vi.fn>).mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
    })
    const { rerender } = renderMarketPage()

    expect(screen.getAllByText('Loading').length).toBeGreaterThan(0)
    expect(screen.queryByText('Missing')).not.toBeInTheDocument()
    expect(screen.queryByText('No pair sidecar')).not.toBeInTheDocument()
    ;(useMode2Readiness as ReturnType<typeof vi.fn>).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
    })
    rerender(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MarketPage />
      </QueryClientProvider>,
    )

    expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0)
    expect(screen.queryByText('Missing')).not.toBeInTheDocument()
  })

  it('mounts the wager panel when market.state is Sampling before the wagering cutoff (MARKET-04)', async () => {
    await setMarketState('sampling')
    renderMarketPage()
    expect(wagerPanelQuery()).toBeInTheDocument()
  })

  it('does NOT mount the wager panel when market.state is Sampling at the wagering cutoff (MARKET-04)', async () => {
    await setMarketState('sampling', { completedCheckpoints: 269 })
    renderMarketPage()
    expect(wagerPanelQuery()).not.toBeInTheDocument()
  })

  it('mounts the wager panel when market.state is Pending so users see the form behind the AI loader (MARKET-04)', async () => {
    // Pending markets used to mount a standalone PendingPathsBanner
    // aside instead of the wager panel; that left a big empty rail
    // for the duration of AI path generation. The current behavior
    // mounts the same wager rail chrome as wager-open markets — controls
    // disabled by the shared wagering-open gate
    // that) and the path-list slot is replaced by a heart-pulse
    // loader. Net: users see the bet they'll place rather than an
    // empty waiting room.
    await setMarketState('pending')
    renderMarketPage()
    expect(wagerPanelQuery()).toBeInTheDocument()
  })

  it('does NOT mount the wager panel when market.state is Settling (MARKET-04)', async () => {
    await setMarketState('settling')
    renderMarketPage()
    expect(wagerPanelQuery()).not.toBeInTheDocument()
  })

  it('does NOT mount the wager panel when market.state is Maturing (MARKET-04)', async () => {
    await setMarketState('maturing')
    renderMarketPage()
    expect(wagerPanelQuery()).not.toBeInTheDocument()
  })

  it('does NOT mount the wager panel when market.state is Settled (MARKET-04)', async () => {
    await setMarketState('settled')
    renderMarketPage()
    expect(wagerPanelQuery()).not.toBeInTheDocument()
  })

  it('does NOT mount the wager panel when market.state is Void (MARKET-04)', async () => {
    await setMarketState('void')
    renderMarketPage()
    expect(wagerPanelQuery()).not.toBeInTheDocument()
  })

  it('mounts the claim button only when market.state is Settled (MARKET-04)', async () => {
    await setMarketState('settled')
    const { unmount } = renderMarketPage()
    // Claim button slot: connect-wallet prompt (disconnected) OR "Claim" CTA (connected)
    expect(screen.getByText(/market has settled\. claim your payout below/i)).toBeInTheDocument()
    unmount()

    await setMarketState('active')
    renderMarketPage()
    expect(
      screen.queryByText(/market has settled\. claim your payout below/i),
    ).not.toBeInTheDocument()
  })

  it('does not expose a claim transaction when a connected wallet has no settled position', async () => {
    await setMarketState('settled')
    act(() => connectWallet())

    renderMarketPage()

    expect(screen.queryByRole('button', { name: /^claim$/i })).not.toBeInTheDocument()
  })

  it('claims with the loaded position path index instead of deriving a fallback path', async () => {
    await setMarketState('settled')
    act(() => connectWallet())
    const { useUserPosition } = await import('@/lib/api/hooks')
    const position: UserPosition = {
      id: '7-3',
      marketId: '7',
      marketIdNum: 7,
      marketState: 'settled',
      pair: 'BTC/USDC',
      base: 'BTC',
      quote: 'USDC',
      pathId: 'path-3',
      pathIndex: 3,
      pathLabel: 'Path D',
      pathTone: 'bear',
      collateral: 25,
      leverage: 1,
      exposure: 25,
      entryMultiplier: 1,
      entryTime: 0,
      estimatedPayout: 31,
      exitOpen: false,
      dissolved: false,
      claimed: false,
    }
    ;(useUserPosition as ReturnType<typeof vi.fn>).mockReturnValue({
      data: position,
      isLoading: false,
      isError: false,
    })

    renderMarketPage()
    await userEvent.setup().click(screen.getByRole('button', { name: /^claim$/i }))

    expect(claimMutateMock).toHaveBeenCalledWith({ marketId: 7, pathIndex: 3 })
  })

  it.each(['settling', 'maturing', 'settled', 'void'] as const)(
    "shows the user's position card once when the market is %s",
    async (state) => {
      await setMarketState(state)
      act(() => connectWallet())
      const { useUserPosition } = await import('@/lib/api/hooks')
      const position: UserPosition = {
        id: '7-3',
        marketId: '7',
        marketIdNum: 7,
        marketState: state,
        pair: 'BTC/USDC',
        base: 'BTC',
        quote: 'USDC',
        pathId: 'path-3',
        pathIndex: 3,
        pathLabel: 'Path D',
        pathTone: 'bear',
        collateral: 25,
        leverage: 1,
        exposure: 25,
        entryMultiplier: 1,
        entryTime: 0,
        estimatedPayout: 31,
        exitOpen: false,
        dissolved: false,
        claimed: false,
      }
      ;(useUserPosition as ReturnType<typeof vi.fn>).mockReturnValue({
        data: position,
        isLoading: false,
        isError: false,
      })

      renderMarketPage()

      expect(screen.getAllByText('Your Position')).toHaveLength(1)
    },
  )

  it('mounts the maturity countdown card only when market.state is Maturing (MARKET-04)', async () => {
    await setMarketState('maturing')
    const { unmount } = renderMarketPage()
    // Countdown card has the unique body copy:
    expect(screen.getByText(/market is in the maturity review window/i)).toBeInTheDocument()
    unmount()

    await setMarketState('settled')
    renderMarketPage()
    expect(screen.queryByText(/market is in the maturity review window/i)).not.toBeInTheDocument()
  })

  it('renders the MarketStateBadge as Active for sampling markets before the wagering cutoff', async () => {
    await setMarketState('sampling')
    renderMarketPage()
    // The badge was simplified to render only the label (no descriptive prose).
    // STATE_PROSE remains exported for any future surface that wants it.
    expect(screen.getByText(/Active/i)).toBeInTheDocument()
  })

  it('renders the MarketStateBadge as Sampling once the wagering cutoff is reached', async () => {
    await setMarketState('sampling', { completedCheckpoints: 269 })
    renderMarketPage()
    expect(screen.getByText(/Sampling/i)).toBeInTheDocument()
  })

  it('keeps the submit button enabled for sampling markets before the wagering cutoff', async () => {
    await setMarketState('sampling', {
      paths: [makePath()],
      numPaths: 1,
    })
    act(() => connectWallet())
    const user = userEvent.setup()
    renderMarketPage()

    await user.click(screen.getByRole('button', { name: /path a/i }))

    expect(screen.getByRole('button', { name: /open long position/i })).not.toBeDisabled()
  })

  it('keeps not-yet-active selected paths out of the wagerable set', async () => {
    await setMarketState('active', {
      paths: [makePath({ firstActiveCheckpoint: TEST_MARKET.completedCheckpoints + 1 })],
      numPaths: 1,
    })
    act(() => connectWallet())
    const user = userEvent.setup()
    renderMarketPage()

    await user.click(screen.getByRole('button', { name: /path a/i }))

    expect(screen.getByRole('button', { name: /open long position/i })).toBeDisabled()
  })

  it('renders a collapsible metadata section with checkpoint schedule, fee rate, pool (MARKET-05)', async () => {
    await setMarketState('active')
    renderMarketPage()
    const trigger = screen.getByRole('button', { name: /market details/i })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    const user = userEvent.setup()
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    // Body is identified by aria-controls target
    const body = document.getElementById('market-meta-panel-body')
    expect(body).not.toBeNull()
    expect(within(body!).getByText(/checkpoint interval/i)).toBeInTheDocument()
    expect(within(body!).getByText(/total checkpoints/i)).toBeInTheDocument()
    expect(within(body!).getByText(/entry fee/i)).toBeInTheDocument()
    expect(within(body!).getByText(/^pool$/i)).toBeInTheDocument()
  })

  it('metadata section toggles open/closed on trigger click (MARKET-05)', async () => {
    await setMarketState('active')
    renderMarketPage()
    const trigger = screen.getByRole('button', { name: /market details/i })
    const user = userEvent.setup()

    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })
})

describe('MarketPage wallet gating', () => {
  it('submit button slot shows "Connect wallet to continue" when walletStore.connected=false (WALLET-04)', async () => {
    await setMarketState('active')
    renderMarketPage()
    expect(screen.getByRole('button', { name: /connect wallet to continue/i })).toBeInTheDocument()
    // Real "Open Long/Short Position" button is NOT mounted while disconnected
    expect(
      screen.queryByRole('button', { name: /open (long|short) position/i }),
    ).not.toBeInTheDocument()
  })

  it('wager panel remains fully visible and interactive when disconnected (only submit slot is gated) (WALLET-04)', async () => {
    await setMarketState('active')
    renderMarketPage()

    // Wager panel chrome is still present (Collateral label is unique to this panel).
    expect(screen.getByText(/^collateral$/i)).toBeInTheDocument()

    // Collateral input is interactive and preserves user-authored state across
    // disconnect (WALLET-08). Look up by its accessible label rather than DOM order
    // so sibling textboxes (e.g. the comments composer) don't break the query.
    const user = userEvent.setup()
    const collateral = screen.getByLabelText(/collateral/i) as HTMLInputElement
    await user.clear(collateral)
    await user.type(collateral, '50.00')
    expect(collateral.value).toBe('50.00')

    // Connecting preserves the input value across the submit-slot swap.
    act(() => connectWallet())
    const collateralAfter = screen.getByLabelText(/collateral/i) as HTMLInputElement
    expect(collateralAfter.value).toBe('50.00')
  })

  it('renders MarketPage without crashing when wallet is disconnected (WALLET-03)', async () => {
    await setMarketState('active')
    expect(() => renderMarketPage()).not.toThrow()
    // Chart + header still render
    expect(screen.getByText(/BTC \/ USDC/i)).toBeInTheDocument()
  })
})

describe('MarketPage with Mode 2 trading', () => {
  const HOUR_MS = 60 * 60 * 1000
  /** Two minutes before the fixture cohort's start: its entry is open. */
  const BEFORE_START_MS = FIXTURE_START_MS - 2 * 60 * 1000
  /** Mode 1 path 3 is cohort slot 0; path 9 is outside the cohort. */
  const FORECASTS: Mode2Forecasts = { slotToPathIndex: [3, 1, 4, 0, 2], prices: [] }
  const USDC = 1_000_000n

  function summary(o: Partial<PositionSummary> = {}): PositionSummary {
    return {
      status: 'waiting',
      principal: 20n * USDC,
      checkpoint: 0,
      totalCheckpoints: 6,
      finalPayout: null,
      paid: null,
      paths: [],
      ...o,
    }
  }

  /** The fixture cohort's market, pending, with the readiness card's market flag off. */
  async function setPendingCohortMarket(overrides: TestMarketOverride = {}) {
    await setMarketState('pending', {
      marketId: FIXTURE_MARKET_ID,
      startTime: FIXTURE_START_MS,
      endTime: FIXTURE_START_MS + HOUR_MS,
      checkpointInterval: 600,
      completedCheckpoints: 0,
      totalCheckpoints: 6,
      leverageEnabled: false,
      ...overrides,
    })
  }

  const positionCard = () => screen.getByRole('region', { name: 'Leveraged positions' })

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(BEFORE_START_MS)
    mode2.view = makeView()
    mode2.forecasts = FORECASTS
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("renders today's page with the switch off", async () => {
    await setPendingCohortMarket()
    mode2.summary = summary()

    renderMarketPage()

    expect(screen.getByText('Leverage unavailable')).toBeInTheDocument()
    expect(screen.getByLabelText(/^collateral$/i)).toBeInTheDocument()
    expect(screen.queryByText('Leverage open')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Leveraged positions' })).not.toBeInTheDocument()
  })

  it('shows the leverage section while entry is open', async () => {
    flags.mode2 = true
    await setPendingCohortMarket()

    renderMarketPage()

    expect(screen.getByText('Leverage open')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /^Principal/ })).toBeInTheDocument()
    expect(screen.queryByLabelText(/^collateral$/i)).not.toBeInTheDocument()
    expect(screen.queryByText('Leverage unavailable')).not.toBeInTheDocument()
    // The path list and the draw button stay.
    expect(screen.getByText('Select Paths')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /draw custom path/i })).toBeInTheDocument()
  })

  it('gives the leverage section every selected path, not only the wagerable ones', async () => {
    flags.mode2 = true
    // Not wagerable in Mode 1 yet (first active at checkpoint 1) and outside the cohort.
    await setPendingCohortMarket({
      paths: [makePath({ id: 'path-9', label: 'Path J', pathIndex: 9, firstActiveCheckpoint: 1 })],
      numPaths: 1,
    })
    const user = userEvent.setup()
    renderMarketPage()

    await user.click(screen.getByRole('button', { name: /path j/i }))

    expect(
      screen.getByRole('definition', { name: 'Not available with leverage' }),
    ).toHaveTextContent('Path J')
  })

  it("hides the path list's 4-path notice while the leverage section is shown", async () => {
    // Mode 1 paths 0-4: the whole cohort.
    const paths = ['A', 'B', 'C', 'D', 'E'].map((letter, pathIndex) =>
      makePath({ id: `path-${pathIndex}`, label: `Path ${letter}`, pathIndex }),
    )
    await setPendingCohortMarket({ paths, numPaths: paths.length })
    const notice = 'Max 4 paths per transaction. Deselect some paths.'
    const user = userEvent.setup()
    async function selectEveryPath() {
      for (const { label } of paths) {
        await user.click(screen.getByRole('button', { name: new RegExp(label, 'i') }))
      }
    }

    const { unmount } = renderMarketPage()
    await selectEveryPath()
    expect(screen.getByText(notice)).toBeInTheDocument()
    unmount()

    flags.mode2 = true
    renderMarketPage()
    await selectEveryPath()
    expect(screen.getByText('Leverage open')).toBeInTheDocument()
    expect(screen.getByText('Max 4 paths per order')).toBeInTheDocument()
    expect(screen.queryByText(notice)).not.toBeInTheDocument()
  })

  it('says leverage opens when the paths arrive', async () => {
    flags.mode2 = true
    await setPendingCohortMarket()
    const view = makeView()
    mode2.view = { ...view, group: { ...view.group!, data: makeGroup({ bound: 0 }) } }

    renderMarketPage()

    expect(
      screen.getByText('Leverage opens when the paths arrive, about 3 minutes before the start'),
    ).toBeInTheDocument()
    expect(screen.getByLabelText(/^collateral$/i)).toBeInTheDocument()
    expect(screen.queryByText('Leverage open')).not.toBeInTheDocument()
    expect(screen.queryByText('Leverage unavailable')).not.toBeInTheDocument()
  })

  it('says leverage closed at the start', async () => {
    flags.mode2 = true
    vi.setSystemTime(FIXTURE_START_MS + HOUR_MS / 2)
    await setMarketState('active', {
      marketId: FIXTURE_MARKET_ID,
      startTime: FIXTURE_START_MS,
      endTime: FIXTURE_START_MS + HOUR_MS,
      checkpointInterval: 600,
      completedCheckpoints: 3,
      totalCheckpoints: 6,
      leverageEnabled: false,
    })

    renderMarketPage()

    expect(screen.getByText('Leverage closed at the start')).toBeInTheDocument()
    expect(screen.getByLabelText(/^collateral$/i)).toBeInTheDocument()
    expect(screen.queryByText('Leverage unavailable')).not.toBeInTheDocument()
  })

  it('hides the legacy leverage slider with the switch on', async () => {
    vi.setSystemTime(FIXTURE_START_MS + HOUR_MS / 2)
    await setMarketState('active', {
      marketId: FIXTURE_MARKET_ID,
      startTime: FIXTURE_START_MS,
      endTime: FIXTURE_START_MS + HOUR_MS,
      checkpointInterval: 600,
      completedCheckpoints: 3,
      totalCheckpoints: 6,
      leverageEnabled: true,
    })
    const { unmount } = renderMarketPage()
    // The legacy slider's caption, e.g. "1× MAX · 50M".
    expect(screen.getByText(/× MAX ·/)).toBeInTheDocument()
    unmount()

    flags.mode2 = true
    renderMarketPage()

    expect(screen.queryByText(/× MAX ·/)).not.toBeInTheDocument()
  })

  it('shows the position card under the trade panel', async () => {
    flags.mode2 = true
    await setPendingCohortMarket()
    mode2.summary = summary()

    renderMarketPage()

    expect(within(positionCard()).getByText('Waiting for the start')).toBeInTheDocument()
  })

  it('shows the position card in the settled rail for a trader with only Mode 2 positions', async () => {
    flags.mode2 = true
    await setMarketState('settled', { marketId: FIXTURE_MARKET_ID })
    mode2.view = null
    mode2.summary = summary({ status: 'paid', checkpoint: 6, paid: 25n * USDC })

    renderMarketPage()

    expect(screen.getByText(/market has settled\. claim your payout below/i)).toBeInTheDocument()
    expect(within(positionCard()).getByText('Paid')).toBeInTheDocument()
  })

  it('shows the position card beside the maturing and void rails', async () => {
    flags.mode2 = true
    for (const state of ['maturing', 'void'] as const) {
      await setMarketState(state, { marketId: FIXTURE_MARKET_ID })
      mode2.summary = summary({ status: state === 'void' ? 'voided' : 'result-in' })
      const { unmount } = renderMarketPage()

      expect(
        screen.queryByRole('region', { name: 'Leveraged positions' }),
        state,
      ).toBeInTheDocument()
      unmount()
    }
  })

  it('shows the position card on a rail of its own while the market settles', async () => {
    flags.mode2 = true
    await setMarketState('settling', { marketId: FIXTURE_MARKET_ID })
    mode2.summary = summary({ status: 'running', checkpoint: 6 })

    renderMarketPage()

    expect(within(positionCard()).getByText('Running · checkpoint 6 of 6')).toBeInTheDocument()
  })
})

// Silence unused-import lint for test utilities retained for future use
void within
