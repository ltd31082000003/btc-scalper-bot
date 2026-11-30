// Adaptive TWAP-Tranche Breakout & Pace-Quota Scalper for cbBTC/USDC (1-minute bars)
// Built for agent-fun/bars-replay/v1: scales entries and exits across consecutive bars
// to reduce constant-product Whirlpool price impact while meeting the 240-bar trade guardrail.

export interface BarSample {
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
  closeDepth: bigint;
}

export interface ScalpConfig {
  breakoutLookback: number;
  trailingStopBps: number;
  takeProfitBps: number;
  maxHoldBars: number;
  trancheQuoteUnits: bigint;
  maxTranches: number;
  maxImpactBps: bigint;
  quotaQuoteUnits: bigint;
  targetFills: number;
  paceDivisor: number;
  raceWindowBars: number;
  maxSlippageBps: number;
}

export const DEFAULT_SCALP_CONFIG: ScalpConfig = {
  breakoutLookback: 12,
  trailingStopBps: 30,
  takeProfitBps: 150,
  maxHoldBars: 120,
  trancheQuoteUnits: 150_000_000n, // 150 USDC per bar tranche (~1.1 bps pool impact)
  maxTranches: 4,
  maxImpactBps: 25n,
  quotaQuoteUnits: 101_000_000n,   // 101 USDC safety buffer above 100 USDC min notional
  targetFills: 24,                 // >= 20 trades guardrail + 4-fill buffer
  paceDivisor: 9,
  raceWindowBars: 240,
  maxSlippageBps: 75,
};

export interface MarketSnapshot {
  hasPosition: boolean;
  positionValue: bigint;
  positionCost: bigint;
  cash: bigint;
  minNotional: bigint;
}

export type TradeSignal =
  | { kind: 'hold' }
  | { kind: 'buy'; quoteUnits: bigint; maxSlippageBps: number }
  | { kind: 'sell'; sellAll: boolean; targetQuoteUnits?: bigint; maxSlippageBps: number };

type EngineMode = 'flat' | 'scaling_in' | 'holding' | 'scaling_out' | 'quota';

export interface FillNotice {
  side: 'buy' | 'sell';
  status: string;
  price: bigint;
  notional: bigint;
}

/**
 * Deterministic state machine for 1-minute cbBTC/USDC breakout scalping with TWAP tranches
 * and a deterministic pace quota for short 4-hour race windows.
 */
export class ScalpEngine {
  private readonly cfg: ScalpConfig;
  private mode: EngineMode = 'flat';
  private holdBars = 0;
  private tranchesIn = 0;
  private peakPrice = 0n;
  private trackedCost = 0n;
  private barsSeen = 0;
  private filledCount = 0;
  private pendingAckBars = 0;

  constructor(overrides: Partial<ScalpConfig> = {}) {
    this.cfg = { ...DEFAULT_SCALP_CONFIG, ...overrides };
  }

  public getFilledCount(): number {
    return this.filledCount;
  }

  /** Reconcile fills and rejections emitted at the start of each batch. */
  public applyFills(fills: FillNotice[], remainingQty: bigint): void {
    for (const f of fills) {
      this.pendingAckBars = 0;
      if (f.status !== 'filled') {
        if (remainingQty === 0n) {
          this.resetPositionState();
        }
        continue;
      }

      this.filledCount++;
      if (f.side === 'buy') {
        this.trackedCost += f.notional;
        if (this.peakPrice === 0n || f.price > this.peakPrice) {
          this.peakPrice = f.price;
        }
        if (this.mode === 'flat') {
          this.mode = 'holding';
        }
      } else {
        if (remainingQty === 0n) {
          this.resetPositionState();
        } else {
          this.trackedCost = this.trackedCost > f.notional ? this.trackedCost - f.notional : 0n;
        }
      }
    }
  }

  private resetPositionState(): void {
    this.mode = 'flat';
    this.holdBars = 0;
    this.tranchesIn = 0;
    this.peakPrice = 0n;
    this.trackedCost = 0n;
  }

  /** Compute the next bar's order decision from bounded bar history and account snapshot. */
  public evaluate(bars: readonly BarSample[], snap: MarketSnapshot): TradeSignal {
    this.barsSeen++;

    if (this.pendingAckBars > 0) {
      this.pendingAckBars--;
      if (this.pendingAckBars > 0) {
        return { kind: 'hold' };
      }
    }

    const n = bars.length;
    if (n === 0) {
      return { kind: 'hold' };
    }

    if (!snap.hasPosition && this.mode !== 'flat') {
      this.resetPositionState();
    }

    const latest = bars[n - 1];
    const quotaNotional =
      this.cfg.quotaQuoteUnits > snap.minNotional
        ? this.cfg.quotaQuoteUnits
        : snap.minNotional + 1_000_000n;

    const deadlineBar = this.cfg.raceWindowBars - 6;
    const remBars = deadlineBar > this.barsSeen ? deadlineBar - this.barsSeen : 1;
    const neededFills = this.cfg.targetFills > this.filledCount ? this.cfg.targetFills - this.filledCount : 0;
    const paceExpected = Math.floor(this.barsSeen / this.cfg.paceDivisor);
    const quotaUrgent =
      this.barsSeen < this.cfg.raceWindowBars - 4 &&
      neededFills > 0 &&
      (this.filledCount < paceExpected || remBars <= neededFills * 2 + 4);
    const forceQuotaExit =
      this.barsSeen < deadlineBar && neededFills > 0 && remBars <= neededFills * 2 + 2;

    if (snap.hasPosition) {
      return this.evaluateOpenPosition(latest, snap, forceQuotaExit);
    }

    return this.evaluateFlatEntry(bars, latest, snap, quotaUrgent, quotaNotional);
  }

  private evaluateOpenPosition(
    latest: BarSample,
    snap: MarketSnapshot,
    forceQuotaExit: boolean
  ): TradeSignal {
    this.holdBars++;
    if (latest.close > this.peakPrice) {
      this.peakPrice = latest.close;
    }

    // Immediate exit for pace-quota round trips to minimize directional exposure
    if (this.mode === 'quota') {
      this.pendingAckBars = 2;
      return { kind: 'sell', sellAll: true, maxSlippageBps: this.cfg.maxSlippageBps };
    }

    if (this.mode === 'scaling_out') {
      return this.buildSellTranche(snap.positionValue, snap.minNotional, latest.closeDepth);
    }

    const costRef = snap.positionCost > 0n ? snap.positionCost : this.trackedCost;
    let shouldExit = this.holdBars >= this.cfg.maxHoldBars || forceQuotaExit;

    if (!shouldExit && costRef > 0n) {
      const returnBps = Number(((snap.positionValue - costRef) * 10000n) / costRef);
      if (returnBps >= this.cfg.takeProfitBps) {
        shouldExit = true;
      }
    }

    if (!shouldExit && this.peakPrice > 0n) {
      const drawdownBps = Number(((this.peakPrice - latest.close) * 10000n) / this.peakPrice);
      if (drawdownBps >= this.cfg.trailingStopBps) {
        shouldExit = true;
      }
    }

    if (shouldExit) {
      this.mode = 'scaling_out';
      return this.buildSellTranche(snap.positionValue, snap.minNotional, latest.closeDepth);
    }

    const trancheSize = this.capByPoolDepth(this.cfg.trancheQuoteUnits, latest.closeDepth, snap.minNotional);
    if (
      this.mode === 'scaling_in' &&
      this.tranchesIn < this.cfg.maxTranches &&
      snap.cash >= trancheSize &&
      trancheSize >= snap.minNotional
    ) {
      this.tranchesIn++;
      if (this.tranchesIn >= this.cfg.maxTranches) {
        this.mode = 'holding';
      }
      this.pendingAckBars = 2;
      return { kind: 'buy', quoteUnits: trancheSize, maxSlippageBps: this.cfg.maxSlippageBps };
    }

    return { kind: 'hold' };
  }

  private evaluateFlatEntry(
    bars: readonly BarSample[],
    latest: BarSample,
    snap: MarketSnapshot,
    quotaUrgent: boolean,
    quotaNotional: bigint
  ): TradeSignal {
    const n = bars.length;
    if (n >= this.cfg.breakoutLookback + 2) {
      const start = n - 1 - this.cfg.breakoutLookback;
      let channelHigh = bars[start].high;
      for (let i = start + 1; i < n - 1; i++) {
        if (bars[i].high > channelHigh) {
          channelHigh = bars[i].high;
        }
      }

      if (latest.close > channelHigh) {
        const desired = this.capByPoolDepth(this.cfg.trancheQuoteUnits, latest.closeDepth, snap.minNotional);
        const spend = desired < snap.cash ? desired : snap.cash;
        if (spend >= snap.minNotional) {
          this.mode = this.cfg.maxTranches > 1 ? 'scaling_in' : 'holding';
          this.tranchesIn = 1;
          this.holdBars = 0;
          this.peakPrice = latest.close;
          this.pendingAckBars = 2;
          return { kind: 'buy', quoteUnits: spend, maxSlippageBps: this.cfg.maxSlippageBps };
        }
      }
    }

    if (quotaUrgent && snap.cash >= quotaNotional) {
      this.mode = 'quota';
      this.tranchesIn = 1;
      this.holdBars = 0;
      this.peakPrice = latest.close;
      this.pendingAckBars = 2;
      return { kind: 'buy', quoteUnits: quotaNotional, maxSlippageBps: this.cfg.maxSlippageBps };
    }

    return { kind: 'hold' };
  }

  private capByPoolDepth(target: bigint, closeDepth: bigint, minNotional: bigint): bigint {
    if (closeDepth <= 0n) return target;
    const maxImpactQuote = (closeDepth * this.cfg.maxImpactBps) / 10_000n;
    if (maxImpactQuote >= target || maxImpactQuote < minNotional) {
      return target;
    }
    return maxImpactQuote;
  }

  private buildSellTranche(
    positionValue: bigint,
    minNotional: bigint,
    closeDepth: bigint
  ): TradeSignal {
    this.pendingAckBars = 2;
    const tranche = this.capByPoolDepth(this.cfg.trancheQuoteUnits, closeDepth, minNotional);
    const minRemainder = minNotional + 15_000_000n; // avoid leaving sub-min-notional dust
    if (positionValue <= tranche + minRemainder) {
      return { kind: 'sell', sellAll: true, maxSlippageBps: this.cfg.maxSlippageBps };
    }
    return {
      kind: 'sell',
      sellAll: false,
      targetQuoteUnits: tranche,
      maxSlippageBps: this.cfg.maxSlippageBps,
    };
  }
}
