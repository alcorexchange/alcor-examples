/**
 * A limit order on the order book `book.alcor`, with every rule checked
 * before anything is signed: the amount in whole lots, the price on the tick
 * grid, the minimum order, the funds. Then a dry run on a node shows what the
 * order would do (fill now, rest in the book, or both), and --send places it.
 *
 *   node examples/12-limit-order.ts telos alice 2 buy 0.05 450.04
 *   node examples/12-limit-order.ts wax alice 1 sell 1000 0.0029 --post-only --expires=3600
 *   node examples/12-limit-order.ts wax alice 1 sell 1000 0.0029 --send --permission=trade --payer
 *
 * `amount` is base tokens (1000 WAX), `price` is quote tokens per base token.
 * --post-only: never take, fail instead. --ioc: take what crosses now, rest
 * nothing. --expires=<seconds>: the order stops trading after that long.
 *
 * Funds trade from your balance on the book. If it is short, the order is
 * topped up from your wallet in the same transaction (needs active: a trade
 * permission cannot move tokens). See 13-account.ts for balances and withdrawals.
 */
import {
  Side, OrderFlag, baseToLots, priceToUnits, buyReserve, isDust, marketPrice, formatUnits, lotsToBase, unitsToPrice,
  type ActionJson, type PlaceResult,
} from '@alcorexchange/orderbook-sdk';

import { args, flag } from '../src/alcor.ts';
import { bookOf, chainOf, dryRunThenSend, pairOf, priceOnTick, showPrice } from '../src/trade.ts';

const [chainId, account, marketId, sideWord, amount, priceText] = args(
  '12-limit-order.ts <telos|wax|xpr> <account> <market id> <buy|sell> <base amount> <price> [--post-only|--ioc] [--expires=<seconds>] [--permission=active] [--send] [--payer]',
  6,
);
const chain = chainOf(chainId, true);
const { client, actions } = bookOf(chain);
const permission = String(flag('permission') ?? 'active');
const side = sideWord === 'buy' ? Side.BUY : sideWord === 'sell' ? Side.SELL : fail('side is buy or sell');

// Read the market from the chain, not a cache: lot, tick, minimum and fees are what the contract will check.
const m = await client.market(BigInt(marketId));
if (m.paused) fail(`${pairOf(m)} is paused`);

// Exact units. Both helpers throw rather than round: an amount off the lot or a price off the tick is the caller's to fix.
let qty: bigint, price: bigint;
try {
  qty = baseToLots(m, amount);
} catch {
  fail(`${amount} ${m.base.symbol} is not a whole number of lots: one lot is ${lotsToBase(m, 1n)} ${m.base.symbol}`);
}
try {
  price = priceToUnits(m, priceText);
} catch {
  // Off the grid. On a market whose lot is not a round fraction of a token (0.0003 SOL) almost every typed price is.
  // Take the nearest grid price that is no worse for you, and say so: the dry run shows it before anything is sent.
  price = priceOnTick(m, priceText, side);
  console.log(`${priceText} is off the price grid (steps of ${unitsToPrice(m, m.tick_size, 8)} ${m.quote.symbol}): using ${showPrice(m, price)}, the nearest ${side === Side.BUY ? 'below' : 'above'}`);
}
if (qty === 0n) fail('the amount is zero lots');
if (isDust(side, qty, price, m.min_notional, marketPrice(m))) {
  fail(`the order is below the minimum of ${formatUnits(m.min_notional, m.quote.precision)} ${m.quote.symbol} (a sell counts at no more than the market price)`);
}

// What the order locks: a sell its base, a buy qty × price plus the taker fee.
const token = side === Side.BUY ? m.quote : m.base;
const need = side === Side.BUY ? buyReserve(qty, price, m.taker_bps) : qty * m.lot_size;
const available = (await client.balances(account)).find((b) => b.token_id === token.id)?.available ?? 0n;
const short = need > available ? need - available : 0n;

console.log(`${sideWord} ${lotsToBase(m, qty)} ${m.base.symbol} at ${showPrice(m, price)} ${m.quote.symbol} on ${pairOf(m)} (${chain.name})`);
console.log(`locks ${formatUnits(need, token.precision)} ${token.symbol}; on the book: ${formatUnits(available, token.precision)}`);

const list: ActionJson[] = [];
if (short > 0n) {
  if (permission !== 'active') fail(`short by ${formatUnits(short, token.precision)} ${token.symbol}: deposit it first with your wallet, ${account}@${permission} cannot move tokens`);
  console.log(`tops up ${formatUnits(short, token.precision)} ${token.symbol} from the wallet first`);
  list.push(actions.deposit({ from: account, token, units: short }));
}

const ioc = flag('ioc') === true;
const flags = flag('post-only') ? OrderFlag.POST_ONLY : ioc ? OrderFlag.IOC : OrderFlag.NONE;
const expires = flag('expires');
if (ioc && expires) fail('an IOC order never rests, so it takes no expiry');
// Expiry is block time, so take "now" from the chain, not this machine's clock.
const expiresAt = typeof expires === 'string' ? (await client.now()) + Number(expires) : 0;
// cloid is your own id for a resting order, so you can cancel it (cancelcloid) before you know the id the block gives it.
const cloid = ioc ? 0n : BigInt(Date.now());
list.push(actions.placeOrder({ owner: account, marketId: m.id, side, price, qty, flags, expiresAt, cloid, permission }));

const sent = await dryRunThenSend(chain, list, {
  account, permission, send: flag('send') === true, payer: flag('payer') === true, market: m,
  // placeorder returns what it did: lots filled at once, lots left resting, and whether the work budget cut it short.
  onDryRun: (dry) => {
    const placed = dry.results.at(-1) as Record<keyof PlaceResult, string>;
    console.log(`would fill ${lotsToBase(m, BigInt(placed.filled))} ${m.base.symbol} now and rest ${lotsToBase(m, BigInt(placed.rested))} ${m.base.symbol}${placed.truncated ? ' (cut short by the work budget: the rest comes back)' : ''}`);
  },
});
if (sent && cloid) console.log(`\ncloid ${cloid}. Cancel it: 13-account.ts ${chain.id} ${account} --cancel=${m.id}:${cloid}, or all your orders there: --cancel-all=${m.id}`);

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
