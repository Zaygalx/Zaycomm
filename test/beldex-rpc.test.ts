// test/beldex-rpc.test.ts
// Transport behaviour of the JSON-RPC client: auth, timeouts, error mapping.

import { describe, it, expect } from 'vitest';
import { JsonRpcClient, RpcError, RpcTransportError, isRetryable } from '../src/beldex/rpc';

type Call = { url: string; init: RequestInit };

function fakeFetch(reply: (body: unknown) => Response) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return reply(JSON.parse(String(init.body)));
  }) as unknown as typeof fetch;
  return { impl, calls };
}

async function failure<T extends Error>(promise: Promise<unknown>): Promise<T> {
  try {
    await promise;
  } catch (error) {
    return error as T;
  }
  throw new Error('expected the call to fail');
}

describe('JsonRpcClient', () => {
  it('posts JSON-RPC 2.0 and unwraps result', async () => {
    const { impl, calls } = fakeFetch(() => new Response(JSON.stringify({ result: { ok: true } }), { status: 200 }));
    const client = new JsonRpcClient({ url: 'http://127.0.0.1:28083/json_rpc' }, impl);

    await expect(client.call('get_info', { a: 1 })).resolves.toEqual({ ok: true });
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toMatchObject({ jsonrpc: '2.0', method: 'get_info', params: { a: 1 } });
    expect(typeof body.id).toBe('string');
  });

  it('sends Basic auth only when a username is configured', async () => {
    const { impl, calls } = fakeFetch(() => new Response(JSON.stringify({ result: 1 }), { status: 200 }));
    await new JsonRpcClient({ url: 'http://127.0.0.1:1' }, impl).call('get_version');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBeUndefined();

    await new JsonRpcClient({ url: 'http://127.0.0.1:1', username: 'u', password: 'p' }, impl).call('get_version');
    expect((calls[1].init.headers as Record<string, string>).authorization).toBe(`Basic ${btoa('u:p')}`);
  });

  it('turns a JSON-RPC error into RpcError with the daemon code', async () => {
    const { impl } = fakeFetch(() => new Response(JSON.stringify({ error: { code: -8, message: 'wrong password' } })));
    const client = new JsonRpcClient({ url: 'http://127.0.0.1:1' }, impl);
    const error = await failure<RpcError>(client.call('get_balance'));
    expect(error).toBeInstanceOf(RpcError);
    expect(error.code).toBe(-8);
    expect(isRetryable(error)).toBe(false);
  });

  it('reports HTTP failures as transport errors', async () => {
    const { impl } = fakeFetch(() => new Response('Unauthorized', { status: 401 }));
    const error = await failure<RpcTransportError>(
      new JsonRpcClient({ url: 'http://127.0.0.1:1' }, impl).call('get_version'),
    );
    expect(error).toBeInstanceOf(RpcTransportError);
    expect(error.kind).toBe('http');
    expect(error.status).toBe(401);
  });

  it('rejects a non-JSON body instead of guessing', async () => {
    const { impl } = fakeFetch(() => new Response('<html>nope</html>', { status: 200 }));
    const error = await failure<RpcTransportError>(new JsonRpcClient({ url: 'http://127.0.0.1:1' }, impl).call('get_info'));
    expect(error.kind).toBe('parse');
  });

  it('classifies a client timeout as retryable', async () => {
    const impl = (async () => {
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    }) as unknown as typeof fetch;
    const error = await failure<RpcTransportError>(new JsonRpcClient({ url: 'http://127.0.0.1:1' }, impl).call('get_info'));
    expect(error.kind).toBe('timeout');
    expect(isRetryable(error)).toBe(true);
  });

  it('classifies connection failures as retryable network errors', async () => {
    const impl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const error = await failure<RpcTransportError>(new JsonRpcClient({ url: 'http://127.0.0.1:1' }, impl).call('get_info'));
    expect(error.kind).toBe('network');
    expect(isRetryable(error)).toBe(true);
  });
});
