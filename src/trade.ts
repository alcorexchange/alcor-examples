/**
 * What the trading examples share: the networks, the order book `book.alcor`,
 * a dry run of any transaction on a public node (no key, nothing sent), and
 * sending one signed with a key file, with Alcor's CPU payer if you ask.
 *
 * Every example runs dry unless it is given `--send`: it builds the
 * transaction, has a node execute it without committing, and prints what would
 * happen or the contract's own error. Only `--send` signs and broadcasts.
 */
import { readFileSync, statSync } from 'node:fs';
import { PrivateKey, PublicKey, Serializer } from '@wharfkit/antelope';
import {
  AbiCache, OrderbookActions, OrderbookClient, Rpc, EventType, CancelReason, OrderFlag, Side,
  buildTransaction, packTransaction, flattenTraces, eventsFromTraces, decodeReturn, parseUnits,
  lotsToBase, unitsToPrice, priceDecimals, toMarketRow,
  type ActionJson, type Market, type MarketUnits, type OrderbookEvent,
} from '@alcorexchange/orderbook-sdk';

export const BOOK = 'book.alcor';
export const ALCOR_API = process.env.ALCOR_API ?? 'https://api.alcor.exchange';

export interface Chain {
  id: 'telos' | 'wax' | 'xpr' | 'eos';
  name: string;
  /** A public node. Override with TELOS_RPC, WAX_RPC, XPR_RPC or EOS_RPC. */
  rpc: string;
  /** The chain's own host: the swap route and the Market API live there. */
  host: string;
  /** Whether the order book `book.alcor` runs on this chain. */
  book: boolean;
  /** Alcor pays the CPU of transactions with its contracts when the first action is this payer's `noop`. */
  payer?: { account: string; permission: string; url: string };
}

export const CHAINS: Record<Chain['id'], Chain> = {
  telos: {
    id: 'telos', name: 'Telos', rpc: process.env.TELOS_RPC ?? 'https://telos.greymass.com',
    host: 'https://telos.alcor.exchange', book: true,
    payer: { account: 'cpu.alcor', permission: 'bw', url: 'https://telos.alcor.exchange/api/v2/cpu' },
  },
  wax: {
    id: 'wax', name: 'WAX', rpc: process.env.WAX_RPC ?? 'https://wax.greymass.com',
    host: 'https://wax.alcor.exchange', book: true,
    payer: { account: 'liquid.alcor', permission: 'bw', url: 'https://wax.alcor.exchange/api/v2/cpu' },
  },
  xpr: {
    id: 'xpr', name: 'XPR Network', rpc: process.env.XPR_RPC ?? 'https://proton.greymass.com',
    host: 'https://proton.alcor.exchange', book: true,
  },
  eos: {
    id: 'eos', name: 'Vaulta', rpc: process.env.EOS_RPC ?? 'https://eos.greymass.com',
    host: 'https://eos.alcor.exchange', book: false,
  },
};

/** A chain by its id, or a usage error and exit. */
export function chainOf(id: string, needsBook = false): Chain {
  const chain = CHAINS[id as Chain['id']];
  const ids = Object.values(CHAINS).filter((c) => !needsBook || c.book).map((c) => c.id);
  if (!chain || (needsBook && !chain.book)) {
    console.error(`The chain is one of ${ids.join(', ')}${needsBook ? ': the order book runs there' : ''}.`);
    process.exit(2);
  }
  return chain;
}

export const explorerTx = (chain: Chain, id: string) => `https://explorer.alcor.exchange/${chain.id}/transaction/${id}`;

/** The order book on a chain: reads from its node, action builders, ABIs. */
export function bookOf(chain: Chain) {
  const rpc = new Rpc(chain.rpc);
  return { rpc, client: new OrderbookClient({ rpc, contract: BOOK }), actions: new OrderbookActions(BOOK), abis: new AbiCache(rpc, BOOK) };
}

/** GET from the Alcor API on one chain: `api('wax', '/book/markets')`. */
export async function api<T>(chain: Chain, path: string): Promise<T> {
  const res = await fetch(`${ALCOR_API}/${chain.id}${path}`);
  const data = await res.json();
  if (!res.ok) throw new Error(`${ALCOR_API}/${chain.id}${path} answered ${res.status}: ${data.error ?? data.message ?? ''}`);
  return data as T;
}

/** A market as the order book indexer lists it (`/book/markets`), in the SDK's shape. */
export const toMarket = (row: Record<string, any>): Market => ({ ...toMarketRow(row), base: indexerToken(row.base), quote: indexerToken(row.quote) });

const indexerToken = (t: Record<string, any>) => ({
  id: BigInt(t.id), contract: t.contract, symbol: t.symbol, precision: Number(t.precision), paused: Number(t.paused), held: BigInt(t.held),
});

/** The pair's name: `WAX/USDT`. */
export const pairOf = (m: Market) => `${m.base.symbol}/${m.quote.symbol}`;

/** Token id as the Alcor API spells it: `usdt-wrap.alcor`. */
export const tokenId = (t: { symbol: string; contract: string }) => `${t.symbol.toLowerCase()}-${t.contract}`;

/**
 * A price per base token, a decimal string such as `0.0026587`, in contract
 * units (minimal quote units per lot), moved by `bps` and put on the tick grid:
 * a buy rounds down, a sell rounds up, so neither pays more than asked.
 */
export function priceOnTick(m: MarketUnits, price: string, side: Side, bps = 0n): bigint {
  const sign = side === Side.BUY ? -1n : 1n;
  const num = parseUnits(price, 18) * 10n ** BigInt(m.quote.precision) * m.lot_size * (10_000n + sign * bps);
  const den = 10n ** 18n * 10n ** BigInt(m.base.precision) * 10_000n;
  let units = num / den;
  if (side === Side.SELL && num % den !== 0n) units += 1n;
  const off = units % m.tick_size;
  if (off !== 0n) units = side === Side.BUY ? units - off : units - off + m.tick_size;
  return units;
}

/**
 * A contract price as a price per base token, for people. A lot that is not a
 * round fraction of a token (0.0003 SOL) makes some prices endless decimals:
 * show at most 8. Never parse this back to place an order.
 */
export const showPrice = (m: Market, units: bigint) => unitsToPrice(m, units, Math.min(priceDecimals(m), 8));

/** An event of `book.alcor` in words, with amounts and prices in tokens when the market is known. */
export function describeEvent(e: OrderbookEvent, m?: Market): string {
  const side = e.side === Side.BUY ? 'buy' : 'sell';
  const lots = (q: bigint) => (m ? `${lotsToBase(m, q)} ${m.base.symbol}` : `${q} lots`);
  const price = (p: bigint) => (m ? `${showPrice(m, p)} ${m.quote.symbol}` : `${p} units`);
  switch (e.type) {
    case EventType.ORDER_OPEN: return `order ${e.id} rests: ${side} ${lots(e.qty_rem)} at ${price(e.price)}${e.expires_at ? `, expires ${new Date(e.expires_at * 1000).toISOString()}` : ''}`;
    case EventType.TRADE: return `trade: ${e.taker} took ${lots(e.qty)} from order ${e.id} of ${e.owner} at ${price(e.price)}, ${lots(e.qty_rem)} left in it`;
    case EventType.ORDER_CANCEL: return `order ${e.id} cancelled (${Object.keys(CancelReason).find((k) => CancelReason[k as keyof typeof CancelReason] === e.reason)?.toLowerCase()})`;
    case EventType.ORDER_TRUNCATED: return `order ${e.id} stopped by the work budget: the rest came back`;
    case EventType.ORDER_REDUCED: return `order ${e.id} reduced to ${lots(e.qty_rem)}`;
    case EventType.TRIGGER_OPEN: return `trigger ${e.id} set: ${side} ${lots(e.qty)} when the price reaches ${price(e.price)}, limit ${price(e.limit_price)}${e.flags & OrderFlag.IOC ? ' IOC' : ''}${e.sibling ? `, OCO with ${e.sibling}` : ''}`;
    case EventType.TRIGGER_CANCEL: return `trigger ${e.id} cancelled (${Object.keys(CancelReason).find((k) => CancelReason[k as keyof typeof CancelReason] === e.reason)?.toLowerCase()})`;
    case EventType.TRIGGER_FIRED: return `trigger ${e.id} fired: ${side} ${lots(e.qty)} at up to ${price(e.limit_price)}`;
    case EventType.TRIGGER_REQUEUED: return `trigger ${e.id} back in the queue, armed, with ${lots(e.qty_rem)} left`;
    case EventType.DEPOSIT: return `deposit by ${e.owner}`;
    case EventType.WITHDRAW: return `withdrawal by ${e.owner}`;
    case EventType.SWAP: return `swap by ${e.owner}`;
    default: return `event ${e.type}`;
  }
}

export interface DryRun {
  ok: boolean;
  /** The contract's own words when it refused: `insufficient balance`, `market not found`… */
  error?: string;
  /** What each top-level action returned (placeorder: order_id, filled, rested…). */
  results: unknown[];
  events: OrderbookEvent[];
  /** Microseconds the node spent, about what the transaction costs in CPU. */
  elapsed: number;
}

/**
 * Execute `actions` on a node without committing them: no key, no signature,
 * nothing sent. The node checks everything a block would, except signatures.
 */
/** The actions with Alcor's CPU payer's `noop` first, when asked: the chain then bills the CPU to the payer. */
function withPayer(chain: Chain, actions: ActionJson[], payer: boolean): ActionJson[] {
  if (!payer) return actions;
  if (!chain.payer) throw new Error(`There is no CPU payer on ${chain.name}`);
  const { account, permission } = chain.payer;
  return [{ account, name: 'noop', authorization: [{ actor: account, permission }], data: {} }, ...actions];
}

/**
 * Runs the transaction on a node without a key. The CPU is billed as it would be: to the first signer, or, with
 * `payer`, to Alcor's CPU payer. An account short of CPU fails here as it would on the chain. Results and events
 * are those of your actions; the payer's noop is left out.
 */
export async function dryRun(chain: Chain, actions: ActionJson[], { payer = false } = {}): Promise<DryRun> {
  const { rpc, abis } = bookOf(chain);
  const { tx } = await buildTransaction(rpc, abis, withPayer(chain, actions, payer), { nonce: false });
  try {
    const { processed: p } = await rpc.call<{ processed: any }>('/v1/chain/compute_transaction', { transaction: packTransaction(tx) });
    if (p.except) return { ok: false, error: p.except.stack?.[0]?.data?.s ?? p.except.message, results: [], events: [], elapsed: p.elapsed };
    const top = flattenTraces(p.action_traces).filter((t) => t.creator_action_ordinal === 0).slice(payer ? 1 : 0);
    return {
      ok: true,
      results: await Promise.all(top.map((t) => decodeReturn(abis, t))),
      events: eventsFromTraces(p.action_traces, BOOK),
      elapsed: p.elapsed,
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message, results: [], events: [], elapsed: 0 };
  }
}

/** Where a key is kept: one file per chain, account and permission. The same name on two chains is two accounts. */
export const keyFile = (chain: Chain, account: string, permission: string) => `keys/${chain.id}/${account}@${permission}.json`;

export interface Signer {
  account: string;
  permission: string;
  key: PrivateKey;
}

/**
 * The key for `account@permission`, from `keys/<chain>/<account>@<permission>.json`
 * (`{"key": "PVT_K1_…"}`, readable by you alone) or the file `ALCOR_KEY_FILE`
 * names. Checked against the account on chain before anything is signed.
 * Never printed, never taken from the command line.
 */
export async function loadSigner(chain: Chain, account: string, permission: string): Promise<Signer> {
  const file = process.env.ALCOR_KEY_FILE ?? keyFile(chain, account, permission);
  let mode: number;
  try {
    mode = statSync(file).mode;
  } catch {
    throw new Error(`No key file ${file}. Make a trading key with 16-trade-key.ts, or put {"key": "PVT_K1_…"} there with chmod 600.`);
  }
  if (mode & 0o077) throw new Error(`${file} is readable by others: chmod 600 ${file}`);
  const key = PrivateKey.from(JSON.parse(readFileSync(file, 'utf8')).key);

  const res = await fetch(`${chain.rpc}/v1/chain/get_account`, { method: 'POST', body: JSON.stringify({ account_name: account }) });
  if (!res.ok) throw new Error(`${account} does not exist on ${chain.name}`);
  const perm = ((await res.json()).permissions as any[]).find((p) => p.perm_name === permission);
  if (!perm) throw new Error(`${account} has no permission ${permission} on ${chain.name}`);
  const pub = key.toPublic();
  if (!perm.required_auth.keys.some((k: { key: string }) => PublicKey.from(k.key).equals(pub))) {
    throw new Error(`The key in ${file} (${pub}) is not a key of ${account}@${permission} on ${chain.name}`);
  }
  return { account, permission, key };
}

export interface Sent {
  id: string;
  block: number;
  events: OrderbookEvent[];
}

/**
 * Sign `actions` with the key and broadcast them as one transaction. With
 * `payer`, Alcor's CPU payer goes first and cosigns: the CPU is billed to it,
 * within its rate limits (300 transactions an hour per account).
 */
export async function send(chain: Chain, actions: ActionJson[], signer: Signer, { payer = false } = {}): Promise<Sent> {
  const { rpc, abis } = bookOf(chain);
  const { tx, chainId } = await buildTransaction(rpc, abis, withPayer(chain, actions, payer));
  const signatures = [String(signer.key.signDigest(tx.signingDigest(chainId)))];
  if (payer) signatures.push(await cosign(chain, Serializer.encode({ object: tx }).hexString));
  const res = await rpc.call<{ transaction_id: string; processed: { block_num: number; action_traces: any[] } }>(
    '/v1/chain/push_transaction', packTransaction(tx, signatures),
  );
  return { id: res.transaction_id, block: res.processed.block_num, events: eventsFromTraces(res.processed.action_traces, BOOK) };
}

async function cosign(chain: Chain, serializedTransaction: string): Promise<string> {
  const res = await fetch(`${chain.payer!.url}/cosign`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ serializedTransaction }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`The CPU payer refused: ${data.error ?? res.status}`);
  return data.signature;
}

/**
 * Drop the token `open` actions whose row exists already. The swap route and
 * the SDK put one before a payout so it cannot fail for a missing row; the
 * payer on WAX covers `open` on eosio.token only, so skipping the needless ones
 * keeps a transaction payable.
 */
export async function withoutNeedlessOpens(chain: Chain, actions: ActionJson[]): Promise<ActionJson[]> {
  const keep: ActionJson[] = [];
  for (const a of actions) {
    if (a.name !== 'open') {
      keep.push(a);
      continue;
    }
    const { owner, symbol } = a.data as { owner: string; symbol: string };
    const code = symbol.split(',')[1];
    const res = await fetch(`${chain.rpc}/v1/chain/get_currency_balance`, {
      method: 'POST', body: JSON.stringify({ code: a.account, account: owner, symbol: code }),
    });
    const rows = res.ok ? ((await res.json()) as string[]) : [];
    if (rows.length === 0) keep.push(a);
  }
  return keep;
}

/**
 * Dry-run `actions`, print the outcome, and send them only with `--send`.
 * Exits non-zero when the node refuses them. Returns what was sent, or
 * `undefined` on a dry run.
 */
export async function dryRunThenSend(
  chain: Chain,
  actions: ActionJson[],
  opts: {
    account: string; permission: string; send: boolean; payer: boolean;
    /** To print amounts and prices in tokens: the market, or every market the events may touch. */
    market?: Market; markets?: Map<bigint, Market>;
    onDryRun?: (dry: DryRun) => void;
  },
): Promise<Sent | undefined> {
  const dry = await dryRun(chain, actions, { payer: opts.payer });
  if (!dry.ok) {
    console.error(`\nThe chain would refuse it: ${dry.error}`);
    process.exit(1);
  }
  opts.onDryRun?.(dry);
  const marketOf = (e: OrderbookEvent) => opts.market ?? opts.markets?.get(e.market_id);
  for (const e of dry.events) console.log(`  ${describeEvent(e, marketOf(e))}`);
  console.log(`Dry run passed (${dry.elapsed} µs of CPU).`);
  if (!opts.send) {
    console.log('Nothing was sent. Add --send to sign and broadcast it.');
    return undefined;
  }
  let sent: Sent;
  try {
    const signer = await loadSigner(chain, opts.account, opts.permission);
    sent = await send(chain, actions, signer, { payer: opts.payer });
  } catch (err) {
    // A missing or wrong key, the payer's limits, or a price that moved between the dry run and the block.
    console.error(`\nNot sent: ${(err as Error).message}`);
    process.exit(1);
  }
  console.log(`\nSent in block ${sent.block}: ${explorerTx(chain, sent.id)}`);
  for (const e of sent.events) console.log(`  ${describeEvent(e, marketOf(e))}`);
  return sent;
}
