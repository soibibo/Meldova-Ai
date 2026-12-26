import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { MAX_FRAME_BYTES, RPC_ERRORS } from '@meldova/shared';
import { RpcError, RpcTransport } from '../src/transport';

function harness(handlers: Map<string, (params: unknown) => unknown>) {
  const input = new PassThrough();
  const output = new PassThrough();
  const events: { frames: unknown[]; exit?: { reason: string; code?: number } } = { frames: [] };
  let buffer = '';
  output.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let i = buffer.indexOf('\n');
    while (i !== -1) {
      events.frames.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
      i = buffer.indexOf('\n');
    }
  });
  const transport = new RpcTransport({
    input,
    output,
    handlers,
    onExit: (reason, code) => {
      events.exit = { reason, code };
    },
  });
  transport.start();
  return { input, events, transport };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

describe('RpcTransport', () => {
  it('answers a request by id', async () => {
    const h = harness(new Map([['ping', () => ({ pong: true })]]));
    h.input.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }) + '\n');
    await tick();
    expect(h.events.frames).toEqual([{ jsonrpc: '2.0', id: 7, result: { pong: true } }]);
  });

  it('handles several frames arriving in one chunk and partial frames', async () => {
    const h = harness(new Map([['echo', (p) => p]]));
    const one = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'echo', params: { a: 1 } });
    const two = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'echo', params: { b: 2 } });
    h.input.write(one.slice(0, 10));
    await tick();
    h.input.write(one.slice(10) + '\n' + two + '\n');
    await tick();
    expect(h.events.frames).toHaveLength(2);
  });

  it('reports parse errors, unknown methods and invalid params', async () => {
    const h = harness(
      new Map([
        [
          'strict',
          (p) => {
            if (typeof p !== 'object') throw new RpcError(RPC_ERRORS.INVALID_PARAMS, 'bad params');
            return 'ok';
          },
        ],
      ]),
    );
    h.input.write('{not json\n');
    h.input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'nope' }) + '\n');
    h.input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'strict', params: 5 }) + '\n');
    await tick();
    const codes = (h.events.frames as { error: { code: number } }[]).map((f) => f.error.code);
    expect(codes).toEqual([RPC_ERRORS.PARSE, RPC_ERRORS.METHOD_NOT_FOUND, RPC_ERRORS.INVALID_PARAMS]);
  });

  it('runs notifications without replying', async () => {
    const seen: unknown[] = [];
    const h = harness(new Map([['note', (p) => void seen.push(p)]]));
    h.input.write(JSON.stringify({ jsonrpc: '2.0', method: 'note', params: 'x' }) + '\n');
    await tick();
    expect(seen).toEqual(['x']);
    expect(h.events.frames).toEqual([]);
  });

  it('closes on an oversized frame', async () => {
    const h = harness(new Map());
    h.input.write('x'.repeat(MAX_FRAME_BYTES + 1));
    await tick();
    expect(h.events.exit?.reason).toBe('frame_too_large');
  });

  it('exits when stdin closes', async () => {
    const h = harness(new Map());
    h.input.end();
    await tick();
    expect(h.events.exit?.reason).toBe('stdin_closed');
  });
});
