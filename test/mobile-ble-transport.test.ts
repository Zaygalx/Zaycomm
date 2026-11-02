import { describe, expect, it, vi } from 'vitest';
import { AndroidBleTransport } from '../mobile/src/androidBleTransport';
import type { AndroidBleBridge, MobilePeer } from '../mobile/src/transport';

type Bridge = AndroidBleBridge & {
  advertise(peer: MobilePeer): void;
  frame(address: string, bytes: Uint8Array): void;
  frameError(address: string, code: string, detail: string): void;
  connection(address: string, connected: boolean): void;
  mtu(address: string, value: number): void;
};

function bridge(connectResult: { mtu?: number } = {}): Bridge {
  let advertisement: ((peer: MobilePeer) => void) | undefined;
  let received: ((address: string, frame: Uint8Array) => void) | undefined;
  let frameError: ((address: string, code: string, detail: string) => void) | undefined;
  let changed: ((address: string, connected: boolean) => void) | undefined;
  let mtuChanged: ((address: string, mtu: number) => void) | undefined;
  return {
    startScan: vi.fn(),
    stopScan: vi.fn(),
    connect: vi.fn(async () => connectResult),
    disconnect: vi.fn(async () => undefined),
    write: vi.fn(async () => undefined),
    notify: vi.fn(async () => undefined),
    requestMtu: vi.fn(async (_address: string, mtu: number) => ({ mtu })),
    onAdvertisement: (callback) => { advertisement = callback; },
    onFrame: (callback) => { received = callback; },
    onFrameError: (callback) => { frameError = callback; },
    onConnectionChanged: (callback) => { changed = callback; },
    onMtuChanged: (callback) => { mtuChanged = callback; },
    advertise: (peer) => advertisement?.(peer),
    frame: (address, bytes) => received?.(address, bytes),
    frameError: (address, code, detail) => frameError?.(address, code, detail),
    connection: (address, connected) => changed?.(address, connected),
    mtu: (address, value) => mtuChanged?.(address, value),
  };
}

const PEER: MobilePeer = { id: 'bob', address: 'AA:BB:CC:DD:EE:FF' };

describe('C25 Android BLE transport adapter', () => {
  it('passes opaque frames without interpreting protocol bytes', async () => {
    const b = bridge();
    const transport = new AndroidBleTransport(b);
    b.advertise(PEER);
    b.connection(PEER.address, true);
    const frame = Uint8Array.from([0, 255, 1, 2, 3, 254]);
    const receive = vi.fn();
    transport.onReceive(receive);
    b.frame(PEER.address, frame);
    expect(receive).toHaveBeenCalledWith('bob', frame);
  });

  it('rejects frames above the default ATT payload before native I/O', async () => {
    const b = bridge();
    const transport = new AndroidBleTransport(b);
    b.advertise(PEER);
    b.connection(PEER.address, true);
    // Default ATT MTU is 23, so the payload budget is 20 bytes.
    await expect(transport.send(PEER.id, new Uint8Array(21))).rejects.toThrow(/MTU/);
    expect(b.write).not.toHaveBeenCalled();
  });

  it('sizes frames from the MTU the native layer negotiated', async () => {
    const b = bridge({ mtu: 517 });
    const transport = new AndroidBleTransport(b);
    b.advertise(PEER);
    b.connection(PEER.address, true);
    await transport.connect(PEER);
    expect(transport.maxFrameBytes(PEER.id)).toBe(514);
    await expect(transport.send(PEER.id, new Uint8Array(514))).resolves.toBeUndefined();
    await expect(transport.send(PEER.id, new Uint8Array(515))).rejects.toThrow(/MTU/);
  });

  it('follows a later MTU change reported by the native layer', async () => {
    const b = bridge({ mtu: 517 });
    const transport = new AndroidBleTransport(b);
    b.advertise(PEER);
    b.connection(PEER.address, true);
    b.mtu(PEER.address, 185);
    expect(transport.maxFrameBytes(PEER.id)).toBe(182);
  });

  it('renegotiates the MTU on request', async () => {
    const b = bridge();
    const transport = new AndroidBleTransport(b);
    b.advertise(PEER);
    b.connection(PEER.address, true);
    await expect(transport.requestMtu(PEER.id, 247)).resolves.toBe(247);
    expect(b.requestMtu).toHaveBeenCalledWith(PEER.address, 247);
    expect(transport.maxFrameBytes(PEER.id)).toBe(244);
  });

  it('surfaces native frame rejections as transport errors', async () => {
    const b = bridge();
    const transport = new AndroidBleTransport(b);
    b.advertise(PEER);
    const onError = vi.fn();
    transport.onFrameError(onError);
    b.frameError(PEER.address, 'BLE_FRAME_TOO_LARGE', 'frame 300 > 512');
    expect(onError).toHaveBeenCalledWith('bob', 'BLE_FRAME_TOO_LARGE', 'frame 300 > 512');
  });

  it('refuses to write when the peer is not connected', async () => {
    const b = bridge();
    const transport = new AndroidBleTransport(b);
    b.advertise(PEER);
    await expect(transport.send(PEER.id, new Uint8Array(4))).rejects.toThrow(/not connected/);
  });

  it('discovers and reports peer connection state through the bridge', async () => {
    const b = bridge();
    const transport = new AndroidBleTransport(b);
    const peer = { ...PEER, publicKey: 'bob-key' };
    b.advertise(peer);
    expect(await transport.discover()).toEqual([peer]);
    const changed = vi.fn();
    transport.onPeerChanged(changed);
    b.connection(peer.address, true);
    expect(changed).toHaveBeenCalledWith(peer, true);
  });
});
