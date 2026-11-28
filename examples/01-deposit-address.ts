/**
 * A deposit address for one of your users.
 *
 * Asked for on the network the user sends from (`on`): whatever they send to
 * it there, from a wallet or straight from an exchange, is paid out to your
 * account with your memo. Ask again every time you show it: the same request
 * always answers the same address, and the minimums move with gas. Another
 * network is the same request with another `on`.
 *
 *   node examples/01-deposit-address.ts wax yourproject bsc user-42
 */
import { ApiError, post, printAddress, args, NETWORKS, type DepositAddress } from '../src/alcor.ts';

const [chain, to, on, memo] = args(`01-deposit-address.ts <telos|wax|xpr|vaulta> <your account> <${NETWORKS.join('|')}> [memo]`, 3);

try {
  const a = await post<DepositAddress>('/v1/deposit-addresses', { chain, to, on, ...(memo ? { memo } : {}) });
  console.log(`Pays out to ${a.destination.to} on ${a.destination.chain}${a.memo ? `, memo "${a.memo}"` : ''}`);
  printAddress(a);
} catch (err) {
  // INVALID_REQUEST: a deposit there would only come back (no such account, a bad memo). Show the message.
  // RATE_LIMITED: 20 new addresses (a destination on a network) an hour from one client. An address asked for before always answers.
  if (err instanceof ApiError) console.error(err.message);
  else throw err;
  process.exit(1);
}
