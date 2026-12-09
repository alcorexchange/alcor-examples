# Alcor examples

Small, runnable scripts for building on [Alcor](https://alcor.exchange): swaps at the best route, the order
book, trading bots, deposit addresses (crypto payments and top-ups from any wallet or exchange), sign-up by
deposit, addresses that swap, transfer streams, the bridge's light clients and Sign-In with Antelope through
Alcor Signer. Each one is a single file you can read in a minute, hand to an AI agent, or copy into your project.

Nothing here moves money unless you say so. The trading scripts run dry by default: a public node executes the
transaction without committing it, with no key, and prints what it would do or the contract's error. Only
`--send` signs and broadcasts, with a key from a file. The other scripts never sign at all.

```bash
npm install
node examples/11-swap.ts wax youraccount wax-eosio.token tlm-alien.worlds 100
node examples/01-deposit-address.ts wax yourproject bsc user-42
```

Using Claude Code? Install these as a skill: `/plugin marketplace add alcorexchange/alcor-examples`, then
`/plugin install alcor@alcor-examples`. Other agents: point them at [AGENTS.md](AGENTS.md).

Node 22.18 or later runs the `.ts` files as they are. `npm run typecheck` checks them.

## Trading

| Script | What it does |
| --- | --- |
| [`10-markets.ts`](examples/10-markets.ts) | The order book markets on a chain in tokens: best bid and ask, last trade, volume, and the rules every order meets (lot, price step, minimum, fees) |
| [`11-swap.ts`](examples/11-swap.ts) | Swap at the best price across the AMM pools and the order books: the route, a dry run, `--send` |
| [`12-limit-order.ts`](examples/12-limit-order.ts) | A limit order on `book.alcor` with every rule checked first: whole lots, the price grid, the minimum, the funds; post-only, IOC, expiry |
| [`13-account.ts`](examples/13-account.ts) | Balances on the book, open orders and stops; cancel by cloid or id, reduce an order in place, cancel a stop, cancel a market, withdraw to the wallet or an exchange |
| [`14-watch-book.ts`](examples/14-watch-book.ts) | A live order book kept locally from a snapshot and the WebSocket, with gaps and forks handled, and an account's fills |
| [`15-market-maker.ts`](examples/15-market-maker.ts) | A minimal market maker: one transaction per update, post-only-skip, expiring quotes, a requote threshold, cancel on exit |
| [`16-trade-key.ts`](examples/16-trade-key.ts) | A key for a bot that can only trade what is on the book, never withdraw: a `trade` permission, for the owner to sign in their wallet |
| [`17-stop-order.ts`](examples/17-stop-order.ts) | Stop-market, stop-limit, take-profit and OCO, checked as the contract checks them; when they fire and what can stop them; crank the due ones |

[`src/trade.ts`](src/trade.ts) holds what they share: the networks, the dry run, the key file, sending with
Alcor's CPU payer, prices on the tick grid. Order book math and actions come from
[`@alcorexchange/orderbook-sdk`](https://www.npmjs.com/package/@alcorexchange/orderbook-sdk).

### Keys

`--send` signs with the key in `keys/<chain>/<account>@<permission>.json` (`{"key": "PVT_K1_…"}`, `chmod 600`;
`keys/` is ignored by git), or the file `ALCOR_KEY_FILE` names. The key is checked against the account on chain
before anything is signed. For a bot, make a key that can only trade with `16-trade-key.ts` and run with
`--permission=trade`: stolen, it cannot withdraw or transfer anything.

## Payments, accounts, the bridge, sign-in

| Script | What it does |
| --- | --- |
| [`01-deposit-address.ts`](examples/01-deposit-address.ts) | A deposit address for one of your users on the network they send from: whatever they send there, straight from an exchange too, is paid out to your account with your memo |
| [`02-follow-address.ts`](examples/02-follow-address.ts) | Follow a deposit address live: the money at the address, then the crossing to the payout (server-sent events) |
| [`03-create-account.ts`](examples/03-create-account.ts) | Sign up a user with no wallet: an address whose first deposit creates `<nick>.ac` on Telos with keys made locally |
| [`18-open-account.ts`](examples/18-open-account.ts) | Open an account for a player of your dApp, paid by your dApp: one transfer to the account factory on Telos, WAX or XPR with the player's public keys (from [Alcor Signer](https://sign.alcor.exchange)'s `createAccountKeys`), dry-run first |
| [`04-account-status.ts`](examples/04-account-status.ts) | Where a sign-up address stands: account created, money waiting, the name taken |
| [`05-credit-users.ts`](examples/05-credit-users.ts) | A backend following every deposit paid out to your account, for all your users at once |
| [`06-swap-address.ts`](examples/06-swap-address.ts) | An address that swaps on the way (beta): USDC on Polygon in, GRAM on TON out, with a live estimate |
| [`07-light-clients.ts`](examples/07-light-clients.ts) | The bridge's light clients as your contract would read them: proved blocks on Telos, trusted Telos roots on EVM chains |
| [`08-invoice.ts`](examples/08-invoice.ts) | Crypto payments for an order: an address per invoice with the order id as memo, then wait until it is paid |
| [`contract/payments.cpp`](contract/payments.cpp) | The merchant contract on Telos, WAX, XPR or Vaulta that receives those payments: `on_notify`, the checks, never failing the transfer |
| [`09-verify-proof.ts`](examples/09-verify-proof.ts) | Sign-In with Antelope: check on your backend that a person controls an account, from a proof they signed with their passkey in [Alcor Signer](https://sign.alcor.exchange). Nothing to deploy |
| [`contract/msgproof.cpp`](contract/msgproof.cpp) | The same check in a contract: `verify` is read-only, `consume` lets a proof pass once |

[`src/alcor.ts`](src/alcor.ts) holds what they share: the API calls, the event-stream reader, a Telos table
read, and printing an address the way a user should see it. [`src/proof.ts`](src/proof.ts) builds and verifies
Alcor Signer proofs: copy it into your backend as it is.

## Settings

| Variable | Default |
| --- | --- |
| `ALCOR_API` | `https://api.alcor.exchange` |
| `ALCOR_BRIDGE_API` | `https://telos.alcor.exchange/api/bridge` |
| `TELOS_RPC`, `WAX_RPC`, `XPR_RPC`, `EOS_RPC` | `https://<telos\|wax\|proton\|eos>.greymass.com` |
| `ALCOR_KEY_FILE` | `keys/<chain>/<account>@<permission>.json` |

## Read more

* [Order book](https://docs.alcor.exchange/developers-api/order-book): `book.alcor`, its units, fees and limits; [SDK](https://docs.alcor.exchange/developers-api/order-book/sdk), [market making](https://docs.alcor.exchange/developers-api/order-book/market-making), [order book API](https://docs.alcor.exchange/api/order-book)
* [Swap route](https://docs.alcor.exchange/api/swap-route): the best route, ready to sign; [API reference](https://api.alcor.exchange/docs) for prices, pools and markets
* [CPU payer](https://docs.alcor.exchange/api/cpu-payer): Alcor pays the CPU on Telos and WAX
* [Bridge](https://docs.alcor.exchange/api/bridge): the integration guide: deposit addresses, link, widget, API, contracts
* [Account factory](https://docs.alcor.exchange/developers-api/account-factory): accounts on Telos, WAX and XPR from one transfer
* [Light clients](https://docs.alcor.exchange/developers-api/light-clients): checking other chains in your own contract
* [Alcor Signer](https://docs.alcor.exchange/alcor-signer): the passkey wallet, its WharfKit plugin and Sign-In with Antelope
* [Full API reference](https://telos.alcor.exchange/api/bridge/docs), [signing on every chain](https://telos.alcor.exchange/api/bridge/docs/bot), [OpenAPI](https://telos.alcor.exchange/api/bridge/openapi.yaml)
* [AGENTS.md](AGENTS.md): the rules for an AI agent using these

## License

MIT
