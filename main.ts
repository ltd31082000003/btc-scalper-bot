// Thin deterministic adapter for agent-fun/bars-replay/v1
import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';
import {
  createStrategy,
  type Bar,
  type Env,
  type FillEvt,
  type Strategy,
} from './strategy.ts';

function intervalToMs(interval: string): number {
  if (interval === '1m') return 60_000;
  if (interval === '1h') return 3_600_000;
  if (interval === '1d') return 86_400_000;
  return 60_000;
}

function buildEnv(state: BarsState): Env {
  const sym = state.hello.symbols[0];
  return {
    symbol: sym ? sym.symbol : '',
    priceScale: sym ? sym.price_scale : 5,
    qtyScale: sym ? sym.qty_scale : 8,
    quoteScale: state.hello.capital.quote_scale,
    feeBps: BigInt(state.hello.fees.fee_bps),
    slipBps: BigInt(state.hello.fees.slippage_bps),
    minNotional: BigInt(state.hello.fees.min_notional_quote_units),
    maxWeightBps: BigInt(state.hello.caps.max_weight_bps),
    maxOrders: state.hello.caps.max_orders_per_bar,
    warmupBars: state.warmupBars,
    barMs: intervalToMs(state.hello.bar_interval),
    capital: BigInt(state.hello.capital.quote_units),
    seed: BigInt(state.hello.seed),
  };
}

let strategy: Strategy | null = null;
let env: Env | null = null;

await runBars({
  onHello(state: BarsState) {
    env = buildEnv(state);
    strategy = createStrategy(env);
    console.error(
      `[btc-scalper-v2] init symbol=${env.symbol} capital=${env.capital} minNotional=${env.minNotional} warmup=${env.warmupBars}`
    );
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (!env || !strategy || !env.symbol) {
      return [];
    }

    const rawBar = batch.bars.find((b) => b.symbol === env!.symbol);
    const bar: Bar | null = rawBar
      ? {
          t: rawBar.t,
          o: BigInt(rawBar.o),
          h: BigInt(rawBar.h),
          l: BigInt(rawBar.l),
          c: BigInt(rawBar.c),
          v: rawBar.v !== null ? BigInt(rawBar.v) : null,
          oDepth: rawBar.o_depth.map((d) => BigInt(d)),
          cDepth: rawBar.c_depth.map((d) => BigInt(d)),
        }
      : null;

    const fills: FillEvt[] = [];
    for (let i = 0; i < batch.fills.length; i++) {
      const f = batch.fills[i];
      if (f.symbol !== env.symbol) continue;
      fills.push({
        clientId: f.client_id,
        side: f.side,
        status: f.status,
        reason: f.reason,
        decidedBar: f.decided_bar,
        fillBar: f.fill_bar,
        price: BigInt(f.price),
        qty: BigInt(f.qty),
        notional: BigInt(f.notional_quote_units),
        fee: BigInt(f.fee_quote_units),
      });
    }

    const pos = state.positions.get(env.symbol);
    const qty = pos ? pos.qty : 0n;
    const cost = pos ? pos.cost : 0n;
    const heldValue = qty > 0n ? state.value(env.symbol, qty) : 0n;
    const weightRoom = state.weightRoom(env.symbol);

    let intents;
    try {
      intents = strategy.onTick({
        seq: batch.seq,
        t: batch.t,
        scoredIdx: batch.seq - env.warmupBars,
        warmingUp: state.warmingUp,
        bar,
        fills,
        cash: state.cash,
        equity: state.equity,
        qty,
        cost,
        heldValue,
        weightRoom,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[btc-scalper-v2] strategy error at seq=${batch.seq}: ${msg}`);
      return [];
    }

    const orders: OrderInput[] = [];
    const cap = Math.min(intents.length, env.maxOrders);
    for (let i = 0; i < cap; i++) {
      const intent = intents[i];
      const client_id = `cq7-${batch.seq}-${i}`;
      const max_slippage_bps = Math.max(0, Math.min(10_000, Math.trunc(intent.maxSlipBps)));
      if (intent.side === 'buy' && intent.notional !== undefined && intent.notional > 0n) {
        const buy: BuyInput = {
          client_id,
          side: 'buy',
          symbol: env.symbol,
          notional_quote_units: intent.notional,
          max_slippage_bps,
        };
        orders.push(buy);
      } else if (intent.side === 'sell' && intent.qty !== undefined && intent.qty > 0n) {
        const sell: SellInput = {
          client_id,
          side: 'sell',
          symbol: env.symbol,
          qty: intent.qty,
          max_slippage_bps,
        };
        orders.push(sell);
      }
    }

    return orders;
  },

  onDone(state: BarsState) {
    console.error(`[btc-scalper-v2] done cash=${state.cash} equity=${state.equity}`);
  },
});
