/**
 * An account on the order book: its balances on the book (available and
 * locked in orders), its open orders, and the ways out: cancel one order by
 * its cloid, cancel all of a market, withdraw what is free to the wallet.
 * Without a flag it only reads; a change runs dry unless given --send.
 *
 *   node examples/13-account.ts wax alice
 *   node examples/13-account.ts wax alice --cancel=1:1796500000000
 *   node examples/13-account.ts wax alice --cancel-all=1 --send --permission=trade
 *   node examples/13-account.ts wax alice --withdraw --send
 *
 * To deposit, transfer the token to book.alcor from your wallet, any memo: it
 * is credited to the sender. 12-limit-order.ts tops up a short order itself.
 * Withdrawing needs active: a trade permission can only place and cancel.
 */
import { formatUnits, lotsToBase, Side, MAX_CANCELALL, type ActionJson, type Market } from '@alcorexchange/orderbook-sdk';

import { args, flag } from '../src/alcor.ts';
import { bookOf, chainOf, dryRunThenSend, pairOf, showPrice } from '../src/trade.ts';

const [chainId, account] = args('13-account.ts <telos|wax|xpr> <account> [--cancel=<market>:<cloid>] [--cancel-all=<market>] [--withdraw] [--permission=active] [--send] [--payer]', 2);
const chain = chainOf(chainId, true);
const { client, actions } = bookOf(chain);
const permission = String(flag('permission') ?? 'active');

// Read from the chain: a node shows a transaction once a block includes it, so right after sending, wait a block or two.
const [markets, tokens, balances, orders] = await Promise.all([client.markets(), client.tokens(), client.balances(account), client.ordersOf(account)]);
const marketById = new Map<bigint, Market>(markets.map((m) => [m.id, m]));

console.log(`${account} on book.alcor, ${chain.name}`);
console.log('\nBalances (available / locked in orders)');
for (const b of balances) {
  const t = tokens.find((x) => x.id === b.token_id)!;
  console.log(`  ${t.symbol.padEnd(6)} ${formatUnits(b.available, t.precision)} / ${formatUnits(b.locked, t.precision)}   ${t.symbol}@${t.contract}`);
}
if (balances.length === 0) console.log('  none');

console.log('\nOpen orders');
const now = await client.now();
for (const o of orders) {
  const m = marketById.get(o.market_id)!;
  const expiry = o.expires_at === 0 ? '' : o.expires_at <= now ? '  expired, waiting to be removed' : `  expires in ${o.expires_at - now}s`;
  console.log(`  #${m.id} ${pairOf(m).padEnd(10)} ${o.side === Side.BUY ? 'buy ' : 'sell'} ${lotsToBase(m, o.qty_rem)} of ${lotsToBase(m, o.qty)} ${m.base.symbol} at ${showPrice(m, o.price)}  id ${o.id}${o.cloid ? ` cloid ${o.cloid}` : ''}${expiry}`);
}
if (orders.length === 0) console.log('  none');

const list: ActionJson[] = [];

const cancel = flag('cancel');
if (typeof cancel === 'string') {
  const [marketId, cloid] = cancel.split(':');
  // cancelcloid skips a cloid with no live order, so it never fails on an order that has just filled.
  list.push(actions.cancelCloid({ owner: account, marketId: BigInt(marketId), cloids: [BigInt(cloid)], permission }));
}

const cancelAll = flag('cancel-all');
if (typeof cancelAll === 'string') {
  const count = orders.filter((o) => o.market_id === BigInt(cancelAll)).length;
  // One cancelall removes at most 100 orders: send it again while it returns 100.
  for (let i = 0; i < Math.max(1, Math.ceil(count / MAX_CANCELALL)); i++) list.push(actions.cancelAll({ owner: account, marketId: BigInt(cancelAll), permission }));
}

if (flag('withdraw')) {
  // Withdraws what is available. Funds locked in orders stay: cancel the orders, then withdraw on the next run.
  for (const b of balances) {
    if (b.available === 0n) continue;
    const t = tokens.find((x) => x.id === b.token_id)!;
    list.push(...actions.withdraw({ owner: account, token: t, units: b.available, permission }));
  }
}

if (list.length > 0) {
  console.log(`\n${list.map((a) => a.name).join(', ')}`);
  await dryRunThenSend(chain, list, { account, permission, send: flag('send') === true, payer: flag('payer') === true });
}
