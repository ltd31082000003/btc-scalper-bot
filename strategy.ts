// Adaptive TWAP-Tranche Channel Breakout & Deterministic Pace-Quota Scalper
// Designed for agent-fun/bars-replay/v1 protocol on 1-minute cbBTC/USDC bars.
// Scales into/out of Donchian breakouts in $150 tranches across consecutive bars to minimize
// constant-product pool price impact while guaranteeing >= 24 fills within any 240-bar 4h race.

export interface BreakoutConfig {
  lookbackBars: number;
  trailingStopBps: number;
  takeProfitBps: number;
  maxHoldBars: number;
  trancheQuoteUnits: bigint;
  maxTranches: number;
  quotaNotionalQuoteUnits: bigint;
  quotaTargetFills: number;
  quotaPaceDivisor: number;
  raceWindowBars: number;
  maxSlippageBps: number;
}

export const DEFAULT_CONFIG: BreakoutConfig = {
  lookbackBars: 12,
  trailingStopBps: 30,
  takeProfitBps: 150,
  maxHoldBars: 120,
  trancheQuoteUnits: 150_000_000n, // 150 USDC per bar tranche (low Whirlpool impact)
  maxTranches: 4,                  // Up to 600 USDC scaled across 4 bars
  quotaNotionalQuoteUnits: 101_000_000n, // 101 USDC safety margin above 100 USDC min
  quotaTargetFills: 24,            // >= 20 guardrail + 4-fill safety margin in 240 bars
  quotaPaceDivisor: 9,             // Pace check: fills < floor(barsSeen / 9)
  raceWindowBars: 240,
  maxSlippageBps: 75,
};

export interface SimpleBar {
  high: bigint;
  close: bigint;
}

export type Decision =
  | { action: 'none'; maxSlippageBps: number }
  | { action: 'buy'; notional: bigint; maxSlippageBps: number }
  | { action: 'sell'; sellAll: boolean; targetQuoteUnits?: bigint; maxSlippageBps: number };

type Mode = 'flat' | 'scaling_in' | 'holding' | 'scaling_out' | 'quota';

export class ChannelBreakoutScalper {
  private config: BreakoutConfig;
  private mode: Mode = 'flat';
  private holdBars = 0;
  private tranchesIn = 0;
  private peakPrice = 0n;
  private costBasis = 0n;
  private barsSeen = 0;
  private fillsCount = 0;
  private pendingBars = 0;

  constructor(config: Partial<BreakoutConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  public getFillsCount(): number {
    return this.fillsCount;
  }

  public onFill(
    side: 'buy' | 'sell',
    status: string,
    notionalQuoteUnits: bigint,
    remainingQty: bigint,
    fillPrice: bigint
  ): void {
    this.pendingBars = 0;
    if (status !== 'filled') {
      // Rejected fill: recover cleanly without wedging state machine
      if (remainingQty === 0n) {
        this.resetPosition();
      }
      return;
    }

    this.fillsCount++;
    if (side === 'buy') {
      this.costBasis += notionalQuoteUnits;
      if (this.peakPrice === 0n || fillPrice > this.peakPrice) {
        this.peakPrice = fillPrice;
      }
      if (this.mode === 'flat') {
        this.mode = 'holding';
      }
    } else if (side === 'sell') {
      if (remainingQty === 0n) {
        this.resetPosition();
      } else {
        // Reduce cost basis proportionally (clamped >= 0)
        this.costBasis = this.costBasis > notionalQuoteUnits ? this.costBasis - notionalQuoteUnits : 0n;
      }
    }
  }

  private resetPosition(): void {
    this.mode = 'flat';
    this.holdBars = 0;
    this.tranchesIn = 0;
    this.peakPrice = 0n;
    this.costBasis = 0n;
  }

  public evaluate(
    bars: SimpleBar[],
    hasPosition: boolean,
    currentValueQuoteUnits: bigint,
    currentCashQuoteUnits: bigint,
    minNotionalQuoteUnits: bigint
  ): Decision {
    this.barsSeen++;

    // Clear stale pending flag if a previous bar produced no fill/reject event
    if (this.pendingBars > 0) {
      this.pendingBars--;
      if (this.pendingBars > 0) {
        return { action: 'none', maxSlippageBps: this.config.maxSlippageBps };
      }
    }

    const n = bars.length;
    if (n === 0) {
      return { action: 'none', maxSlippageBps: this.config.maxSlippageBps };
    }

    // Reconcile state if position disappeared unexpectedly
    if (!hasPosition && this.mode !== 'flat') {
      this.resetPosition();
    }

    const cur = bars[n - 1];
    const quotaNotional =
      this.config.quotaNotionalQuoteUnits > minNotionalQuoteUnits
        ? this.config.quotaNotionalQuoteUnits
        : minNotionalQuoteUnits + 1_000_000n;

    // Deterministic pace quota for the 240-bar 4h race window
    const deadlineBar = this.config.raceWindowBars - 6;
    const remBars = deadlineBar > this.barsSeen ? deadlineBar - this.barsSeen : 1;
    const needFills = this.config.quotaTargetFills > this.fillsCount ? this.config.quotaTargetFills - this.fillsCount : 0;
    const paceExpected = Math.floor(this.barsSeen / this.config.quotaPaceDivisor);
    const quotaUrgent =
      this.barsSeen < this.config.raceWindowBars - 4 &&
      needFills > 0 &&
      (this.fillsCount < paceExpected || remBars <= needFills * 2 + 4);
    const forceExitForQuota =
      this.barsSeen < deadlineBar && needFills > 0 && remBars <= needFills * 2 + 2;

    if (hasPosition) {
      this.holdBars++;
      if (cur.close > this.peakPrice) {
        this.peakPrice = cur.close;
      }

      // 1. Quota position exits immediately on next bar to keep risk minimal
      if (this.mode === 'quota') {
        this.pendingBars = 2;
        return { action: 'sell', sellAll: true, maxSlippageBps: this.config.maxSlippageBps };
      }

      // 2. Continue TWAP scale-out if already exiting
      if (this.mode === 'scaling_out') {
        return this.planSellTranche(currentValueQuoteUnits, minNotionalQuoteUnits);
      }

      // 3. Check exit triggers: Take Profit, Trailing Stop, Max Hold, or Quota urgency
      let shouldExit = this.holdBars >= this.config.maxHoldBars || forceExitForQuota;

      if (!shouldExit && this.costBasis > 0n) {
        const retBps = Number(((currentValueQuoteUnits - this.costBasis) * 10000n) / this.costBasis);
        if (retBps >= this.config.takeProfitBps) shouldExit = true;
      }

      if (!shouldExit && this.peakPrice > 0n) {
        const ddBps = Number(((this.peakPrice - cur.close) * 10000n) / this.peakPrice);
        if (ddBps >= this.config.trailingStopBps) shouldExit = true;
      }

      if (shouldExit) {
        this.mode = 'scaling_out';
        return this.planSellTranche(currentValueQuoteUnits, minNotionalQuoteUnits);
      }

      // 4. Continue TWAP scale-in across consecutive bars
      if (
        this.mode === 'scaling_in' &&
        this.tranchesIn < this.config.maxTranches &&
        currentCashQuoteUnits >= this.config.trancheQuoteUnits &&
        this.config.trancheQuoteUnits >= minNotionalQuoteUnits
      ) {
        this.tranchesIn++;
        if (this.tranchesIn >= this.config.maxTranches) {
          this.mode = 'holding';
        }
        this.pendingBars = 2;
        return {
          action: 'buy',
          notional: this.config.trancheQuoteUnits,
          maxSlippageBps: this.config.maxSlippageBps,
        };
      }

      return { action: 'none', maxSlippageBps: this.config.maxSlippageBps };
    }

    // Flat: check Donchian channel breakout entry first
    if (n >= this.config.lookbackBars + 2) {
      const windowStart = n - 1 - this.config.lookbackBars;
      let highestHigh = bars[windowStart].high;
      for (let k = windowStart + 1; k < n - 1; k++) {
        if (bars[k].high > highestHigh) {
          highestHigh = bars[k].high;
        }
      }

      if (cur.close > highestHigh) {
        const spend =
          this.config.trancheQuoteUnits < currentCashQuoteUnits
            ? this.config.trancheQuoteUnits
            : currentCashQuoteUnits;
        if (spend >= minNotionalQuoteUnits) {
          this.mode = this.config.maxTranches > 1 ? 'scaling_in' : 'holding';
          this.tranchesIn = 1;
          this.holdBars = 0;
          this.peakPrice = cur.close;
          this.pendingBars = 2;
          return {
            action: 'buy',
            notional: spend,
            maxSlippageBps: this.config.maxSlippageBps,
          };
        }
      }
    }

    // Fallback: deterministic pace quota trade (min notional) to guarantee >= 20 fills in 240 bars
    if (quotaUrgent && currentCashQuoteUnits >= quotaNotional) {
      this.mode = 'quota';
      this.tranchesIn = 1;
      this.holdBars = 0;
      this.peakPrice = cur.close;
      this.pendingBars = 2;
      return {
        action: 'buy',
        notional: quotaNotional,
        maxSlippageBps: this.config.maxSlippageBps,
      };
    }

    return { action: 'none', maxSlippageBps: this.config.maxSlippageBps };
  }

  private planSellTranche(currentValueQuoteUnits: bigint, minNotionalQuoteUnits: bigint): Decision {
    this.pendingBars = 2;
    const minKeep = minNotionalQuoteUnits + 15_000_000n; // avoid dust below min notional
    if (currentValueQuoteUnits <= this.config.trancheQuoteUnits + minKeep) {
      return { action: 'sell', sellAll: true, maxSlippageBps: this.config.maxSlippageBps };
    }
    return {
      action: 'sell',
      sellAll: false,
      targetQuoteUnits: this.config.trancheQuoteUnits,
      maxSlippageBps: this.config.maxSlippageBps,
    };
  }
}
