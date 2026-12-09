/**
 * Open an account for a player of your app, paid by your app: one transfer from
 * your account to Alcor's account factory, which creates the account in the
 * same transaction and puts on it whatever is left after the fee.
 *
 * The keys are the player's public keys. With Alcor Signer they come from the
 * player's browser: `createAccountKeys` in the WharfKit plugin answers `owner`
 * (PUB_K1_…, from the passkey's 24 words) and `active` (the passkey, PUB_WA_…).
 * Never make the player's keys on your server: whoever holds a private key owns
 * the account.
 *
 *   node examples/18-open-account.ts wax seedgrowgame player1 PUB_K1_… PUB_WA_…
 *   node examples/18-open-account.ts wax seedgrowgame player1 PUB_K1_… PUB_WA_… --send
 *   node examples/18-open-account.ts wax seedgrowgame player1 PUB_K1_… PUB_WA_… --amount=5.00000000 --send
 *
 * The nick becomes `player1.al` on WAX, `player1.ac` on Telos, and `player1` as
 * it is on XPR. Without --send it only dry-runs. --amount sends more than the
 * fee: the rest lands on the new account. The key of the paying account is read
 * from keys/<chain>/<account>@active.json, as in the other examples.
 */
import { PublicKey } from '@wharfkit/antelope';

import { args, flag } from '../src/alcor.ts';
import { chainOf, dryRunThenSend, type Chain } from '../src/trade.ts';

const FACTORIES: Partial<Record<Chain['id'], { contract: string; suffix: string; symbol: string; precision: number }>> = {
  telos: { contract: 'ac', suffix: '.ac', symbol: 'TLOS', precision: 4 },
  wax: { contract: 'al', suffix: '.al', symbol: 'WAX', precision: 8 },
  xpr: { contract: 'ac.alcor', suffix: '', symbol: 'XPR', precision: 4 },
};

const [chainId, payer, nick, ownerKey, activeKey] = args(
  '18-open-account.ts <telos|wax|xpr> <paying account> <nick> <owner key> <active key> [--amount=<more than the fee>] [--send]',
  5,
);
const chain = chainOf(chainId);
const factory = FACTORIES[chain.id];
if (!factory) {
  console.error(`There is no account factory on ${chain.name}.`);
  process.exit(2);
}

const account = nick + factory.suffix;
const nickOk = factory.suffix ? /^[a-z1-5]{1,9}$/.test(nick) : /^[a-z1-5]{4,12}$/.test(nick);
if (!nickOk) {
  console.error(factory.suffix ? 'A nick is 1–9 characters of a-z and 1-5, no dot.' : 'A name on XPR is 4–12 characters of a-z and 1-5, no dot.');
  process.exit(2);
}

/** The factory takes PUB_K1_, PUB_R1_ and PUB_WA_ with a valid checksum; the legacy EOS… form it refuses. */
function key(text: string, role: string): string {
  if (!text.startsWith('PUB_')) throw new Error(`The ${role} key must be PUB_K1_, PUB_R1_ or PUB_WA_, not ${text.slice(0, 7)}…`);
  return String(PublicKey.from(text));
}

async function rpc<T>(path: string, body: unknown): Promise<{ ok: boolean; json: T }> {
  const res = await fetch(`${chain.rpc}/v1/chain/${path}`, { method: 'POST', body: JSON.stringify(body) });
  return { ok: res.ok, json: (await res.json()) as T };
}

const memo = `${account}:${key(ownerKey, 'owner')}:${key(activeKey, 'active')}`;
if (new TextEncoder().encode(memo).length > 256) throw new Error('The memo is longer than 256 bytes');

// Free means the node does not know the name. A name that exists is refused by the factory anyway.
if ((await rpc('get_account', { account_name: account })).ok) {
  console.error(`${account} exists already on ${chain.name}. Ask the player for another name.`);
  process.exit(1);
}

// Fees change: read the factory's own table, never a number from memory.
const fees = await rpc<{ rows: { fee: string }[] }>('get_table_rows', { code: factory.contract, scope: 'eosio.token', table: 'fees', json: true });
const fee = fees.json.rows.map((row) => row.fee).find((fee) => fee.endsWith(` ${factory.symbol}`));
if (!fee) throw new Error(`${factory.contract} lists no fee in ${factory.symbol}`);

const toUnits = (amount: string) => {
  const [whole, frac = ''] = amount.split(' ')[0].split('.');
  if (frac.length !== factory.precision) throw new Error(`${amount}: ${factory.symbol} has ${factory.precision} decimals`);
  return BigInt(whole + frac);
};
const amount = flag('amount');
const quantity = typeof amount === 'string' ? `${amount} ${factory.symbol}` : fee;
if (toUnits(quantity) < toUnits(fee)) {
  console.error(`${quantity} is below the account fee, ${fee}.`);
  process.exit(1);
}

console.log(`Open ${account} on ${chain.name}: ${payer} sends ${quantity} to ${factory.contract} (fee ${fee}).`);
console.log(`  owner  ${memo.split(':')[1]}`);
console.log(`  active ${memo.split(':')[2]}`);

const sent = await dryRunThenSend(
  chain,
  [
    {
      account: 'eosio.token',
      name: 'transfer',
      authorization: [{ actor: payer, permission: 'active' }],
      data: { from: payer, to: factory.contract, quantity, memo },
    },
  ],
  { account: payer, permission: 'active', send: flag('send') === true, payer: false },
);

if (sent) console.log(`\n${account} is created by this transaction. The player can now log in with Alcor Signer.`);
