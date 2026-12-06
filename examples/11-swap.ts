/**
 * Swap one token for another at the best price on Alcor: the route service
 * splits the trade across the AMM pools and the order books and answers with
 * the actions to sign. This script shows the route, dry-runs it on a node, and
 * sends it only with --send.
 *
 *   node examples/11-swap.ts wax alice wax-eosio.token tlm-alien.worlds 100
 *   node examples/11-swap.ts telos alice usdc-wrap.alcor usdt-wrap.alcor 50 --slippage=0.1
 *   node examples/11-swap.ts wax alice wax-eosio.token tlm-alien.worlds 100 --send --payer
 *
 * Token ids are `<symbol>-<contract>` in lower case. `amount` is in tokens
 * (`1.5`). --slippage is in percent (default 0.3): the swap fails rather than
 * pay less than `minReceived`. --permission picks the key (default active).
 * --payer has Alcor pay the CPU (Telos and WAX).
 *
 * Sending needs a key in keys/<chain>/<account>@<permission>.json: see src/trade.ts.
 */
import { args, flag } from '../src/alcor.ts';
import { chainOf, dryRunThenSend, withoutNeedlessOpens } from '../src/trade.ts';
import type { ActionJson } from '@alcorexchange/orderbook-sdk';

const [chainId, account, input, output, amount] = args(
  '11-swap.ts <telos|wax|xpr|eos> <account> <input token id> <output token id> <amount> [--slippage=0.3] [--permission=active] [--send] [--payer]',
  5,
);
const chain = chainOf(chainId);
const permission = String(flag('permission') ?? 'active');
const slippage = String(flag('slippage') ?? '0.3');

interface Route {
  input: { symbol: string; amount: string };
  output: { symbol: string; amount: string };
  minReceived: string;
  priceImpact: string;
  routes: { percent: number; input: string; output: string; hops: { venue: string; pool?: number; market?: number; contract?: string; output: string }[] }[];
  actions: ActionJson[];
}

const q = new URLSearchParams({ tradeType: 'exactIn', input, output, amount, slippage, account, permission });
const res = await fetch(`${chain.host}/api/v3/swapRouter/getRoute?${q}`);
const route = (await res.json()) as Route & { error?: string };
if (!res.ok) {
  // 400: a bad parameter (`Unknown token`, `Invalid amount`…). 404: no route between the two tokens.
  console.error(`No swap: ${route.error}`);
  process.exit(1);
}

console.log(`${route.input.amount} ${route.input.symbol} → about ${route.output.amount} ${route.output.symbol} on ${chain.name}`);
console.log(`at least ${route.minReceived} ${route.output.symbol} (slippage ${slippage}%), price impact ${route.priceImpact}%`);
for (const r of route.routes) {
  // venue: `amm` (a pool of swap.alcor), `orderbook` (book.alcor, or the old alcordexmain), `convert` (A ⇄ EOS on Vaulta).
  const path = r.hops.map((h) => (h.venue === 'amm' ? `pool ${h.pool}` : h.venue === 'orderbook' ? `book ${h.contract} #${h.market}` : `${h.venue} ${h.contract}`)).join(' → ');
  console.log(`  ${String(r.percent).padStart(3)}%  ${r.input} → ${r.output}  via ${path}`);
}

// The route puts `open` of your output token row before an order book leg, so the payout cannot fail
// for a missing row. Skip the ones you have: less RAM, and the WAX payer covers `open` on eosio.token only.
const actions = await withoutNeedlessOpens(chain, route.actions);

// Quote and send close together: the price moves with every block, and minReceived protects you only down to itself.
await dryRunThenSend(chain, actions, { account, permission, send: flag('send') === true, payer: flag('payer') === true });
