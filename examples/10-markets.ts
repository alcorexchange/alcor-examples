/**
 * The order book markets on a chain, in tokens: best bid and ask, the last
 * trade, the day's volume, and the rules every order must meet (lot, price
 * step, minimum order, fees). Read-only.
 *
 * The contract counts in lots and in quote units per lot, never in tokens:
 * this is where those numbers turn into prices. Read the Units section of
 * https://docs.alcor.exchange/developers-api/order-book before trading.
 *
 *   node examples/10-markets.ts wax
 *   node examples/10-markets.ts telos 2
 */
import { Side, lotsToBase, unitsToPrice, unitsToQuote, formatUnits, type Market } from '@alcorexchange/orderbook-sdk';

import { args } from '../src/alcor.ts';
import { api, chainOf, pairOf, showPrice, toMarket } from '../src/trade.ts';

const [chainId, only] = args('10-markets.ts <telos|wax|xpr> [market id]', 1);
const chain = chainOf(chainId, true);

interface Level { price: string; qty: string; orders: number }
interface Depth { bids: Level[]; asks: Level[] }

const rows = await api<Record<string, any>[]>(chain, '/book/markets');
for (const row of rows) {
  if (only && row.id !== only) continue;
  const m = toMarket(row);
  const depth = await api<Depth>(chain, `/book/markets/${m.id}/depth?levels=${only ? 5 : 1}`);
  printMarket(m, row, depth);
}

function printMarket(m: Market, row: Record<string, any>, depth: Depth) {
  const price = (units: string) => showPrice(m, BigInt(units));
  const level = (l: Level) => `${price(l.price).padStart(14)}  ${lotsToBase(m, BigInt(l.qty))} ${m.base.symbol}`;

  console.log(`\n#${m.id} ${pairOf(m)}  (${m.base.symbol}@${m.base.contract} / ${m.quote.symbol}@${m.quote.contract})${m.paused ? '  PAUSED' : ''}`);
  console.log(`  bid ${depth.bids[0] ? price(depth.bids[0].price) : '—'}  ask ${depth.asks[0] ? price(depth.asks[0].price) : '—'}  last ${m.last_price ? showPrice(m, m.last_price) : '—'} ${m.quote.symbol}`);
  console.log(`  24h: ${row.day.trades} trades, ${unitsToQuote(m, BigInt(row.day.quote_volume))} ${m.quote.symbol}`);
  console.log(`  lot ${lotsToBase(m, 1n)} ${m.base.symbol}, price step ${unitsToPrice(m, m.tick_size)}, min order ${formatUnits(m.min_notional, m.quote.precision)} ${m.quote.symbol}, fees ${m.maker_bps}/${m.taker_bps} bps`);

  if (!only) return;
  console.log('  asks');
  for (const l of [...depth.asks].reverse()) console.log(`    ${level(l)}`);
  console.log('  bids');
  for (const l of depth.bids) console.log(`    ${level(l)}`);
  // In contract units the same book is { price: units per lot, qty: lots }: orders are placed in those.
  console.log(`  in contract units: best bid ${depth.bids[0]?.price ?? '—'} per lot of ${m.lot_size} base units, side ${Side.BUY} = buy, ${Side.SELL} = sell`);
}
