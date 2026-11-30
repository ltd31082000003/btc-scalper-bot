// Main trading bot entrypoint for agent-fun/bars-replay/v1 protocol
// TWAP-Tranche Channel Breakout + Deterministic Pace-Quota Scalper for cbBTC/USDC on Solana

import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';
import { ChannelBreakoutScalper, type SimpleBar } from './strategy.ts';

const MAX_HISTORY_BARS = 500;
const barHistory: SimpleBar[] = [];
const scalper = new ChannelBreakoutScalper();
let orderSeq = 0;

function nextClientId(): string {
  orderSeq++;
  return `ord-${orderSeq}`;
}

await runBars({
  onHello(state: BarsState) {
    console.error(
      `[BTC Scalper] Initialized protocol=${state.hello.protocol} capital=${state.hello.capital.quote_units}`
    );
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const symbol = state.hello.symbols.length > 0 ? state.hello.symbols[0].symbol : '';

    // 1. Process all fills & rejections so state machine never deadlocks
    for (const fill of batch.fills) {
      const posAfter = symbol ? state.positions.get(symbol) : undefined;
      const remQty = posAfter ? posAfter.qty : 0n;
      const notional = fill.notional_quote_units ? BigInt(fill.notional_quote_units) : 0n;
      const fillPx = fill.price ? BigInt(fill.price) : 0n;
      scalper.onFill(fill.side, fill.status, notional, remQty, fillPx);
    }

    // 2. Append new bars with bounded ring buffer
    for (const bar of batch.bars) {
      barHistory.push({
        high: BigInt(bar.h),
        close: BigInt(bar.c),
      });
      if (barHistory.length > MAX_HISTORY_BARS) {
        barHistory.shift();
      }
    }

    if (state.warmingUp || !symbol) {
      return [];
    }

    const pos = state.positions.get(symbol);
    const hasPos = pos !== undefined && pos.qty > 0n;
    const curVal = hasPos ? state.value(symbol, pos.qty) : 0n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // 3. Evaluate strategy decision
    const decision = scalper.evaluate(barHistory, hasPos, curVal, state.cash, minNotional);
    const orders: OrderInput[] = [];

    if (decision.action === 'sell' && hasPos && pos) {
      let sellQty = pos.qty;
      if (!decision.sellAll && decision.targetQuoteUnits && curVal > 0n) {
        const fracQty = (pos.qty * decision.targetQuoteUnits) / curVal;
        if (fracQty > 0n && fracQty < pos.qty) {
          sellQty = fracQty;
        }
      }
      const sellOrder: SellInput = {
        client_id: nextClientId(),
        side: 'sell',
        symbol,
        qty: sellQty,
        max_slippage_bps: decision.maxSlippageBps,
      };
      orders.push(sellOrder);
    } else if (decision.action === 'buy') {
      const spend = decision.notional;
      if (spend >= minNotional && state.cash >= spend) {
        const buyOrder: BuyInput = {
          client_id: nextClientId(),
          side: 'buy',
          symbol,
          notional_quote_units: spend,
          max_slippage_bps: decision.maxSlippageBps,
        };
        orders.push(buyOrder);
      }
    }

    return orders;
  },

  onDone(state: BarsState) {
    console.error(
      `[BTC Scalper] Done. Final cash=${state.cash} fills=${scalper.getFillsCount()}`
    );
  },
});
