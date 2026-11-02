import type {
  AndroidBleBridge,
  MobileLinkCharacteristics,
  MobilePeer,
  MobileTransport,
} from './transport';

/** ATT write header: 3 bytes of opcode + handle per write. */
const ATT_HEADER_BYTES = 3;
/** Minimum ATT MTU over BLE, used until the peer grants something larger. */
const DEFAULT_MTU = 23;

/**
 * Adapter from the Android native bridge to the RFC transport contract.
 *
 * BLE remains a transport only: frames are opaque Uint8Array values. What this
 * class does own is the link budget: it records the ATT MTU the native layer
 * negotiated and refuses frames that cannot fit one ATT write, so the failure
 * is a typed error here rather than a silent stack-level drop on the phone.
 */
export class AndroidBleTransport implements MobileTransport {
  readonly name = 'bluetooth-le';
  private peers = new Map<string, MobilePeer>();
  private connected = new Set<string>();
  private mtuByAddress = new Map<string, number>();
  private receiveCallback: ((peerId: string, frame: Uint8Array) => void) | null = null;
  private peerCallback: ((peer: MobilePeer, connected: boolean) => void) | null = null;
  private frameErrorCallback: ((peerId: string, code: string, detail: string) => void) | null = null;

  constructor(private readonly bridge: AndroidBleBridge) {
    bridge.onAdvertisement((peer) => {
      this.peers.set(peer.id, peer);
    });
    bridge.onFrame((address, frame) => {
      const peer = this.peerForAddress(address);
      if (peer) this.receiveCallback?.(peer.id, frame);
    });
    bridge.onFrameError((address, code, detail) => {
      const peer = this.peerForAddress(address);
      this.frameErrorCallback?.(peer?.id ?? address, code, detail);
    });
    bridge.onConnectionChanged((address, connected) => {
      const peer = this.peerForAddress(address);
      if (connected) {
        if (peer) this.connected.add(peer.id);
      } else {
        if (peer) this.connected.delete(peer.id);
        this.mtuByAddress.delete(address);
      }
      if (peer) this.peerCallback?.(peer, connected);
    });
    bridge.onMtuChanged((address, mtu) => {
      this.mtuByAddress.set(address, mtu);
    });
  }

  private peerForAddress(address: string): MobilePeer | undefined {
    return [...this.peers.values()].find((candidate) => candidate.address === address);
  }

  async start(): Promise<void> {
    this.bridge.startScan();
  }

  async stop(): Promise<void> {
    this.bridge.stopScan();
  }

  async discover(): Promise<MobilePeer[]> {
    return [...this.peers.values()];
  }

  async connect(peer: MobilePeer): Promise<void> {
    const result = await this.bridge.connect(peer.address);
    const mtu = typeof result === 'object' && result !== null ? result.mtu : undefined;
    if (typeof mtu === 'number' && Number.isFinite(mtu)) {
      this.mtuByAddress.set(peer.address, mtu);
    }
  }

  async disconnect(peerId: string): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    await this.bridge.disconnect(peer.address);
    this.connected.delete(peerId);
    this.mtuByAddress.delete(peer.address);
  }

  /** Renegotiate the ATT MTU and return the value the peer granted. */
  async requestMtu(peerId: string, mtu: number): Promise<number> {
    const peer = this.peers.get(peerId);
    if (!peer) throw new Error(`BLE peer is unknown: ${peerId}`);
    const granted = await this.bridge.requestMtu(peer.address, mtu);
    this.mtuByAddress.set(peer.address, granted.mtu);
    return granted.mtu;
  }

  /** Peripheral side: deliver a frame to a subscribed central. */
  async notify(peerId: string, frame: Uint8Array): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) throw new Error(`BLE peer is unknown: ${peerId}`);
    await this.bridge.notify(peer.address, frame);
  }

  async send(peerId: string, frame: Uint8Array): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer || !this.connected.has(peerId)) {
      throw new Error(`BLE peer is not connected: ${peerId}`);
    }
    const maxFrame = this.maxFrameBytes(peerId);
    if (frame.byteLength > maxFrame) {
      throw new Error(`BLE frame exceeds transport MTU: ${frame.byteLength} > ${maxFrame}`);
    }
    await this.bridge.write(peer.address, frame);
  }

  /** Largest frame that fits a single ATT write on this link. */
  maxFrameBytes(peerId: string): number {
    const peer = this.peers.get(peerId);
    const mtu = peer ? this.mtuByAddress.get(peer.address) ?? DEFAULT_MTU : DEFAULT_MTU;
    return Math.max(1, mtu - ATT_HEADER_BYTES);
  }

  onReceive(callback: (peerId: string, frame: Uint8Array) => void): void {
    this.receiveCallback = callback;
  }

  onPeerChanged(callback: (peer: MobilePeer, connected: boolean) => void): void {
    this.peerCallback = callback;
  }

  /** Transport-level frame rejections from the native layer. */
  onFrameError(callback: (peerId: string, code: string, detail: string) => void): void {
    this.frameErrorCallback = callback;
  }

  getLinkCharacteristics(peerId: string): MobileLinkCharacteristics | null {
    const peer = this.peers.get(peerId);
    if (!peer) return null;
    return { maxTransmissionUnit: this.maxFrameBytes(peerId), reliability: 0.9 };
  }
}
