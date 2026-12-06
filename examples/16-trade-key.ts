/**
 * A key for a trading bot that can trade and nothing else: a `trade`
 * permission on the account, linked to book.alcor's order actions (place,
 * buy by amount, reduce, cancel, stops and OCO). Stolen, it can place and
 * cancel orders with the funds already on the book; it cannot deposit,
 * withdraw or transfer a token.
 *
 * This script makes the key here and writes it to keys/<chain>/<account>@trade.json,
 * readable by you alone (never printed). It does not change the account:
 * it prints the transaction the account's owner signs with their wallet, and
 * dry-runs it. Then run the other examples with --permission=trade.
 *
 *   node examples/16-trade-key.ts wax alice
 *
 * Deposits and withdrawals stay with the owner's wallet (active). Changing
 * permissions is the owner's decision: an agent never signs this itself.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { PrivateKey } from '@wharfkit/antelope';

import { args } from '../src/alcor.ts';
import { BOOK, chainOf, dryRun, keyFile } from '../src/trade.ts';

const [chainId, account] = args('16-trade-key.ts <telos|wax|xpr> <account>', 2);
const chain = chainOf(chainId, true);
const file = keyFile(chain, account, 'trade');
if (existsSync(file)) {
  console.error(`${file} exists already: that key may be on the account. Not overwriting it.`);
  process.exit(1);
}

const TRADE_ACTIONS = ['placeorder', 'buyquote', 'reduceorder', 'cancel', 'cancelcloid', 'cancelall', 'placetrigger', 'placeoco', 'canceltrig', 'cranktrig'];
const key = PrivateKey.generate('K1');
const auth = [{ actor: account, permission: 'active' }];
const actions = [
  {
    account: 'eosio', name: 'updateauth', authorization: auth,
    data: { account, permission: 'trade', parent: 'active', auth: { threshold: 1, keys: [{ key: String(key.toPublic()), weight: 1 }], accounts: [], waits: [] } },
  },
  // Only actions that trade the funds already on the book. Never link `withdraw` or a token's `transfer` to a bot key:
  // that is the money itself. (A key can still trade badly: keep on the book only what the bot may lose.)
  ...TRADE_ACTIONS.map((type) => ({
    account: 'eosio', name: 'linkauth', authorization: auth, data: { account, code: BOOK, type, requirement: 'trade' },
  })),
];

const dry = await dryRun(chain, actions);
if (!dry.ok) {
  console.error(`The chain would refuse it: ${dry.error}`);
  process.exit(1);
}

mkdirSync(`keys/${chain.id}`, { recursive: true });
writeFileSync(file, JSON.stringify({ account, permission: 'trade', key: key.toString() }, null, 2), { mode: 0o600 });
console.log(`Trade key for ${account} on ${chain.name}: ${key.toPublic()}; private key in ${file}.`);
console.log(`\nThe owner signs this with their wallet (it adds ${account}@trade; the dry run passed):\n`);
console.log(JSON.stringify({ actions }, null, 2));
console.log(`\nWith cleos: cleos -u ${chain.rpc} push transaction '${JSON.stringify({ actions })}'`);
