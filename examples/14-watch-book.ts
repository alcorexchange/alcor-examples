/**
 * A live order book kept on your side: a snapshot from the indexer, then
 * every event over its WebSocket, with the three things that break a naive
 * copy handled: events that arrive while the snapshot loads, a missed event
 * (a gap in `seq`), and a fork (the server says `resync` and closes).
 * Give an account to see its fills as they happen. Read-only.
 *
 *   node examples/14-watch-book.ts telos 2
 *   node examples/14-watch-book.ts wax 1 alice
 *
 * The indexer follows the head of the chain, before blocks are irreversible.
 * To credit or account for money, wait for irreversibility: see AGENTS.md.
 */
import { BookState, BookGapError, Side, EventType, toEvent, toOrder, lotsToBase, type Market } from '@alcorexchange/orderbook-sdk';

import { args } from '../src/alcor.ts';
import { ALCOR_API, api, chainOf, describeEvent, pairOf, showPrice, toMarket } from '../src/trade.ts';

const [chainId, marketId, account] = args('14-watch-book.ts <telos|wax|xpr> <market id> [account]', 2);
const chain = chainOf(chainId, true);
const url = `${ALCOR_API}/${chain.id}/book`;

const markets = new Map<string, Market>((await api<Record<string, any>[]>(chain, '/book/markets')).map((r) => [r.id, toMarket(r)]));
const m = markets.get(marketId) ?? (console.error(`No market ${marketId} on ${chain.name}`), process.exit(1));
console.log(`${pairOf(m)} on ${chain.name}${account ? `, fills of ${account}` : ''}. Ctrl-C to stop.`);

connect();

function connect() {
  const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/ws`);
  let book: BookState | undefined;
  let pending: Record<string, any>[] | undefined; // events that came while the snapshot was loading

  // Subscribe first, then take the snapshot: events at or below its seq are skipped, so nothing is lost in between.
  async function reload() {
    book = undefined;
    pending = [];
    const snap = await fetch(`${url}/markets/${marketId}/book`).then((r) => r.json());
    book = new BookState(m.id, snap.orders.map(toOrder), BigInt(snap.seq));
    const queued = pending;
    pending = undefined;
    apply(queued);
  }

  function apply(events: Record<string, any>[]) {
    if (!book) {
      pending?.push(...events);
      return;
    }
    try {
      for (const e of events) book.apply(toEvent(e));
    } catch (err) {
      if (!(err instanceof BookGapError)) throw err;
      console.log('missed an event: taking the snapshot again');
      void reload();
      return;
    }
    render(book);
  }

  ws.onopen = () => {
    ws.send(JSON.stringify({ op: 'subscribe', channel: `market:${marketId}` }));
    if (account) ws.send(JSON.stringify({ op: 'subscribe', channel: `account:${account}` }));
    void reload();
  };

  ws.onmessage = (msg) => {
    const data = JSON.parse(String(msg.data));
    // A fork: the blocks you saw were replaced, and the new branch reuses their seq numbers. The server closes next.
    if (data.op === 'resync') {
      console.log(`fork at block ${data.block}: reconnecting`);
      return;
    }
    if (!data.events) return; // subscription answers
    if (data.channel === `market:${marketId}`) apply(data.events);
    if (data.channel === `account:${account}`) {
      for (const e of data.events.map(toEvent)) {
        if (e.type === EventType.TRADE) console.log(`FILL  ${describeEvent(e, markets.get(String(e.market_id)))}`);
      }
    }
  };

  // After any close (a fork, a drop, a server restart): reconnect, subscribe again, take a new snapshot.
  ws.onclose = () => setTimeout(connect, 2000);
  ws.onerror = () => {};
}

function render(book: BookState) {
  // Expired orders stay in the book until something removes them; they no longer trade, so leave them out.
  const now = Math.floor(Date.now() / 1000);
  const [bid] = book.levels(Side.BUY, 1, now);
  const [ask] = book.levels(Side.SELL, 1, now);
  const show = (l?: { price: bigint; qty: bigint }) => (l ? `${showPrice(m, l.price)} × ${lotsToBase(m, l.qty)}` : '—');
  const spread = bid && ask ? ` spread ${(Number(ask.price - bid.price) / Number(bid.price) * 100).toFixed(3)}%` : '';
  console.log(`seq ${book.seq}  bid ${show(bid)}  |  ask ${show(ask)} ${m.base.symbol}${spread}`);
}
