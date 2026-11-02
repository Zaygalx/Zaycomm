// test/ble-contract.test.ts
//
// Native bridge contract tests for the Android BLE module.
//
// These read the real Kotlin source and assert the link contract that the JS
// side depends on: every method the bridge calls exists as a @ReactMethod, every
// event the JS listens for is emitted, GATT writes are answered instead of
// silently dropped, notifications are confirmed through onNotificationSent, and
// the service/characteristic UUIDs match the iOS bridge and the app.
//
// This is a source-level contract, not device validation. Physical device
// coverage is recorded separately in
// /root/beldex-proposal/IMPLEMENTATION_LOG.md.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..');
const kotlin = readFileSync(
  join(root, 'mobile/android/app/src/main/java/com/zaycomm/mobile/ZaycommBleModule.kt'),
  'utf8'
);
const swift = readFileSync(join(root, 'mobile/ios/ZaycommBleBridge.swift'), 'utf8');
const app = readFileSync(join(root, 'mobile/AppV2.tsx'), 'utf8');
const bridge = readFileSync(join(root, 'mobile/src/nativeBle.ts'), 'utf8');
const transport = readFileSync(join(root, 'mobile/src/androidBleTransport.ts'), 'utf8');

/** Returns the body of `fun name(` up to its matching brace. */
function body(source: string, name: string): string {
  const start = source.indexOf(`fun ${name}(`);
  if (start === -1) throw new Error(`fun ${name} not found`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced braces in ${name}`);
}

function reactMethods(source: string): string[] {
  return [...source.matchAll(/@ReactMethod\s+(?:override\s+)?fun\s+(\w+)/g)].map((m) => m[1]);
}

describe('Android BLE native bridge contract', () => {
  it('exposes every method the JS bridge calls', () => {
    const methods = reactMethods(kotlin);
    const required = [
      'startScan',
      'stopScan',
      'startAdvertising',
      'stopAdvertising',
      'connect',
      'disconnect',
      'write',
      'notify',
      'requestMtu',
      'requestEnableBluetooth',
      'openBluetoothSettings',
      'addListener',
      'removeListeners',
    ];
    for (const name of required) expect(methods, `missing @ReactMethod ${name}`).toContain(name);
  });

  it('emits exactly the events the JS bridge subscribes to', () => {
    const emitted = new Set([...kotlin.matchAll(/emit\("(\w+)"/g)].map((m) => m[1]));
    const listened = new Set([...bridge.matchAll(/addListener\('(\w+)'/g)].map((m) => m[1]));
    // Every event JS subscribes to must exist natively...
    for (const event of listened) expect(emitted.has(event), `native never emits ${event}`).toBe(true);
    // ...and the only native event JS deliberately ignores is the scan error,
    // which the transport surfaces through startScan rejection instead.
    expect([...emitted].filter((event) => !listened.has(event))).toEqual(['ZaycommBleScanError']);
    for (const event of ['ZaycommBleFrame', 'ZaycommBleFrameError', 'ZaycommBleConnectionChanged', 'ZaycommBleMtu']) {
      expect(emitted.has(event), `native never emits ${event}`).toBe(true);
    }
  });

  it('shares the service and characteristic UUIDs with iOS and the app', () => {
    const uuids = (source: string) =>
      [...source.matchAll(/8[fF]4[dD]000([12])-7[eE]2[cC]-4[cC]7[dD]-9[fF]11-7[aA]9[dD]00000001/g)]
        .map((m) => m[1].toUpperCase());
    expect(new Set(uuids(kotlin))).toEqual(new Set(['1', '2']));
    expect(new Set(uuids(swift))).toEqual(new Set(['1', '2']));
    expect(app).toContain('8F4D0001-7E2C-4C7D-9F11-7A9D00000001');
  });

  it('answers every GATT write request that asks for a response', () => {
    const handler = body(kotlin, 'onCharacteristicWriteRequest');
    // Success path, oversize rejection, and wrong-characteristic rejection.
    const responses = handler.match(/sendResponse\(/g)?.length ?? 0;
    expect(responses).toBeGreaterThanOrEqual(3);
    expect(handler).toContain('GATT_INVALID_ATTRIBUTE_LENGTH');
    expect(handler).toContain('GATT_REQUEST_NOT_SUPPORTED');
    // The old implementation silently returned for anything over 200 bytes.
    expect(handler).not.toMatch(/value\.size\s*>\s*200/);
  });

  it('writes with response so each frame is individually acknowledged', () => {
    const write = body(kotlin, 'writeChunk');
    expect(write).toContain('WRITE_TYPE_DEFAULT');
    expect(write).toContain('BLE_WRITE_TIMEOUT');
    // The completion is settled from the GATT callback, not optimistically.
    const callback = body(kotlin, 'onCharacteristicWrite');
    expect(callback).toContain('onWriteResult');
    const settled = body(kotlin, 'onWriteResult');
    expect(settled).toContain('GATT_SUCCESS');
    expect(settled).toContain('BLE_WRITE_FAILED');
  });

  it('confirms notifications through onNotificationSent', () => {
    expect(kotlin).toContain('override fun onNotificationSent');
    const handler = body(kotlin, 'onNotificationSent');
    expect(handler).toContain('resolve()');
    expect(handler).toContain('BLE_NOTIFY_FAILED');
    expect(body(kotlin, 'notify')).toContain('BLE_NOTIFY_TIMEOUT');
  });

  it('negotiates the MTU and reports the granted value to JS', () => {
    expect(kotlin).toContain('requestMtu(REQUESTED_MTU)');
    expect(kotlin).toMatch(/REQUESTED_MTU\s*=\s*517/);
    expect(kotlin).toContain('override fun onMtuChanged');
    // JS must size chunks to mtu - 3 (ATT header), never to a fixed 200.
    expect(transport).toContain('ATT_HEADER_BYTES = 3');
    expect(transport).toContain('mtu - ATT_HEADER_BYTES');
  });

  it('refuses oversize frames in native code instead of letting the stack drop them', () => {
    const handler = body(kotlin, 'write');
    expect(handler).toContain('BLE_FRAME_TOO_LARGE');
    expect(handler).toContain('link.mtu - 3');
  });

  it('guards API 33 signatures behind a version check', () => {
    // writeCharacteristic(characteristic, value, writeType) and
    // notifyCharacteristicChanged(device, characteristic, confirm, value) are
    // API 33+; the pre-33 deprecated overloads must stay behind the guard or
    // the module fails to link against older SDKs at runtime.
    expect(kotlin).toContain('Build.VERSION.SDK_INT >= 33');
    expect(kotlin).toContain('@Suppress("DEPRECATION")');
  });

  it('declares the runtime BLE permissions the module checks', () => {
    const manifest = readFileSync(join(root, 'mobile/android/app/src/main/AndroidManifest.xml'), 'utf8');
    for (const permission of ['BLUETOOTH_SCAN', 'BLUETOOTH_CONNECT', 'BLUETOOTH_ADVERTISE']) {
      expect(manifest).toContain(`android.permission.${permission}`);
      expect(kotlin).toContain(`Manifest.permission.${permission}`);
    }
  });
});
