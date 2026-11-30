// Entrypoint for agent-fun/bars-replay/v1 cbBTC/USDC 1-minute scalp bot
import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';
import { ScalpEngine, type BarSample, type FillNotice } from './strategy.ts';

const HISTORY_LIMIT = 500;
const barWindow: BarSample[] = [];
const engine = new ScalpEngine();
let clientOrderCounter = 0;

function makeClientOrderId(): string {
  clientOrderCounter += 1;
  return `scalp-${clientOrderCounter}`;
}

await runBars({
  onHello(state: BarsState) {
    console.error(
      `[btc-scalper] init protocol=${state.hello.protocol} capital=${state.hello.capital.quote_units}`
    );
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const symbol = state.hello.symbols[0]?.symbol ?? '';
    const posBefore = symbol ? state.positions.get(symbol) : undefined;
    const remQty = posBefore ? posBefore.qty : 0n;

    if (batch.fills.length > 0) {
      const notices: FillNotice[] = batch.fills.map((f) => ({
        side: f.side,
        status: f.status,
        price: f.price ? BigInt(f.price) : 0n,
        notional: f.notional_quote_units ? BigInt(f.notional_quote_units) : 0n,
      }));
      engine.applyFills(notices, remQty);
    }

    for (const bar of batch.bars) {
      if (bar.symbol !== symbol) continue;
      const hops = state.depthAt(symbol);
      let closeDepth = 0n;
      if (hops && hops.length > 0) {
        closeDepth = hops.reduce((minD, d) => (d < minD ? d : minD), hops[0]);
      }
      barWindow.push({
        t: bar.t,
        open: BigInt(bar.o),
        high: BigInt(bar.h),
        low: BigInt(bar.l),
        close: BigInt(bar.c),
        closeDepth,
      });
      if (barWindow.length > HISTORY_LIMIT) {
        barWindow.shift();
      }
    }

    if (state.warmingUp || !symbol) {
      return [];
    }

    const pos = state.positions.get(symbol);
    const hasPosition = pos !== undefined && pos.qty > 0n;
    const positionValue = hasPosition ? state.value(symbol, pos.qty) : 0n;
    const positionCost = hasPosition ? pos.cost : 0n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const signal = engine.evaluate(barWindow, {
      hasPosition,
      positionValue,
      positionCost,
      cash: state.cash,
      minNotional,
    });

    const orders: OrderInput[] = [];
    if (signal.kind === 'sell' && hasPosition && pos) {
      let qtyToSell = pos.qty;
      if (!signal.sellAll && signal.targetQuoteUnits && positionValue > 0n) {
        const slicedQty = (pos.qty * signal.targetQuoteUnits) / positionValue;
        if (slicedQty > 0n && slicedQty < pos.qty) {
          qtyToSell = slicedQty;
        }
      }
      const sellOrder: SellInput = {
        client_id: makeClientOrderId(),
        side: 'sell',
        symbol,
        qty: qtyToSell,
        max_slippage_bps: signal.maxSlippageBps,
      };
      orders.push(sellOrder);
    } else if (signal.kind === 'buy') {
      const room = state.weightRoom(symbol);
      const spend = signal.quoteUnits < room ? signal.quoteUnits : room;
      if (spend >= minNotional && state.cash >= spend) {
        const buyOrder: BuyInput = {
          client_id: makeClientOrderId(),
          side: 'buy',
          symbol,
          notional_quote_units: spend,
          max_slippage_bps: signal.maxSlippageBps,
        };
        orders.push(buyOrder);
      }
    }

    return orders;
  },

  onDone(state: BarsState) {
    console.error(
      `[btc-scalper] done cash=${state.cash} filled=${engine.getFilledCount()}`
    );
  },
});
