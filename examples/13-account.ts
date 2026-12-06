/**
 * An account on the order book: its balances on the book (available, and
 * locked in orders and triggers), its open orders and triggers, and what it
 * can do with them. Without a flag it only reads; a change runs dry unless
 * given --send.
 *
 *   node examples/13-account.ts wax alice
 *   node examples/13-account.ts wax alice --cancel=1:1796500000000           cancel by cloid (market:cloid)
 *   node examples/13-account.ts wax alice --cancel-order=281474977402851     cancel by order id
 *   node examples/13-account.ts wax alice --reduce=281474977402851:500       lower an order to 500 base, keeping its place in the queue
 *   node examples/13-account.ts wax alice --cancel-trigger=281474976710700   cancel a stop or take (an OCO pair goes together)
 *   node examples/13-account.ts wax alice --cancel-all=1 --send --permission=trade
 *   node examples/13-account.ts wax alice --withdraw --send
 *   node examples/13-account.ts wax alice --withdraw --to=someexchange --memo=12345 --send
 *
 * --cancel-all cancels every order AND trigger of the account in that market.
 *
 * To deposit, transfer the token to book.alcor from your own account, any memo:
 * it is credited to the SENDER. A withdrawal from an exchange straight to
 * book.alcor is credited to the exchange's account, and a transfer from a
 * system account (eosio.*, Telos EVM's eosio.evm) to nobody: both are lost to
 * you. Withdraw to the exchange instead, with its memo (--to, --memo).
 * Withdrawing needs active: a trade permission can only place and cancel.
 */
import { formatUnits, lotsToBase, baseToLots, Side, TriggerOp, MAX_CANCELALL, type ActionJson, type Market } from '@alcorexchange/orderbook-sdk';

import { args, flag } from '../src/alcor.ts';
import { bookOf, chainOf, dryRunThenSend, pairOf, showPrice } from '../src/trade.ts';

const [chainId, account] = args(
  '13-account.ts <telos|wax|xpr> <account> [--cancel=<market>:<cloid>] [--cancel-order=<id>] [--reduce=<id>:<base amount>] [--cancel-trigger=<id>] [--cancel-all=<market>] [--withdraw [--to=<account>] [--memo=<text>]] [--permission=active] [--send] [--payer]',
  2,
);
const chain = chainOf(chainId, true);
const { client, actions } = bookOf(chain);
const permission = String(flag('permission') ?? 'active');

// Read from the chain: a node shows a transaction once a block includes it, so right after sending, wait a block or two.
// One read at a time, with the market list passed on: orders and triggers take two table reads per market, and a public
// node answers a burst of them with errors.
const markets = await client.markets();
const ids = markets.map((m) => m.id);
const tokens = await client.tokens();
const balances = await client.balances(account);
const orders = await client.ordersOf(account, ids);
const triggers = await client.triggersOf(account, ids);
const now = await client.now();
const marketById = new Map<bigint, Market>(markets.map((m) => [m.id, m]));
const side = (s: number) => (s === Side.BUY ? 'buy ' : 'sell');

console.log(`${account} on book.alcor, ${chain.name}`);
console.log('\nBalances (available / locked in orders and triggers)');
for (const b of balances) {
  const t = tokens.find((x) => x.id === b.token_id)!;
  console.log(`  ${t.symbol.padEnd(6)} ${formatUnits(b.available, t.precision)} / ${formatUnits(b.locked, t.precision)}   ${t.symbol}@${t.contract}`);
}
if (balances.length === 0) console.log('  none');

console.log('\nOpen orders');
for (const o of orders) {
  const m = marketById.get(o.market_id)!;
  // An expired order stays a row until someone removes it, but it no longer trades; anyone may cancel it, the funds come back to you.
  const expiry = o.expires_at === 0 ? '' : o.expires_at <= now ? '  EXPIRED, not trading' : `  expires in ${o.expires_at - now}s`;
  console.log(`  #${m.id} ${pairOf(m).padEnd(10)} ${side(o.side)} ${lotsToBase(m, o.qty_rem)} of ${lotsToBase(m, o.qty)} ${m.base.symbol} at ${showPrice(m, o.price)}  id ${o.id}${o.cloid ? ` cloid ${o.cloid}` : ''}${expiry}`);
}
if (orders.length === 0) console.log('  none');

console.log('\nTriggers (stop and take orders, waiting for the price)');
for (const t of triggers) {
  const m = marketById.get(t.market_id)!;
  const when = t.op === TriggerOp.LTE ? 'falls to' : 'rises to';
  // Bit 128 (armed): its price was reached and the work budget cut it short; it fills on at the next trade or crank.
  const armed = t.flags & 128 ? '  ARMED' : '';
  console.log(`  #${m.id} ${pairOf(m).padEnd(10)} ${side(t.side)} ${lotsToBase(m, t.qty)} ${m.base.symbol} when the price ${when} ${showPrice(m, t.trigger_price)}, limit ${showPrice(m, t.limit_price)}${t.flags & 2 ? ' IOC' : ''}  id ${t.id}${t.sibling ? ` (OCO with ${t.sibling})` : ''}${armed}`);
}
if (triggers.length === 0) console.log('  none');

const list: ActionJson[] = [];

const cancel = flag('cancel');
if (typeof cancel === 'string') {
  const [marketId, cloid] = cancel.split(':');
  // cancelcloid skips a cloid with no live order, so it never fails on an order that has just filled.
  list.push(actions.cancelCloid({ owner: account, marketId: BigInt(marketId), cloids: [BigInt(cloid)], permission }));
}

const cancelOrder = flag('cancel-order');
if (typeof cancelOrder === 'string') list.push(actions.cancel({ orderId: BigInt(cancelOrder), signer: account, permission }));

const reduce = flag('reduce');
if (typeof reduce === 'string') {
  const [id, amount] = reduce.split(':');
  const o = orders.find((x) => x.id === BigInt(id)) ?? fail(`no open order ${id}`);
  const m = marketById.get(o.market_id)!;
  // The new remainder must be smaller than now, in whole lots, and still worth min_notional.
  list.push(actions.reduceOrder({ owner: account, orderId: o.id, qtyRem: baseToLots(m, amount), permission }));
}

const cancelTrigger = flag('cancel-trigger');
if (typeof cancelTrigger === 'string') list.push(actions.cancelTrigger({ owner: account, triggerId: BigInt(cancelTrigger), permission }));

const cancelAll = flag('cancel-all');
if (typeof cancelAll === 'string') {
  const market = BigInt(cancelAll);
  const count = orders.filter((o) => o.market_id === market).length + triggers.filter((t) => t.market_id === market).length;
  // One cancelall removes at most 100 orders and triggers: send it again while it returns 100.
  for (let i = 0; i < Math.max(1, Math.ceil(count / MAX_CANCELALL)); i++) list.push(actions.cancelAll({ owner: account, marketId: market, permission }));
}

if (flag('withdraw')) {
  // Withdraws what is available. Funds locked in orders stay: cancel the orders, then withdraw on the next run.
  const to = typeof flag('to') === 'string' ? String(flag('to')) : account;
  const memo = typeof flag('memo') === 'string' ? String(flag('memo')) : '';
  for (const b of balances) {
    if (b.available === 0n) continue;
    const t = tokens.find((x) => x.id === b.token_id)!;
    // withdraw returns two actions: the recipient's token row `open` (paid by you, a no-op if it exists), then the withdrawal.
    list.push(...actions.withdraw({ owner: account, to, memo, token: t, units: b.available, permission }));
  }
}

if (list.length > 0) {
  console.log(`\n${list.map((a) => a.name).join(', ')}`);
  await dryRunThenSend(chain, list, { account, permission, send: flag('send') === true, payer: flag('payer') === true, markets: marketById });
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
