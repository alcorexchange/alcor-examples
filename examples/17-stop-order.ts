/**
 * A stop order, and a stop with a take-profit (OCO), on book.alcor. A trigger
 * is an order with its funds locked at once that waits for the price; when the
 * price gets there it becomes a limit order at its limit price.
 *
 *   node examples/17-stop-order.ts wax alice 1 sell 1000 --stop=0.0025
 *   node examples/17-stop-order.ts wax alice 1 sell 1000 --stop=0.0025 --take=0.0035
 *   node examples/17-stop-order.ts wax alice 1 buy 1000 --stop=0.0035 --limit=0.0036
 *   node examples/17-stop-order.ts wax alice 1 --crank        fire the triggers that are due (anyone may)
 *
 * sell: protects tokens you hold. --stop below the price sells if it falls,
 *   --take above it sells if it rises; with both, whichever comes first
 *   cancels the other.
 * buy: the other way round. --stop above the price buys if it rises, --take
 *   below it buys if it falls.
 *
 * The stop is a stop-market by default: when it fires it takes what the book
 * offers down to --slippage bps past the stop (default 300 = 3%), and returns
 * what does not fill (IOC). --limit=<price> makes it a stop-limit instead:
 * what does not fill at once rests in the book at that price.
 * The take rests at its own price (a limit order) once it fires.
 *
 * What the price is. Not the last trade: the median of the last trade prices
 * of the last three blocks that had trades, so one transaction cannot move
 * it. Until a market has traded in three blocks there is no such price and
 * triggers do not fire at all. A trigger the price has already passed is
 * refused ("would fire immediately").
 *
 * When it fires. Right after a trade moves the price past it, inside that
 * trade (up to 16 triggers), or when anyone calls cranktrig on the market
 * (--crank). A quiet market with no trades does not fire anything: a stop is
 * not a guarantee of a price, and the fill can be far from the stop on a
 * thin book.
 *
 * Funds: a sell locks the base tokens, a buy locks limit × amount plus the
 * taker fee, from your balance on the book; an OCO locks once, for its dearer
 * leg. Cancel with 13-account.ts --cancel-trigger=<id> (an OCO pair goes
 * together), or --cancel-all=<market>, which takes orders and triggers alike.
 */
import {
  Side, OrderFlag, TriggerOp, baseToLots, priceToUnits, buyReserve, isDust, marketPrice, referencePrice, triggerDue,
  formatUnits, lotsToBase, unitsToPrice, type ActionJson, type Market,
} from '@alcorexchange/orderbook-sdk';

import { args, flag } from '../src/alcor.ts';
import { bookOf, chainOf, dryRunThenSend, pairOf, priceOnTick, showPrice } from '../src/trade.ts';

const [chainId, account, marketId, sideWord, amount] = args(
  '17-stop-order.ts <telos|wax|xpr> <account> <market id> (<buy|sell> <base amount> --stop=<price> [--limit=<price>] [--slippage=300] [--take=<price>] | --crank) [--permission=active] [--send] [--payer]',
  3,
);
const chain = chainOf(chainId, true);
const { client, actions } = bookOf(chain);
const permission = String(flag('permission') ?? 'active');
const send = flag('send') === true;
const payer = flag('payer') === true;

const m = await client.market(BigInt(marketId));
const reference = referencePrice(m);
console.log(`${pairOf(m)} on ${chain.name}: trigger price now ${reference ? showPrice(m, reference) : 'none (fewer than three blocks with trades: triggers do not fire)'}, last trade ${m.last_price ? showPrice(m, m.last_price) : 'none'}`);

if (flag('crank')) {
  // Anyone may crank: it fires due triggers with the full work budget. The signer pays the CPU, the triggers' owners get the fills.
  const due = await client.triggerQueue(m.id, TriggerOp.LTE).then((q) => q.filter((t) => triggerDue(TriggerOp.LTE, reference, t.trigger_price) || t.flags & 128));
  const dueUp = await client.triggerQueue(m.id, TriggerOp.GTE).then((q) => q.filter((t) => triggerDue(TriggerOp.GTE, reference, t.trigger_price) || t.flags & 128));
  console.log(`due at the head of the queues: ${due.length + dueUp.length}`);
  await dryRunThenSend(chain, [actions.crank({ signer: account, marketId: m.id, permission })], { account, permission, send, payer, market: m });
  process.exit(0);
}

const side = sideWord === 'buy' ? Side.BUY : sideWord === 'sell' ? Side.SELL : fail('side is buy or sell');
if (m.paused) fail(`${pairOf(m)} is paused`);
let qty: bigint;
try {
  qty = baseToLots(m, amount ?? fail('amount is required'));
} catch {
  fail(`${amount} ${m.base.symbol} is not a whole number of lots: one lot is ${lotsToBase(m, 1n)} ${m.base.symbol}`);
}
if (qty === 0n) fail('the amount is zero lots');

// A sell stops a fall (fires at or below) and takes a rise; a buy the other way round.
const stopOp = side === Side.SELL ? TriggerOp.LTE : TriggerOp.GTE;
const takeOp = side === Side.SELL ? TriggerOp.GTE : TriggerOp.LTE;
const stopText = flag('stop');
const takeText = flag('take');
if (typeof stopText !== 'string' && typeof takeText !== 'string') fail('give --stop=<price>, --take=<price>, or both');

const slippage = BigInt(String(flag('slippage') ?? 300));
const limitText = flag('limit');
const stop = typeof stopText === 'string' ? leg('stop', stopText, stopOp, typeof limitText === 'string' ? onGrid(limitText, side, 'limit') : undefined) : undefined;
const take = typeof takeText === 'string' ? leg('take', takeText, takeOp) : undefined;
if (stop && take && (side === Side.SELL ? stop.price >= take.price : stop.price <= take.price)) {
  fail(side === Side.SELL ? 'a sell OCO needs --stop below --take' : 'a buy OCO needs --stop above --take');
}

// What it locks: a sell its base; a buy limit × lots plus the taker fee, for the dearer leg when there are two.
const token = side === Side.BUY ? m.quote : m.base;
const lockOf = (limit: bigint) => (side === Side.BUY ? buyReserve(qty, limit, m.taker_bps) : qty * m.lot_size);
const need = [stop, take].filter((l) => l !== undefined).map((l) => lockOf(l.limit)).reduce((a, b) => (a > b ? a : b));
const available = (await client.balances(account)).find((b) => b.token_id === token.id)?.available ?? 0n;
console.log(`locks ${formatUnits(need, token.precision)} ${token.symbol}; on the book: ${formatUnits(available, token.precision)}`);

const list: ActionJson[] = [];
if (need > available) {
  const short = need - available;
  if (permission !== 'active') fail(`short by ${formatUnits(short, token.precision)} ${token.symbol}: deposit it first with your wallet, ${account}@${permission} cannot move tokens`);
  console.log(`tops up ${formatUnits(short, token.precision)} ${token.symbol} from the wallet first`);
  list.push(actions.deposit({ from: account, token, units: short }));
}

if (stop && take) {
  list.push(actions.placeOco({
    owner: account, marketId: m.id, side, qty, permission,
    stop: { price: stop.price, limit: stop.limit, flags: stop.flags },
    take: { price: take.price, limit: take.limit, flags: take.flags },
  }));
} else {
  const l = (stop ?? take)!;
  list.push(actions.placeTrigger({ owner: account, marketId: m.id, side, op: l.op, triggerPrice: l.price, limitPrice: l.limit, qty, flags: l.flags, permission }));
}

await dryRunThenSend(chain, list, { account, permission, send, payer, market: m });

/** One leg: its trigger price, the limit it fires at, and its flags, checked as the contract checks them. */
function leg(name: 'stop' | 'take', text: string, op: TriggerOp, limit?: bigint) {
  // Round the trigger so it fires no later than asked: up when it waits for a fall, down when it waits for a rise.
  const price = onGrid(text, op === TriggerOp.LTE ? Side.SELL : Side.BUY, name);
  if (triggerDue(op, reference, price)) fail(`the price (${showPrice(m, reference)}) is already ${op === TriggerOp.LTE ? 'at or below' : 'at or above'} the ${name} at ${showPrice(m, price)}: it would fire immediately`);
  // A stop without --limit is a stop-market: IOC, limit --slippage past the trigger in the direction the trade goes.
  const market = name === 'stop' && limit === undefined;
  const at = limit ?? (market ? priceOnTick(m, unitsToPrice(m, price, 18), side === Side.SELL ? Side.BUY : Side.SELL, slippage) : price);
  if (at <= 0n) fail(`the ${name}'s limit comes out at zero: lower --slippage`);
  // The minimum order counts a buy at its limit and a sell at its trigger price.
  if (isDust(side, qty, side === Side.BUY ? at : price, m.min_notional, marketPrice(m))) {
    fail(`the ${name} is below the minimum order of ${formatUnits(m.min_notional, m.quote.precision)} ${m.quote.symbol}`);
  }
  console.log(`${name}: ${side === Side.BUY ? 'buy' : 'sell'} ${lotsToBase(m, qty)} ${m.base.symbol} when the price ${op === TriggerOp.LTE ? 'falls to' : 'rises to'} ${showPrice(m, price)}, ${market ? `at any price down to ${showPrice(m, at)}, unfilled part returned` : `limit ${showPrice(m, at)}, unfilled part rests`}`);
  return { op, price, limit: at, flags: market ? OrderFlag.IOC : OrderFlag.NONE };
}

/** A typed price on the tick grid, rounded the way that is safe for the caller (SELL rounds up, BUY down). */
function onGrid(text: string, round: Side, what: string): bigint {
  try {
    return priceToUnits(m as Market, text);
  } catch {
    const units = priceOnTick(m, text, round);
    console.log(`${what} ${text} is off the price grid: using ${showPrice(m, units)}`);
    return units;
  }
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
