/**
 * The few calls every example shares: the bridge API, its server-sent event
 * streams, and a Telos node. No keys, no signing: nothing here moves money.
 */

export const BRIDGE_API = process.env.ALCOR_BRIDGE_API ?? 'https://telos.alcor.exchange/api/bridge';
export const TELOS_RPC = process.env.TELOS_RPC ?? 'https://telos.greymass.com';

/** An answer the API refused, with its `code` (`INVALID_REQUEST`, `NAME_TAKEN`, `RATE_LIMITED`…) and message. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(`${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
  }
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BRIDGE_API}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new ApiError(res.status, data.code ?? 'ERROR', data.error ?? res.statusText);
  return data as T;
}

export const get = <T>(path: string) => call<T>('GET', path);
export const post = <T>(path: string, body: unknown) => call<T>('POST', path, body);

/** A token a deposit address takes on one network. Amounts are raw units: divide by 10^decimals. */
export interface DepositToken {
  symbol: string;
  token: string;
  decimals: number;
  min: string;
  max: string | null;
  /** What to show as the minimum: enough to be forwarded now, gas included. */
  least?: string;
}

/**
 * A deposit address, asked for on one network (`on`): the answer carries that
 * network's address only, and the bridge watches it there only. The same
 * destination on another network is the same request with another `on`.
 */
export interface DepositAddress {
  /** The registration: ask its status, stream and estimate by it (or by `deposit.address`). */
  id: string;
  destination: { chain: string; to: string };
  memo?: string;
  account?: string;
  buys?: { symbol: string; precision: number };
  deposit: {
    /** The network, by its id in `/v1/fees`. */
    id: string;
    name: string;
    chainId: number;
    /** The address to show: on that network only. */
    address: string;
    /** On TON: the raw `0:…` form, as the bridge's transfers spell it. */
    rawAddress?: string;
    /** On NEAR: whether the address is opened yet. Show it only once it is. */
    ready?: boolean;
    tokens: DepositToken[];
  };
}

/** The network ids `on` takes, as of 2026-11-28 — `/v1/fees` lists them live. NEAR addresses are handed out on alcor.exchange only. */
export const NETWORKS = ['mainnet', 'bsc', 'polygon', 'ton', 'sui', 'solana'] as const;

/** A raw amount as a decimal string: `5050505` with 6 decimals is `5.050505`. */
export function units(raw: string, decimals: number): string {
  const padded = raw.padStart(decimals + 1, '0');
  const whole = padded.slice(0, padded.length - decimals);
  const fraction = padded.slice(padded.length - decimals).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

/** Print a deposit address the way a user should see it: its network, tokens, minimums, and the warning. */
export function printAddress(a: DepositAddress): void {
  const d = a.deposit;
  console.log(`\n${d.name}: ${d.address}`);
  for (const t of d.tokens) {
    const least = units(t.least ?? t.min, t.decimals);
    const max = t.max === null ? 'no limit' : `max ${units(t.max, t.decimals)}`;
    console.log(`  ${t.symbol.padEnd(5)} from ${least} (${max})`);
  }
  console.log(`\nOn ${d.name} only. Sending on any other network may lose the money.`);
}

export type StreamHandlers = Record<string, (data: any) => void>;

/**
 * Follow a server-sent event stream, the way a browser's `EventSource` does:
 * named events, reconnecting after a drop with `Last-Event-ID`, so the server
 * sends again what was missed. Runs until `signal` aborts.
 */
export async function follow(path: string, handlers: StreamHandlers, signal?: AbortSignal): Promise<void> {
  let lastId: string | undefined;
  while (!signal?.aborted) {
    try {
      const res = await fetch(`${BRIDGE_API}${path}`, {
        headers: { accept: 'text/event-stream', ...(lastId ? { 'last-event-id': lastId } : {}) },
        signal,
      });
      if (!res.ok || !res.body) throw new Error(`stream answered ${res.status}`);
      lastId = await readEvents(res.body, handlers, lastId);
    } catch (err) {
      if (signal?.aborted) return;
      console.error(`stream dropped (${(err as Error).message}), reconnecting`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

async function readEvents(body: ReadableStream<Uint8Array>, handlers: StreamHandlers, lastId?: string) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        else if (line.startsWith('id:')) lastId = line.slice(3).trim();
      }
      if (data.length && handlers[event]) handlers[event](JSON.parse(data.join('\n')));
    }
  }
  return lastId;
}

/**
 * A Telos contract's table, read straight from a node: the last rows by its
 * primary key, or by a secondary `index` (2 for the first one, a uint64 key).
 */
export async function telosTable<T>(code: string, table: string, opts: { limit?: number; reverse?: boolean; index?: number } = {}) {
  const res = await fetch(`${TELOS_RPC}/v1/chain/get_table_rows`, {
    method: 'POST',
    body: JSON.stringify({
      code, scope: code, table, json: true, limit: opts.limit ?? 1, reverse: opts.reverse ?? true,
      ...(opts.index ? { index_position: opts.index, key_type: 'i64' } : {}),
    }),
  });
  if (!res.ok) throw new Error(`${TELOS_RPC} answered ${res.status} for ${code}::${table}`);
  return ((await res.json()) as { rows: T[] }).rows;
}

/** The command line's arguments after the script, flags (`--name`, `--name=value`) left out, or a usage line and exit. */
export function args(usage: string, required: number): string[] {
  const list = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (list.length < required) {
    console.error(`usage: ${usage}`);
    process.exit(2);
  }
  return list;
}

/** A flag of the command line: `--send` is `true`, `--size=100` is `'100'`, an absent flag is `undefined`. */
export function flag(name: string): string | true | undefined {
  for (const a of process.argv.slice(2)) {
    if (a === `--${name}`) return true;
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
  }
  return undefined;
}
