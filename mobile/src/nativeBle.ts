import type { AndroidBleBridge } from './transport';

type NativeModulesShape = { ZaycommBle?: AndroidBleNativeModule };

export interface AndroidBleNativeModule {
  startScan(): Promise<void> | void;
  stopScan(): void;
  startAdvertising(nodeId: string): Promise<void>;
  stopAdvertising(): void;
  connect(address: string): Promise<{ mtu?: number }>;
  disconnect(address: string): Promise<void>;
  write(address: string, frame: number[]): Promise<void>;
  notify(address: string, frame: number[]): Promise<void>;
  requestMtu(address: string, mtu: number): Promise<{ mtu: number }>;
  requestEnableBluetooth(): void;
  openBluetoothSettings(): void;
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

type Emitter = {
  addListener(eventName: string, callback: (payload: any) => void): { remove(): void };
};

/**
 * The only React-Native-specific surface. The protocol core does not import
 * React Native; an app supplies this bridge to AndroidBleTransport.
 *
 * Method names and event names here must match ZaycommBleModule.kt exactly;
 * test/ble-contract.test.ts pins that contract.
 */
export function createAndroidBleBridge(nativeModules: NativeModulesShape, emitter: Emitter): AndroidBleBridge {
  const native = nativeModules.ZaycommBle;
  if (!native) throw new Error('ZaycommBle native module is unavailable');

  return {
    startScan: () => {
      void native.startScan();
    },
    stopScan: () => native.stopScan(),
    connect: async (address) => {
      const result = await native.connect(address);
      return result ?? {};
    },
    disconnect: (address) => native.disconnect(address),
    write: (address, frame) => native.write(address, Array.from(frame)),
    notify: (address, frame) => native.notify(address, Array.from(frame)),
    requestMtu: (address, mtu) => native.requestMtu(address, mtu),
    onAdvertisement: (callback) => {
      emitter.addListener('ZaycommBleAdvertisement', (event) => {
        callback({ id: event.id, address: event.address });
      });
    },
    onFrame: (callback) => {
      emitter.addListener('ZaycommBleFrame', (event) => {
        callback(event.address, Uint8Array.from(event.frame));
      });
    },
    onFrameError: (callback) => {
      emitter.addListener('ZaycommBleFrameError', (event) => {
        callback(event.address, String(event.code), String(event.detail));
      });
    },
    onConnectionChanged: (callback) => {
      emitter.addListener('ZaycommBleConnectionChanged', (event) => {
        callback(event.address, Boolean(event.connected));
      });
    },
    onMtuChanged: (callback) => {
      emitter.addListener('ZaycommBleMtu', (event) => {
        callback(event.address, Number(event.mtu));
      });
    },
  };
}
