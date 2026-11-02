// src/beldex/rpc.ts
// JSON-RPC client shared by the wallet and daemon sides of the Beldex pipeline.
//
// Nothing here knows about transactions; it only moves JSON and turns transport
// failures into errors the pipeline can classify.

export type RpcFailureKind = 'timeout' | 'network' | 'http' | 'parse';

export class RpcTransportError extends Error {
  readonly kind: RpcFailureKind;
  readonly status?: number;

  constructor(kind: RpcFailureKind, message: string, status?: number) {
    super(message);
    this.name = 'RpcTransportError';
    this.kind = kind;
    this.status = status;
  }
}

export class RpcError extends Error {
  readonly code: number;
  readonly method: string;

  constructor(method: string, code: number, message: string) {
    super(`${method}: ${message}`);
    this.name = 'RpcError';
    this.code = code;
    this.method = method;
  }
}

export interface RpcEndpoint {
  url: string;
  username?: string;
  password?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * True when repeating the call cannot change the outcome, which is the only
 * safe condition for an automatic retry. A JSON-RPC error from the daemon is a
 * decision, not a glitch.
 */
export function isRetryable(error: unknown): boolean {
  return error instanceof RpcTransportError && (error.kind === 'timeout' || error.kind === 'network');
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Dependency-free base64 for the HTTP Basic header; no Node Buffer needed. */
function base64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += BASE64[a >> 2];
    out += BASE64[((a & 0x03) << 4) | ((b ?? 0) >> 4)];
    out += b === undefined ? '=' : BASE64[((b & 0x0f) << 2) | ((c ?? 0) >> 6)];
    out += c === undefined ? '=' : BASE64[c & 0x3f];
  }
  return out;
}

let nextId = 1;

export class JsonRpcClient {
  private readonly endpoint: RpcEndpoint;
  private readonly fetchImpl: typeof fetch;

  constructor(endpoint: RpcEndpoint, fetchImpl: typeof fetch = fetch) {
    this.endpoint = endpoint;
    this.fetchImpl = fetchImpl;
  }

  get url(): string {
    return this.endpoint.url;
  }

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const { username, password } = this.endpoint;
    if (username !== undefined) {
      headers.authorization = `Basic ${base64(`${username}:${password ?? ''}`)}`;
    }

    const body = JSON.stringify({ jsonrpc: '2.0', id: `${nextId++}`, method, params });
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint.url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(this.endpoint.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new RpcTransportError('timeout', `${method} timed out`);
      }
      throw new RpcTransportError('network', `${method} failed: ${(error as Error).message}`);
    }

    if (!response.ok) {
      // beldex-wallet-rpc answers 401 for bad credentials and 500 for some
      // handler errors; the body is still worth reading for the reason.
      const text = await response.text().catch(() => '');
      throw new RpcTransportError('http', `${method} returned HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`, response.status);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new RpcTransportError('parse', `${method} returned a non-JSON body`);
    }

    const envelope = parsed as { result?: unknown; error?: { code?: number; message?: string } };
    if (envelope.error) {
      throw new RpcError(method, envelope.error.code ?? -1, envelope.error.message ?? 'unspecified error');
    }
    if (!('result' in envelope)) {
      throw new RpcTransportError('parse', `${method} response has neither result nor error`);
    }
    return envelope.result as T;
  }
}
