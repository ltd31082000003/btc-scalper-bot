// Deterministic Causal Volatility-Gated Breakout & Micro-Alpha Liquidity Scalper
// Designed for agent-fun/bars-replay/v1 on 1-minute cbBTC/USDC Orca Whirlpool bars.
// Erasable TypeScript syntax only (Node 22+ native type stripping, zero non-stdlib deps).

export const BPS = 10_000n;

export const CHAMPION_PARAMS = {
  QUOTA_TARGET: 22,
  LAST_RACE_DECISION_IDX: 238,
  minHistory: 20,
  ewLambda: 0.9375,
  emaFastAlpha: 0.125,
  emaSlowAlpha: 0.03125,
  depthHaircutNum: 8n,
  depthHaircutDen: 10n,
  breakoutLookback: 15,
  breakoutBufferBps: 1.0,
  maxSpikeChaseBps: 25.0,
  minRange45Bps: 45.0,
  minSigBps: 3.5,
  minClv: 0.55,
  breakoutEdgeBps: 36.0,
  volEdgeScale: 0.35,
  holdHorizon: 120,
  entryMarginBps: 4.0,
  maxPosBps: 5500n,
  reentryCooldown: 2,
  hardStopBps: 42.0,
  trailStopBps: 36.0,
  tpLockBps: 90.0,
  tightTrailBps: 26.0,
  fillerNotionalOffset: 1_337_000n,
  fillerScanStart: 150,
  microFillerThresh: 3.2,
  minSlipFloor: 37,
  maxSlipCap: 400,
} as const;

export interface Env {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  quoteScale: number;
  feeBps: bigint;
  slipBps: bigint;
  minNotional: bigint;
  maxWeightBps: bigint;
  maxOrders: number;
  warmupBars: number;
  barMs: number;
  capital: bigint;
  seed: bigint;
}

export interface Bar {
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
  v: bigint | null;
  oDepth: bigint[];
  cDepth: bigint[];
}

export interface FillEvt {
  clientId: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  reason: string | null;
  decidedBar: number;
  fillBar: number;
  price: bigint;
  qty: bigint;
  notional: bigint;
  fee: bigint;
}

export interface Tick {
  seq: number;
  t: number;
  scoredIdx: number;
  warmingUp: boolean;
  bar: Bar | null;
  fills: FillEvt[];
  cash: bigint;
  equity: bigint;
  qty: bigint;
  cost: bigint;
  heldValue: bigint;
  weightRoom: bigint;
}

export interface Intent {
  side: 'buy' | 'sell';
  notional?: bigint;
  qty?: bigint;
  maxSlipBps: number;
  tag: string;
}

export interface Strategy {
  onTick(tick: Tick): Intent[];
}

const pow10 = (n: number): bigint => 10n ** BigInt(n);
export const minB = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const maxB = (a: bigint, b: bigint): bigint => (a > b ? a : b);
export const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

export function compositeDepthRaw(d: readonly bigint[]): bigint {
  if (d.length === 0) return 0n;
  for (let i = 0; i < d.length; i++) {
    if (d[i] < 1n) return 0n;
  }
  let prod = 1n;
  for (let i = 0; i < d.length; i++) prod *= d[i];
  let sum = 0n;
  for (let i = 0; i < d.length; i++) {
    let comp = 1n;
    for (let j = 0; j < d.length; j++) {
      if (j !== i) comp *= d[j];
    }
    sum += comp;
  }
  return sum > 0n ? prod / sum : 0n;
}

export function depthQuote(rawDepth: bigint, quoteScale: number): bigint {
  return (rawDepth * pow10(quoteScale)) / 1_000_000n;
}

export function impactBps(amount: bigint, dq: bigint): bigint {
  if (dq <= 0n) return BPS;
  return (amount * BPS) / dq;
}

export function valueOf(qty: bigint, price: bigint, env: Env): bigint {
  return (qty * price * pow10(env.quoteScale)) / pow10(env.qtyScale + env.priceScale);
}

export function qtyForValueCeil(targetVal: bigint, price: bigint, env: Env): bigint {
  if (price <= 0n) return 0n;
  return ceilDiv(targetVal * pow10(env.qtyScale + env.priceScale), price * pow10(env.quoteScale));
}

function bpsDiff(a: bigint, b: bigint): number {
  if (b <= 0n) return 0;
  return Number(((a - b) * 1_000_000n) / b) / 100;
}

export function createStrategy(env: Env): Strategy {
  const closes: number[] = [];
  const closesBig: bigint[] = [];
  const highsBig: bigint[] = [];
  const lowsBig: bigint[] = [];
  const maxHist = 64;

  let barsSeen = 0;
  let lastT = -1;
  let ewVar = 0;
  let sigBar = 0;
  let ewGap = 2.0;
  let emaFast = 0;
  let emaSlow = 0;
  let prevRawC = 0n;
  let stale = false;

  let totalFills = 0;
  let cooldown = 0;
  let slipRetryBoost = 0;
  let minNotionalFloor = env.minNotional;

  let prevHeld = false;
  let entryIdx = 0;
  let entryCost = 0n;
  let peakClose = 0n;
  let activeIsFiller = false;
  let pendingBuyKind: 'alpha' | 'filler' = 'alpha';
  let pendingFillerPieces = 1;
  let activeFillerPieces = 1;

  function computeSlipBps(totalQuote: bigint, dq: bigint): number {
    const imp = Number(impactBps(totalQuote, dq));
    const gapAllow = Math.max(
      CHAMPION_PARAMS.minSlipFloor,
      Math.min(150, Math.round(3.0 * ewGap) + 11)
    );
    const total = Number(env.slipBps) + 2 * imp + gapAllow + slipRetryBoost;
    const bounded = Math.max(CHAMPION_PARAMS.minSlipFloor, Math.min(CHAMPION_PARAMS.maxSlipCap, Math.trunc(total)));
    return bounded > 10_000 ? 10_000 : bounded;
  }

  function splitBuy(totalQuote: bigint, pieces: number, slipBps: number, tag: string): Intent[] {
    const k = Math.max(1, Math.min(pieces, env.maxOrders));
    const base = totalQuote / BigInt(k);
    if (base < minNotionalFloor) {
      if (totalQuote >= minNotionalFloor) {
        return [{ side: 'buy', notional: totalQuote, maxSlipBps: slipBps, tag }];
      }
      return [];
    }
    const rem = totalQuote - base * BigInt(k);
    const out: Intent[] = [];
    for (let i = 0; i < k; i++) {
      const amt = i === k - 1 ? base + rem : base;
      out.push({ side: 'buy', notional: amt, maxSlipBps: slipBps, tag });
    }
    return out;
  }

  function splitSell(qtyAll: bigint, closePrice: bigint, pieces: number, slipBps: number, tag: string): Intent[] {
    if (qtyAll <= 0n) return [];
    let k = Math.max(1, Math.min(pieces, env.maxOrders));
    const pieceFloorQty = qtyForValueCeil(minNotionalFloor + 1n, closePrice, env);
    if (pieceFloorQty <= 0n) {
      return [{ side: 'sell', qty: qtyAll, maxSlipBps: slipBps, tag }];
    }
    while (k > 1 && pieceFloorQty * BigInt(k - 1) >= qtyAll) {
      k--;
    }
    if (k === 1) {
      return [{ side: 'sell', qty: qtyAll, maxSlipBps: slipBps, tag }];
    }
    const equalQty = qtyAll / BigInt(k);
    const nonFinalQty = equalQty >= pieceFloorQty ? equalQty : pieceFloorQty;
    if (nonFinalQty * BigInt(k - 1) >= qtyAll) {
      return [{ side: 'sell', qty: qtyAll, maxSlipBps: slipBps, tag }];
    }
    const out: Intent[] = [];
    let left = qtyAll;
    for (let i = 0; i < k - 1; i++) {
      out.push({ side: 'sell', qty: nonFinalQty, maxSlipBps: slipBps, tag });
      left -= nonFinalQty;
    }
    out.push({ side: 'sell', qty: left, maxSlipBps: slipBps, tag });
    return out;
  }

  return {
    onTick(tick: Tick): Intent[] {
      // 1. Ingest fills & rejections from previous bar's decisions
      let sawSlipReject = false;
      for (let i = 0; i < tick.fills.length; i++) {
        const f = tick.fills[i];
        if (f.status === 'filled') {
          if (!tick.warmingUp || f.decidedBar >= env.warmupBars) {
            totalFills++;
          }
        } else if (f.reason === 'max_slippage') {
          sawSlipReject = true;
        } else if (f.reason === 'below_min_notional') {
          minNotionalFloor = minNotionalFloor + 1_000_000n;
        } else if (f.reason === 'insufficient_cash' || f.reason === 'max_weight') {
          cooldown = Math.max(cooldown, 1);
        }
      }
      if (sawSlipReject) {
        slipRetryBoost = Math.min(200, slipRetryBoost === 0 ? 45 : slipRetryBoost * 2);
      } else if (tick.fills.length > 0) {
        slipRetryBoost = 0;
      }

      if (cooldown > 0) cooldown--;

      // 2. Update features cleanly on bar arrival
      let r1Bps = 0;
      let r10Bps = 0;
      let clv = 0.5;
      let depthChg = 0;
      let rng45Bps = 0;
      let breakout15Bps = -999;
      let dqConservative = 0n;

      if (tick.bar === null) {
        stale = true;
      } else {
        const b = tick.bar;
        const gapMissing = lastT >= 0 && b.t - lastT > env.barMs;
        stale = gapMissing;
        lastT = b.t;

        const cNum = Number(b.c);
        const prevC = closesBig.length > 0 ? closesBig[closesBig.length - 1] : 0n;
        if (prevC > 0n && !gapMissing) {
          r1Bps = bpsDiff(b.c, prevC);
          const gapAbs = Math.abs(bpsDiff(b.o, prevC));
          ewGap = CHAMPION_PARAMS.ewLambda * ewGap + (1.0 - CHAMPION_PARAMS.ewLambda) * gapAbs;
          ewVar = CHAMPION_PARAMS.ewLambda * ewVar + (1.0 - CHAMPION_PARAMS.ewLambda) * (r1Bps * r1Bps);
          sigBar = Math.sqrt(ewVar);
        }

        if (barsSeen === 0) {
          emaFast = cNum;
          emaSlow = cNum;
        } else {
          emaFast = CHAMPION_PARAMS.emaFastAlpha * cNum + (1.0 - CHAMPION_PARAMS.emaFastAlpha) * emaFast;
          emaSlow = CHAMPION_PARAMS.emaSlowAlpha * cNum + (1.0 - CHAMPION_PARAMS.emaSlowAlpha) * emaSlow;
        }

        if (b.h > b.l) {
          clv = Number(((b.c - b.l) * 1_000_000n) / (b.h - b.l)) / 1_000_000;
        } else {
          clv = 0.5;
        }

        const rawO = compositeDepthRaw(b.oDepth);
        const rawC = compositeDepthRaw(b.cDepth);
        if (rawO > 0n && rawC > 0n) {
          depthChg = Number(((rawC - rawO) * 1_000_000n) / rawO) / 1_000_000;
          const minRaw = minB(rawO, rawC);
          dqConservative = (depthQuote(minRaw, env.quoteScale) * CHAMPION_PARAMS.depthHaircutNum) / CHAMPION_PARAMS.depthHaircutDen;
        }
        prevRawC = rawC;

        closes.push(cNum);
        closesBig.push(b.c);
        highsBig.push(b.h);
        lowsBig.push(b.l);
        if (closes.length > maxHist) {
          closes.shift();
          closesBig.shift();
          highsBig.shift();
          lowsBig.shift();
        }
        barsSeen++;

        const len = closesBig.length;
        if (len >= 11) {
          r10Bps = bpsDiff(b.c, closesBig[len - 11]);
        }
        const win45 = Math.min(len, 45);
        if (win45 >= 2) {
          let hi = highsBig[len - 1];
          let lo = lowsBig[len - 1];
          for (let j = len - win45; j < len; j++) {
            if (highsBig[j] > hi) hi = highsBig[j];
            if (lowsBig[j] < lo) lo = lowsBig[j];
          }
          rng45Bps = bpsDiff(hi, lo);
        }
        if (len >= CHAMPION_PARAMS.breakoutLookback + 1) {
          let prevMaxClose = closesBig[len - 2];
          for (let j = len - 1 - CHAMPION_PARAMS.breakoutLookback; j < len - 1; j++) {
            if (closesBig[j] > prevMaxClose) prevMaxClose = closesBig[j];
          }
          breakout15Bps = bpsDiff(b.c, prevMaxClose);
        }
      }

      // 3. Account-derived position state
      const held = tick.qty > 0n;
      if (held && !prevHeld) {
        entryIdx = tick.scoredIdx;
        entryCost = tick.cost;
        peakClose = tick.bar ? tick.bar.c : 0n;
        activeIsFiller = pendingBuyKind === 'filler';
        activeFillerPieces = pendingFillerPieces;
      } else if (!held && prevHeld) {
        entryIdx = 0;
        entryCost = 0n;
        peakClose = 0n;
        activeIsFiller = false;
        activeFillerPieces = 1;
      } else if (held && tick.bar) {
        if (tick.bar.c > peakClose) peakClose = tick.bar.c;
        if (tick.cost > entryCost) entryCost = tick.cost;
      }
      prevHeld = held;

      // 4. Warm-up or final-race-bar no-op
      if (tick.warmingUp || tick.scoredIdx === CHAMPION_PARAMS.LAST_RACE_DECISION_IDX + 1) {
        return [];
      }
      if (tick.bar === null) {
        // Still allow emergency exit if holding and no bar? On gap, skip to avoid no_bar rejects unless critical
        return [];
      }

      const closePrice = tick.bar.c;
      const dqForSlip = dqConservative > 0n
        ? dqConservative
        : prevRawC > 0n
          ? depthQuote(prevRawC, env.quoteScale)
          : 600_000n * pow10(env.quoteScale - 6);

      // 5. Exit Controller when holding
      if (held) {
        const barsHeld = tick.scoredIdx - entryIdx + 1;
        const rNeeded = Math.max(0, CHAMPION_PARAMS.QUOTA_TARGET - totalFills);
        const totalSellVal = tick.heldValue > 0n ? tick.heldValue : valueOf(tick.qty, closePrice, env);
        const sellSlip = computeSlipBps(totalSellVal, dqForSlip);

        if (activeIsFiller) {
          const extendOneBar =
            clv >= 0.80 &&
            r1Bps >= 1.5 &&
            barsHeld < 2 &&
            tick.scoredIdx < CHAMPION_PARAMS.LAST_RACE_DECISION_IDX;
          if (!extendOneBar && barsHeld >= 1) {
            const barsLeft = Math.max(0, CHAMPION_PARAMS.LAST_RACE_DECISION_IDX - tick.scoredIdx);
            let kSell = activeFillerPieces;
            if (tick.scoredIdx <= CHAMPION_PARAMS.LAST_RACE_DECISION_IDX && rNeeded > 1 && barsLeft <= 2) {
              kSell = Math.max(kSell, rNeeded);
            }
            return splitSell(tick.qty, closePrice, kSell, sellSlip, 'filler-exit');
          }
          return [];
        }

        const costRef = tick.cost > 0n ? tick.cost : entryCost;
        const pnlBps = costRef > 0n ? bpsDiff(totalSellVal, costRef) : 0;
        const peakVal = valueOf(tick.qty, peakClose, env);
        const peakGainBps = costRef > 0n ? bpsDiff(peakVal, costRef) : 0;
        const givebackBps = peakClose > 0n ? bpsDiff(peakClose, closePrice) : 0;
        const activeTrail =
          peakGainBps >= CHAMPION_PARAMS.tpLockBps
            ? CHAMPION_PARAMS.tightTrailBps
            : CHAMPION_PARAMS.trailStopBps;

        const shouldExit =
          pnlBps <= -CHAMPION_PARAMS.hardStopBps ||
          givebackBps >= activeTrail ||
          barsHeld >= CHAMPION_PARAMS.holdHorizon;

        if (shouldExit) {
          cooldown = Math.max(cooldown, CHAMPION_PARAMS.reentryCooldown);
          let kSell = 1;
          if (tick.scoredIdx <= CHAMPION_PARAMS.LAST_RACE_DECISION_IDX && rNeeded > 0) {
            const maxAffordableSellPieces = Number(totalSellVal / (minNotionalFloor + 1n));
            if (maxAffordableSellPieces > 1) {
              kSell = Math.min(rNeeded, maxAffordableSellPieces, env.maxOrders);
            }
          }
          return splitSell(tick.qty, closePrice, kSell, sellSlip, 'alpha-exit');
        }
        return [];
      }

      // 6. Flat Entry: Causal Alpha Strategy first
      if (!stale && barsSeen >= CHAMPION_PARAMS.minHistory && cooldown === 0 && dqConservative > 0n) {
        const passesAlpha =
          rng45Bps >= CHAMPION_PARAMS.minRange45Bps &&
          sigBar >= CHAMPION_PARAMS.minSigBps &&
          breakout15Bps > CHAMPION_PARAMS.breakoutBufferBps &&
          breakout15Bps < CHAMPION_PARAMS.maxSpikeChaseBps &&
          clv >= CHAMPION_PARAMS.minClv &&
          emaFast >= emaSlow;

        if (passesAlpha) {
          const edgeBps =
            CHAMPION_PARAMS.breakoutEdgeBps +
            CHAMPION_PARAMS.volEdgeScale * Math.min(60.0, rng45Bps - CHAMPION_PARAMS.minRange45Bps) +
            5.0 * (clv - 0.5);
          const c0Bps = Number(2n * (env.feeBps + env.slipBps));
          const netEdgeBps = edgeBps - c0Bps;
          if (netEdgeBps >= CHAMPION_PARAMS.entryMarginBps) {
            const netEdgeMilli = BigInt(Math.round(netEdgeBps * 1000));
            const nStar = (dqConservative * netEdgeMilli) / (4n * BPS * 1000n);
            const capEquity = (tick.equity * CHAMPION_PARAMS.maxPosBps) / BPS;
            const capWeight = tick.weightRoom > 1n ? tick.weightRoom - 1n : 0n;
            const maxSpend = minB(tick.cash, minB(capWeight, capEquity));
            const spend = minB(nStar, maxSpend);
            if (spend >= minNotionalFloor) {
              let kBuy = 1;
              const rNeeded = Math.max(0, CHAMPION_PARAMS.QUOTA_TARGET - totalFills);
              if (tick.scoredIdx <= CHAMPION_PARAMS.LAST_RACE_DECISION_IDX && rNeeded > 1) {
                const maxPieces = Number(spend / minNotionalFloor);
                const wantPieces = Math.ceil(rNeeded / 2);
                kBuy = Math.max(1, Math.min(maxPieces, wantPieces, env.maxOrders));
              }
              const slip = computeSlipBps(spend, dqConservative);
              pendingBuyKind = 'alpha';
              pendingFillerPieces = 1;
              return splitBuy(spend, kBuy, slip, 'alpha-buy');
            }
          }
        }
      }

      // 7. Micro-Alpha-Timed First-240 Quota Governor (never runs past scoredIdx 237!)
      if (
        !stale &&
        cooldown === 0 &&
        tick.scoredIdx >= CHAMPION_PARAMS.fillerScanStart &&
        tick.scoredIdx <= CHAMPION_PARAMS.LAST_RACE_DECISION_IDX - 1 &&
        totalFills < CHAMPION_PARAMS.QUOTA_TARGET &&
        dqConservative > 0n
      ) {
        const rNeeded = CHAMPION_PARAMS.QUOTA_TARGET - totalFills;
        const unitNotional = minNotionalFloor + CHAMPION_PARAMS.fillerNotionalOffset;
        const capWeight = tick.weightRoom > 1n ? tick.weightRoom - 1n : 0n;
        const maxSpend = minB(tick.cash, capWeight);
        const maxPiecesAffordable = Number(maxSpend / unitNotional);

        if (maxPiecesAffordable >= 1) {
          const singleRtsLeft = Math.floor((CHAMPION_PARAMS.LAST_RACE_DECISION_IDX - tick.scoredIdx + 1) / 2);
          const mustBackstop = singleRtsLeft - 1 < Math.ceil(rNeeded / 2);

          if (mustBackstop) {
            const kBackstop = Math.max(1, Math.min(Math.ceil(rNeeded / 2), env.maxOrders, maxPiecesAffordable));
            const spend = unitNotional * BigInt(kBackstop);
            const slip = computeSlipBps(spend, dqConservative);
            pendingBuyKind = 'filler';
            pendingFillerPieces = kBackstop;
            return splitBuy(spend, kBackstop, slip, 'filler-backstop');
          }

          const span = Math.max(1, CHAMPION_PARAMS.LAST_RACE_DECISION_IDX - 1 - CHAMPION_PARAMS.fillerScanStart);
          const progress = (tick.scoredIdx - CHAMPION_PARAMS.fillerScanStart) / span;
          const microScore =
            8.0 * (clv - 0.5) +
            (depthChg > 0 ? 2.5 : 0.0) -
            0.12 * r10Bps -
            0.25 * Math.max(0.0, r1Bps - 4.0);
          const thresh = CHAMPION_PARAMS.microFillerThresh * (1.0 - 0.9 * progress);

          if (microScore >= thresh) {
            const slip = computeSlipBps(unitNotional, dqConservative);
            pendingBuyKind = 'filler';
            pendingFillerPieces = 1;
            return splitBuy(unitNotional, 1, slip, 'filler-buy');
          }
        }
      }

      return [];
    },
  };
}
