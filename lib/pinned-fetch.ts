import { Agent, fetch as undiciFetch } from 'undici';
import type { RequestInit as UndiciRequestInit } from 'undici';
import type { LookupFunction } from 'node:net';

export interface ResolvedAddress {
  address: string;
  family: number;
}

// Dispatchers are pooled per validated address set so keep-alive connections are
// reused. The pool is bounded so hostile hostnames cannot grow it without limit.
// Undici defaults headersTimeout/bodyTimeout to 300s, which would prematurely
// abort long-running 600s image/reasoning requests — callers own timeouts via
// AbortSignal, so disable undici's lower internal caps.
const MAX_PINNED_DISPATCHERS = 128;
const pinnedDispatchers = new Map<string, Agent>();
let defaultUnpinnedAgent: Agent | null = null;

function getDefaultUnpinnedAgent(): Agent {
  if (!defaultUnpinnedAgent || defaultUnpinnedAgent.closed || defaultUnpinnedAgent.destroyed) {
    defaultUnpinnedAgent = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
  }
  return defaultUnpinnedAgent;
}

export function createPinnedDispatcher(addresses: ResolvedAddress[]): Agent {
  if (addresses.length === 0) {
    throw new Error('createPinnedDispatcher requires at least one address');
  }
  const pinned = addresses.map(({ address, family }) => ({ address, family }));
  const key = pinned
    .map((entry) => `${entry.address}/${entry.family}`)
    .join('|');
  const cached = pinnedDispatchers.get(key);
  if (cached && !cached.closed && !cached.destroyed) {
    // Refresh recency for LRU eviction.
    pinnedDispatchers.delete(key);
    pinnedDispatchers.set(key, cached);
    return cached;
  }

  const lookup: LookupFunction = (hostname, options, callback) => {
    const requestedFamily = options.family === 4 || options.family === 6 ? options.family : 0;
    const matched = requestedFamily
      ? pinned.filter((entry) => entry.family === requestedFamily)
      : pinned;
    if (matched.length === 0) {
      const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as NodeJS.ErrnoException;
      err.code = 'ENOTFOUND';
      callback(err, '', 0);
      return;
    }
    if (options.all) {
      callback(null, matched.map(({ address, family }) => ({ address, family })));
      return;
    }
    const first = matched[0];
    callback(null, first.address, first.family);
  };
  const dispatcher = new Agent({
    connect: { lookup },
    headersTimeout: 0,
    bodyTimeout: 0,
  });
  pinnedDispatchers.set(key, dispatcher);
  while (pinnedDispatchers.size > MAX_PINNED_DISPATCHERS) {
    const oldestKey = pinnedDispatchers.keys().next().value;
    if (oldestKey === undefined || oldestKey === key) break;
    const oldest = pinnedDispatchers.get(oldestKey);
    pinnedDispatchers.delete(oldestKey);
    void oldest?.close().catch(() => undefined);
  }
  return dispatcher;
}

/** Fetch with DNS pinned to already-validated addresses, closing the lookup/resolve TOCTOU gap.
 *  An empty address list falls back to an unpinned Agent (trusted server-side targets)
 *  with matching timeout behavior. */
export function fetchPinned(
  url: string | URL,
  init: RequestInit,
  addresses: ResolvedAddress[],
): Promise<Response> {
  const dispatcher = addresses.length === 0
    ? getDefaultUnpinnedAgent()
    : createPinnedDispatcher(addresses);
  return undiciFetch(url, {
    ...(init as UndiciRequestInit),
    dispatcher,
  }) as unknown as Promise<Response>;
}
