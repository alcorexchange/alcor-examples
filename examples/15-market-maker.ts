/**
 * A minimal market maker on book.alcor: one bid and one ask around a
 * reference price, kept there with one transaction per update.
 *
 * What it does right, and what a bot of yours should keep:
 * - Cancel and place in one transaction, cancels first: the funds they free
 *   are there for the new orders, and nothing is left half-done.
 * - Post-only-skip (flag 8): a quote the price ran over on the way is not
 *   placed, and the rest of the transaction still goes through. Plain
 *   post-only would revert the cancels too, leaving stale quotes standing.
 * - A fixed cloid per side (1 = bid, 2 = ask): cancel by cloid, no need to
 *   learn order ids or wait for a node to show the last transaction.
 * - Every quote expires (--ttl, default 60 s): if the bot dies, its quotes
 *   stop trading by themselves. It requotes well before that.
 * - Requote only when the price moved past --threshold: each update costs
 *   CPU and a new order loses its place in the queue.
 * - Ctrl-C cancels its orders in the market before exiting.
 *
 * The reference is the AMM mid price from the Market API, or --price=<fixed>,
 * or the book's own mid when no pool prices the pair.
 *
 *   node examples/15-market-maker.ts wax alice 1 --size=2000 --spread=30
 *   node examples/15-market-maker.ts wax alice 1 --size=2000 --spread=30 --send --permission=trade --payer
 *
 * --size: base tokens per side. --spread: bps from the reference to each quote.
 * Without --send it plans one round, dry-runs it, and exits.
 * Funds must already be on the book (13-account.ts shows them): a trade
 * permission can place and cancel, never deposit or withdraw.
 */
import { Side, OrderFlag, parseUnits, buyReserve, isDust, marketPrice, lotsToBase, type ActionJson, type Order } from '@alcorexchange/orderbook-sdk';

import { args, flag } from '../src/alcor.ts';
import { bookOf, chainOf, dryRunThenSend, loadSigner, pairOf, priceOnTick, send, showPrice, tokenId, describeEvent, type Signer } from '../src/trade.ts';

const [chainId, account, marketId] = args(
  '15-market-maker.ts <telos|wax|xpr> <account> <market id> --size=<base per side> --spread=<bps> [--threshold=<bps>] [--ttl=60] [--interval=15] [--price=<fixed>] [--permission=active] [--send] [--payer]',
  3,
);
const chain = chainOf(chainId, true);
const { client, actions } = bookOf(chain);
const permission = String(flag('permission') ?? 'active');
const sending = flag('send') === true;
const payer = flag('payer') === true;
const spread = BigInt(String(flag('spread') ?? fail('--spread=<bps> is required')));
const threshold = BigInt(String(flag('threshold') ?? spread / 4n));
const ttl = Number(flag('ttl') ?? 60);
const interval = Number(flag('interval') ?? 15) * 1000;
const CLOID = { [Side.BUY]: 1n, [Side.SELL]: 2n } as const;

const m = await client.market(BigInt(marketId));
const lots = parseUnits(String(flag('size') ?? fail('--size=<base tokens per side> is required')), m.base.precision) / m.lot_size;
if (lots === 0n) fail(`--size is less than one lot (${lotsToBase(m, 1n)} ${m.base.symbol})`);
console.log(`${pairOf(m)} on ${chain.name}: ${lotsToBase(m, lots)} ${m.base.symbol} a side, ${spread} bps from the reference, requote past ${threshold} bps`);

let signer: Signer | undefined;
if (sending) {
  signer = await loadSigner(chain, account, permission);
  process.on('SIGINT', () => void stop());
}

do {
  try {
    await round();
  } catch (err) {
    // A failed round leaves the old quotes to expire on their own: log it and try again next time.
    console.error(`round failed: ${(err as Error).message}`);
  }
  if (sending) await new Promise((r) => setTimeout(r, interval));
} while (sending);

async function round() {
  const [market, mine, balances, now, reference] = await Promise.all([
    client.market(m.id), client.ordersOf(account, [m.id]), client.balances(account), client.now(), referencePrice(),
  ]);
  const available = (tokenIdOnBook: bigint) => balances.find((b) => b.token_id === tokenIdOnBook)?.available ?? 0n;
  const cancels: bigint[] = [];
  const places: ActionJson[] = [];

  for (const side of [Side.BUY, Side.SELL] as const) {
    const price = priceOnTick(market, reference, side, spread);
    const live = mine.find((o) => o.cloid === CLOID[side]);
    if (live && fresh(live, price, now)) continue;

    // What this quote locks, against what is free plus what cancelling the old one frees.
    const token = side === Side.BUY ? market.quote_id : market.base_id;
    const need = side === Side.BUY ? buyReserve(lots, price, market.taker_bps) : lots * market.lot_size;
    const freed = live ? (side === Side.BUY ? buyReserve(live.qty_rem, live.price, live.fee_bps) : live.qty_rem * market.lot_size) : 0n;
    if (live) cancels.push(CLOID[side]);
    if (need > available(token) + freed) {
      console.log(`${side === Side.BUY ? 'bid' : 'ask'}: not enough ${side === Side.BUY ? market.quote.symbol : market.base.symbol} on the book, skipped`);
      continue;
    }
    if (isDust(side, lots, price, market.min_notional, marketPrice(market))) {
      console.log(`${side === Side.BUY ? 'bid' : 'ask'}: below the market's minimum order, skipped (raise --size)`);
      continue;
    }
    places.push(actions.placeOrder({
      owner: account, marketId: market.id, side, price, qty: lots, permission,
      flags: OrderFlag.POST_ONLY_SKIP, expiresAt: now + ttl, cloid: CLOID[side],
    }));
    console.log(`${side === Side.BUY ? 'bid' : 'ask'} ${lotsToBase(market, lots)} ${market.base.symbol} at ${showPrice(market, price)} (reference ${reference})`);
  }

  if (cancels.length === 0 && places.length === 0) return;
  const list = [...(cancels.length ? [actions.cancelCloid({ owner: account, marketId: market.id, cloids: cancels, permission })] : []), ...places];
  if (!sending) {
    await dryRunThenSend(chain, list, { account, permission, send: false, payer, market });
    return;
  }
  const sent = await send(chain, list, signer!, { payer });
  console.log(`  block ${sent.block}: ${sent.events.map((e) => describeEvent(e, market)).join('; ') || 'nothing changed (a quote would have crossed and was skipped)'}`);
}

/** Leave an order in place while it is near the wanted price and far from expiring. */
function fresh(o: Order, price: bigint, now: number): boolean {
  const drift = ((o.price > price ? o.price - price : price - o.price) * 10_000n) / price;
  // The router treats an order as expired 10 s early: requote well before that.
  return drift <= threshold && o.qty_rem === lots && o.expires_at - now > Math.min(30, ttl / 2);
}

/** The price to quote around, a decimal string per base token. */
async function referencePrice(): Promise<string> {
  const fixed = flag('price');
  if (typeof fixed === 'string') return fixed;
  const q = new URLSearchParams({ base: tokenId(m.base), quote: tokenId(m.quote) });
  const res = await fetch(`${chain.host}/api/v3/market/price?${q}`);
  const mid = res.ok ? ((await res.json()) as { mid: string | null }).mid : null;
  if (mid) return mid;
  // No pool prices the pair: fall back to the book's own mid. A bot quoting only around itself follows anyone who moves it.
  const [bid] = await client.depth(m.id, Side.BUY, 1);
  const [ask] = await client.depth(m.id, Side.SELL, 1);
  if (!bid || !ask) throw new Error('no reference: no pool prices the pair and the book is one-sided. Pass --price=<fixed>');
  return showPrice(m, (bid.price + ask.price) / 2n);
}

async function stop() {
  console.log('\nstopping: cancelling the quotes');
  try {
    // cancelall takes every order of the account in the market, quotes or not. Use cancelcloid [1, 2] to keep your others.
    await send(chain, [actions.cancelCloid({ owner: account, marketId: m.id, cloids: [CLOID[Side.BUY], CLOID[Side.SELL]], permission })], signer!, { payer });
  } catch (err) {
    console.error(`cancel failed, the quotes expire within ${ttl} s: ${(err as Error).message}`);
  }
  process.exit(0);
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}
