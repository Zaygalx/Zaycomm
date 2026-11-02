package com.zaycomm.mobile

import android.Manifest
import android.bluetooth.*
import android.bluetooth.le.*
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import android.provider.Settings
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android BLE transport for Zaycomm.
 *
 * Link contract, mirrored by mobile/src/nativeBle.ts:
 *  - one GATT service (SERVICE) with one characteristic (FRAME)
 *  - the characteristic is written with response, so each write is
 *    acknowledged by the peer's ATT layer and reported through
 *    onCharacteristicWrite
 *  - the same characteristic is notifiable, so the peripheral can push frames
 *    back to a subscribed client
 *  - the MTU is negotiated on connect and reported to JS, because the JS framer
 *    has to size chunks to mtu - 3 (the ATT write header)
 *
 * The module deliberately does not fragment application frames: chunking,
 * acknowledgement, retransmission and reassembly live in the JS transfer
 * layer, where they can be exercised without hardware. Instead the module
 * refuses frames that do not fit the negotiated MTU (BLE_FRAME_TOO_LARGE)
 * rather than letting the stack drop them silently, which is what the previous
 * implementation did on both the client and the server side.
 */
class ZaycommBleModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

    companion object {
        private const val MODULE = "ZaycommBle"
        private val SERVICE: UUID = UUID.fromString("8f4d0001-7e2c-4c7d-9f11-7a9d00000001")
        private val FRAME: UUID = UUID.fromString("8f4d0002-7e2c-4c7d-9f11-7a9d00000001")
        private val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

        /** Largest ATT payload accepted on the GATT server side. */
        private const val MAX_ATT_PAYLOAD = 512

        /** MTU requested on connect; Android grants 517 on most modern phones. */
        private const val REQUESTED_MTU = 517

        /** Smallest usable ATT MTU. */
        private const val DEFAULT_MTU = 23

        private const val TIMEOUT_CONNECT_MS = 15_000L
        private const val TIMEOUT_DISCOVER_MS = 10_000L
        private const val TIMEOUT_MTU_MS = 5_000L
        private const val TIMEOUT_SUBSCRIBE_MS = 5_000L
        private const val TIMEOUT_WRITE_MS = 10_000L
        private const val TIMEOUT_NOTIFY_MS = 5_000L
    }

    private val handler = Handler(Looper.getMainLooper())
    // A device without a Bluetooth adapter must surface BLE_UNAVAILABLE, not a
    // ClassCastException at module construction.
    private val manager: BluetoothManager? =
        context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
    private val adapter: BluetoothAdapter? get() = manager?.adapter

    private var scanCallback: ScanCallback? = null
    private var advertiser: BluetoothLeAdvertiser? = null
    private var advertiseCallback: AdvertiseCallback? = null
    private var server: BluetoothGattServer? = null
    private var frameCharacteristic: BluetoothGattCharacteristic? = null

    private val links = mutableMapOf<String, Link>()
    private val serverClients = mutableMapOf<String, BluetoothDevice>()
    private val subscriptions = mutableMapOf<String, Boolean>()

    override fun getName() = MODULE

    private fun allowed(permission: String) =
        Build.VERSION.SDK_INT < 31 ||
            context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun emit(name: String, map: WritableMap) {
        context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit(name, map)
    }

    private fun fail(promise: Promise, code: String, message: String) {
        promise.reject(code, message)
    }

    private fun emitFrame(address: String, value: ByteArray) {
        emit("ZaycommBleFrame", Arguments.createMap().apply {
            putString("address", address)
            putArray("frame", Arguments.fromList(value.map { it.toInt() }))
        })
    }

    private fun emitFrameError(address: String, code: String, detail: String) {
        emit("ZaycommBleFrameError", Arguments.createMap().apply {
            putString("address", address)
            putString("code", code)
            putString("detail", detail)
        })
    }

    private fun emitConnection(address: String, connected: Boolean) {
        emit("ZaycommBleConnectionChanged", Arguments.createMap().apply {
            putString("address", address)
            putBoolean("connected", connected)
        })
    }

    private fun toBytes(frame: ReadableArray) = ByteArray(frame.size()) { frame.getInt(it).toByte() }

    // ---------------------------------------------------------------- links

    /** One peripheral connection with its own serialised write queue. */
    private inner class Link(val address: String) {
        var gatt: BluetoothGatt? = null
        var mtu: Int = DEFAULT_MTU
        var ready: Boolean = false
        var pendingMtu: Promise? = null

        private var stageRunnable: Runnable? = null
        private val queue = ArrayDeque<WriteOp>()
        private var active: WriteOp? = null

        fun setTimeout(ms: Long, action: () -> Unit) {
            clearTimeout()
            val runnable = Runnable {
                stageRunnable = null
                action()
            }
            stageRunnable = runnable
            handler.postDelayed(runnable, ms)
        }

        fun clearTimeout() {
            stageRunnable?.let { handler.removeCallbacks(it) }
            stageRunnable = null
        }

        fun enqueue(op: WriteOp) {
            queue.addLast(op)
            pump()
        }

        /** ATT allows one outstanding write per connection, so writes are serialised. */
        fun pump() {
            if (active != null) return
            val next = queue.removeFirstOrNull() ?: return
            active = next
            val g = gatt
            if (g == null || !ready) {
                active = null
                next.fail("BLE_NOT_READY", "GATT link is not ready")
                pump()
                return
            }
            writeChunk(g, next)
        }

        private fun writeChunk(g: BluetoothGatt, op: WriteOp) {
            val ch = g.getService(SERVICE)?.getCharacteristic(FRAME)
            if (ch == null) {
                op.fail("BLE_SERVICE", "Zaycomm frame characteristic not found")
                next()
                return
            }
            op.timeout = Runnable {
                op.timeout = null
                op.fail("BLE_WRITE_TIMEOUT", "Characteristic write timed out after ${TIMEOUT_WRITE_MS}ms")
                next()
            }
            handler.postDelayed(op.timeout!!, TIMEOUT_WRITE_MS)

            val started = try {
                if (Build.VERSION.SDK_INT >= 33) {
                    g.writeCharacteristic(ch, op.value, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT) ==
                        BluetoothGatt.GATT_SUCCESS
                } else {
                    @Suppress("DEPRECATION")
                    ch.value = op.value
                    @Suppress("DEPRECATION")
                    ch.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                    @Suppress("DEPRECATION")
                    g.writeCharacteristic(ch)
                }
            } catch (e: SecurityException) {
                false
            }
            if (!started) {
                op.clearTimeout()
                op.fail("BLE_WRITE_START", "Unable to start characteristic write (mtu ${op.mtuAtWrite})")
                next()
            }
        }

        /** Called from onCharacteristicWrite for the operation in flight. */
        fun onWriteResult(status: Int) {
            val current = active ?: return
            current.clearTimeout()
            if (status == BluetoothGatt.GATT_SUCCESS) {
                current.resolve()
            } else {
                current.fail("BLE_WRITE_FAILED", "Characteristic write failed with GATT status $status")
            }
            next()
        }

        private fun next() {
            active = null
            pump()
        }

        fun close() {
            ready = false
            clearTimeout()
            queue.forEach { it.fail("BLE_DISCONNECTED", "Link closed before write completed") }
            queue.clear()
            active?.let { it.fail("BLE_DISCONNECTED", "Link closed during write") }
            active?.clearTimeout()
            active = null
            pendingMtu?.let { promise ->
                pendingMtu = null
                promise.reject("BLE_DISCONNECTED", "Link closed during MTU negotiation")
            }
        }
    }

    /** A promise-backed write that settles exactly once. */
    private inner class WriteOp(
        val value: ByteArray,
        val mtuAtWrite: Int,
        private val promise: Promise
    ) {
        private val settled = AtomicBoolean(false)
        var timeout: Runnable? = null

        fun resolve() {
            if (settled.compareAndSet(false, true)) promise.resolve(null)
        }

        fun fail(code: String, message: String) {
            if (settled.compareAndSet(false, true)) promise.reject(code, message)
        }

        fun clearTimeout() {
            timeout?.let { handler.removeCallbacks(it) }
            timeout = null
        }
    }

    /** A server-side notification awaiting onNotificationSent. */
    private inner class PendingNotification(val address: String, private val promise: Promise) {
        private val settled = AtomicBoolean(false)

        fun resolve() {
            if (settled.compareAndSet(false, true)) promise.resolve(null)
        }

        fun fail(code: String, message: String) {
            if (settled.compareAndSet(false, true)) promise.reject(code, message)
        }
    }

    private val pendingNotifications = mutableMapOf<String, PendingNotification>()

    // ---------------------------------------------------------------- scan

    @ReactMethod
    fun startScan(promise: Promise) {
        val bt = adapter ?: return fail(promise, "BLE_UNAVAILABLE", "Bluetooth adapter unavailable")
        if (!bt.isEnabled) return fail(promise, "BLE_DISABLED", "Bluetooth LE unavailable or disabled")
        if (!allowed(Manifest.permission.BLUETOOTH_SCAN)) {
            return fail(promise, "BLE_PERMISSION", "Bluetooth scan permission required")
        }
        val scanner = bt.bluetoothLeScanner
            ?: return fail(promise, "BLE_UNAVAILABLE", "Bluetooth LE scanner unavailable")
        scanCallback?.let { scanner.stopScan(it) }
        val cb = object : ScanCallback() {
            override fun onScanResult(type: Int, result: ScanResult) {
                val record = result.scanRecord ?: return
                if (record.serviceUuids?.any { it.uuid == SERVICE } == true) {
                    emit("ZaycommBleAdvertisement", Arguments.createMap().apply {
                        putString("id", result.device.address)
                        putString("address", result.device.address)
                    })
                }
            }

            override fun onScanFailed(code: Int) {
                emit("ZaycommBleScanError", Arguments.createMap().apply { putInt("code", code) })
            }
        }
        scanCallback = cb
        try {
            scanner.startScan(
                listOf(ScanFilter.Builder().setServiceUuid(ParcelUuid(SERVICE)).build()),
                ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build(),
                cb
            )
            promise.resolve(null)
        } catch (e: Exception) {
            fail(promise, "BLE_SCAN", e.message ?: "Unable to start BLE scan")
        }
    }

    @ReactMethod
    fun stopScan() {
        if (!allowed(Manifest.permission.BLUETOOTH_SCAN)) return
        scanCallback?.let { adapter?.bluetoothLeScanner?.stopScan(it) }
        scanCallback = null
    }

    // ----------------------------------------------------------- advertising

    @ReactMethod
    fun startAdvertising(nodeId: String, promise: Promise) {
        val bt = adapter ?: return fail(promise, "BLE_UNAVAILABLE", "Bluetooth adapter unavailable")
        if (!bt.isEnabled) return fail(promise, "BLE_DISABLED", "Bluetooth LE unavailable or disabled")
        if (!allowed(Manifest.permission.BLUETOOTH_ADVERTISE) || !allowed(Manifest.permission.BLUETOOTH_CONNECT)) {
            return fail(promise, "BLE_PERMISSION", "Bluetooth permissions are required")
        }

        val service = BluetoothGattService(SERVICE, BluetoothGattService.SERVICE_TYPE_PRIMARY)
        val ch = BluetoothGattCharacteristic(
            FRAME,
            BluetoothGattCharacteristic.PROPERTY_WRITE or
                BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE or
                BluetoothGattCharacteristic.PROPERTY_NOTIFY,
            BluetoothGattCharacteristic.PERMISSION_WRITE
        )
        ch.addDescriptor(
            BluetoothGattDescriptor(
                CCCD,
                BluetoothGattDescriptor.PERMISSION_READ or BluetoothGattDescriptor.PERMISSION_WRITE
            )
        )
        service.addCharacteristic(ch)
        frameCharacteristic = ch

        server?.close()
        val btManager = manager ?: return fail(promise, "BLE_UNAVAILABLE", "Bluetooth is not supported on this device")
        server = btManager.openGattServer(context, object : BluetoothGattServerCallback() {
            override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
                val connected = newState == BluetoothProfile.STATE_CONNECTED
                if (connected) {
                    serverClients[device.address] = device
                } else {
                    serverClients.remove(device.address)
                    subscriptions.remove(device.address)
                    pendingNotifications.remove(device.address)?.fail(
                        "BLE_DISCONNECTED",
                        "Phone disconnected before the notification was acknowledged"
                    )
                }
                emitConnection(device.address, connected)
            }

            override fun onDescriptorWriteRequest(
                device: BluetoothDevice,
                requestId: Int,
                descriptor: BluetoothGattDescriptor,
                preparedWrite: Boolean,
                responseNeeded: Boolean,
                offset: Int,
                value: ByteArray
            ) {
                if (descriptor.uuid == CCCD) {
                    subscriptions[device.address] =
                        value.contentEquals(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)
                }
                if (responseNeeded) {
                    server?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, null)
                }
            }

            /**
             * Frames arriving from a phone. The old implementation returned
             * without responding for anything over 200 bytes, which left the
             * client's write hanging until its own timeout and gave JS no
             * diagnostic at all.
             */
            override fun onCharacteristicWriteRequest(
                device: BluetoothDevice,
                requestId: Int,
                characteristic: BluetoothGattCharacteristic,
                preparedWrite: Boolean,
                responseNeeded: Boolean,
                offset: Int,
                value: ByteArray
            ) {
                if (characteristic.uuid != FRAME) {
                    if (responseNeeded) {
                        server?.sendResponse(
                            device, requestId, BluetoothGatt.GATT_REQUEST_NOT_SUPPORTED, offset, null
                        )
                    }
                    return
                }
                if (value.size > MAX_ATT_PAYLOAD) {
                    emitFrameError(device.address, "BLE_FRAME_TOO_LARGE", "frame ${value.size} > $MAX_ATT_PAYLOAD")
                    if (responseNeeded) {
                        server?.sendResponse(
                            device, requestId, BluetoothGatt.GATT_INVALID_ATTRIBUTE_LENGTH, offset, null
                        )
                    }
                    return
                }
                emitFrame(device.address, value)
                if (responseNeeded) {
                    server?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, null)
                }
            }

            /** Confirms a notify() reached the peer's ATT layer. */
            override fun onNotificationSent(device: BluetoothDevice, status: Int) {
                val pending = pendingNotifications.remove(device.address) ?: return
                if (status == BluetoothGatt.GATT_SUCCESS) {
                    pending.resolve()
                } else {
                    pending.fail("BLE_NOTIFY_FAILED", "Notification failed with GATT status $status")
                }
            }
        })

        val gattServer = server ?: return fail(promise, "BLE_GATT_SERVER", "Unable to open GATT server")
        if (!gattServer.addService(service)) {
            return fail(promise, "BLE_GATT_SERVICE", "Unable to register Zaycomm BLE service")
        }
        advertiser = bt.bluetoothLeAdvertiser
        val adv = advertiser
            ?: return fail(promise, "BLE_UNAVAILABLE", "BLE advertising is not supported on this device")

        val settings = AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setConnectable(true)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
            .build()
        val data = AdvertiseData.Builder()
            .setIncludeDeviceName(false)
            .addServiceUuid(ParcelUuid(SERVICE))
            .build()
        val callback = object : AdvertiseCallback() {
            override fun onStartSuccess(settingsInEffect: AdvertiseSettings) = promise.resolve(null)
            override fun onStartFailure(errorCode: Int) {
                advertiseCallback = null
                fail(promise, "BLE_ADVERTISE", "BLE advertising failed: $errorCode")
            }
        }
        // stopAdvertising only stops the callback instance that started it.
        advertiseCallback = callback
        adv.startAdvertising(settings, data, callback)
    }

    @ReactMethod
    fun stopAdvertising() {
        val active = advertiseCallback
        if (active != null && allowed(Manifest.permission.BLUETOOTH_ADVERTISE)) {
            advertiser?.stopAdvertising(active)
        }
        advertiseCallback = null
        advertiser = null
        server?.close()
        server = null
        frameCharacteristic = null
        serverClients.clear()
        subscriptions.clear()
        pendingNotifications.values.forEach { it.fail("BLE_NO_SERVER", "GATT server stopped") }
        pendingNotifications.clear()
    }

    @ReactMethod
    fun requestEnableBluetooth() {
        if (!allowed(Manifest.permission.BLUETOOTH_CONNECT)) return
        context.currentActivity?.let {
            if (adapter?.isEnabled == false) it.startActivity(Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE))
        }
    }

    @ReactMethod
    fun openBluetoothSettings() {
        context.currentActivity?.startActivity(Intent(Settings.ACTION_BLUETOOTH_SETTINGS))
    }

    // ---------------------------------------------------------------- client

    @ReactMethod
    fun connect(address: String, promise: Promise) {
        val bt = adapter ?: return fail(promise, "BLE_UNAVAILABLE", "Bluetooth adapter unavailable")
        if (!bt.isEnabled) return fail(promise, "BLE_DISABLED", "Bluetooth LE unavailable or disabled")
        if (!allowed(Manifest.permission.BLUETOOTH_CONNECT)) {
            return fail(promise, "BLE_PERMISSION", "BLUETOOTH_CONNECT permission required")
        }
        val device = try {
            bt.getRemoteDevice(address)
        } catch (e: Exception) {
            return fail(promise, "BLE_ADDRESS", "Invalid Bluetooth address")
        }

        links.remove(address)?.let { stale ->
            stale.close()
            stale.gatt?.close()
        }
        val link = Link(address)
        links[address] = link

        val settled = AtomicBoolean(false)
        fun settleOnce(code: String?, message: String, mtu: Int?) {
            if (!settled.compareAndSet(false, true)) return
            link.clearTimeout()
            if (code == null) {
                promise.resolve(Arguments.createMap().apply { putInt("mtu", mtu ?: DEFAULT_MTU) })
            } else {
                promise.reject(code, message)
            }
        }

        val callback = object : BluetoothGattCallback() {
            override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    link.gatt = g
                    emitConnection(address, true)
                    link.setTimeout(TIMEOUT_DISCOVER_MS) {
                        settleOnce("BLE_DISCOVER_TIMEOUT", "Service discovery timed out", null)
                    }
                    if (!g.discoverServices()) {
                        settleOnce("BLE_DISCOVER", "Unable to start service discovery", null)
                    }
                    return
                }
                link.ready = false
                link.close()
                links.remove(address)
                g.close()
                emitConnection(address, false)
                settleOnce("BLE_DISCONNECTED", "Disconnected during setup (status $status)", null)
            }

            override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    return settleOnce("BLE_GATT", "Service discovery failed: $status", null)
                }
                if (g.getService(SERVICE)?.getCharacteristic(FRAME) == null) {
                    return settleOnce("BLE_SERVICE", "Zaycomm frame characteristic not found", null)
                }
                // Negotiate the largest MTU we can before subscribing: the JS
                // framer sizes its chunks from the value reported by connect().
                link.setTimeout(TIMEOUT_MTU_MS) { subscribe(link) { c, m, v -> settleOnce(c, m, v) } }
                val requested = try {
                    g.requestMtu(REQUESTED_MTU)
                } catch (e: SecurityException) {
                    false
                }
                if (!requested) subscribe(link) { c, m, v -> settleOnce(c, m, v) }
            }

            override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) {
                if (status == BluetoothGatt.GATT_SUCCESS) link.mtu = mtu
                val explicit = link.pendingMtu
                if (explicit != null) {
                    link.pendingMtu = null
                    if (status == BluetoothGatt.GATT_SUCCESS) {
                        emit("ZaycommBleMtu", Arguments.createMap().apply {
                            putString("address", address)
                            putInt("mtu", mtu)
                        })
                        explicit.resolve(Arguments.createMap().apply { putInt("mtu", mtu) })
                    } else {
                        explicit.reject("BLE_MTU_FAILED", "MTU request failed with status $status")
                    }
                }
                subscribe(link) { c, m, v -> settleOnce(c, m, v) }
            }

            override fun onDescriptorWrite(g: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) {
                if (descriptor.uuid != CCCD) return
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    return settleOnce("BLE_SUBSCRIBE", "Unable to subscribe to frames: $status", null)
                }
                link.ready = true
                link.clearTimeout()
                emit("ZaycommBleMtu", Arguments.createMap().apply {
                    putString("address", address)
                    putInt("mtu", link.mtu)
                })
                settleOnce(null, "", link.mtu)
            }

            override fun onCharacteristicChanged(
                g: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                value: ByteArray
            ) {
                if (characteristic.uuid == FRAME) emitFrame(address, value)
            }

            @Suppress("DEPRECATION")
            override fun onCharacteristicChanged(g: BluetoothGatt, characteristic: BluetoothGattCharacteristic) {
                if (Build.VERSION.SDK_INT < 33 && characteristic.uuid == FRAME) {
                    emitFrame(address, characteristic.value ?: ByteArray(0))
                }
            }

            override fun onCharacteristicWrite(
                g: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                status: Int
            ) {
                if (characteristic.uuid == FRAME) link.onWriteResult(status)
            }
        }

        val gatt = try {
            device.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE)
        } catch (e: SecurityException) {
            return fail(promise, "BLE_PERMISSION", "BLUETOOTH_CONNECT permission required")
        } ?: return fail(promise, "BLE_CONNECT", "Unable to create GATT connection")
        link.gatt = gatt

        link.setTimeout(TIMEOUT_CONNECT_MS) {
            settleOnce("BLE_CONNECT_TIMEOUT", "Connection timed out after ${TIMEOUT_CONNECT_MS}ms", null)
        }
    }

    /** Enable notifications on the peer, then let the connect promise resolve. */
    private fun subscribe(link: Link, settle: (String?, String, Int?) -> Unit) {
        if (link.ready) return settle(null, "", link.mtu)
        val g = link.gatt ?: return settle("BLE_DISCONNECTED", "GATT link lost during setup", null)
        val ch = g.getService(SERVICE)?.getCharacteristic(FRAME)
            ?: return settle("BLE_SERVICE", "Zaycomm frame characteristic not found", null)
        if (ch.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY == 0) {
            // Write-only peripheral: nothing to subscribe to, the link is usable.
            link.ready = true
            link.clearTimeout()
            return settle(null, "", link.mtu)
        }
        val started = try {
            g.setCharacteristicNotification(ch, true)
        } catch (e: SecurityException) {
            false
        }
        if (!started) return settle("BLE_SUBSCRIBE", "Unable to enable local notifications", null)

        val descriptor = ch.getDescriptor(CCCD)
            ?: return settle("BLE_SUBSCRIBE", "Frame characteristic has no CCCD descriptor", null)
        link.setTimeout(TIMEOUT_SUBSCRIBE_MS) {
            settle("BLE_SUBSCRIBE_TIMEOUT", "Subscription timed out", null)
        }
        val written = try {
            if (Build.VERSION.SDK_INT >= 33) {
                g.writeDescriptor(descriptor, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE) ==
                    BluetoothGatt.GATT_SUCCESS
            } else {
                @Suppress("DEPRECATION")
                descriptor.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                @Suppress("DEPRECATION")
                g.writeDescriptor(descriptor)
            }
        } catch (e: SecurityException) {
            false
        }
        if (!written) settle("BLE_SUBSCRIBE", "Unable to write CCCD descriptor", null)
    }

    /**
     * Write one frame to a connected phone. The frame must fit mtu - 3; the JS
     * layer splits larger payloads and retries chunk by chunk, so a violation
     * here is an error, never a silent stack-level drop.
     */
    @ReactMethod
    fun write(address: String, frame: ReadableArray, promise: Promise) {
        val link = links[address]
        if (link == null || link.gatt == null || !link.ready) {
            return fail(promise, "BLE_NOT_READY", "No ready connection to $address")
        }
        val bytes = toBytes(frame)
        val maxPayload = link.mtu - 3
        if (bytes.size > maxPayload) {
            return fail(
                promise,
                "BLE_FRAME_TOO_LARGE",
                "Frame ${bytes.size} exceeds negotiated MTU payload $maxPayload (mtu ${link.mtu})"
            )
        }
        link.enqueue(WriteOp(bytes, link.mtu, promise))
    }

    /** Push a frame to a phone subscribed to our GATT server. */
    @ReactMethod
    fun notify(address: String, frame: ReadableArray, promise: Promise) {
        val gattServer = server ?: return fail(promise, "BLE_NO_SERVER", "GATT server is not running")
        val ch = frameCharacteristic
            ?: return fail(promise, "BLE_NO_SERVICE", "Frame characteristic is not registered")
        val device = serverClients[address]
            ?: return fail(promise, "BLE_NOT_CONNECTED", "No phone connected from $address")
        if (subscriptions[address] != true) {
            return fail(promise, "BLE_NOT_SUBSCRIBED", "$address has not subscribed to frames")
        }
        val bytes = toBytes(frame)
        if (bytes.size > MAX_ATT_PAYLOAD) {
            return fail(promise, "BLE_FRAME_TOO_LARGE", "Frame ${bytes.size} exceeds $MAX_ATT_PAYLOAD")
        }
        pendingNotifications.remove(address)?.fail("BLE_NOTIFY_CANCELLED", "Superseded by a newer notification")
        val pending = PendingNotification(address, promise)
        pendingNotifications[address] = pending

        val started = try {
            if (Build.VERSION.SDK_INT >= 33) {
                gattServer.notifyCharacteristicChanged(device, ch, false, bytes) == BluetoothGatt.GATT_SUCCESS
            } else {
                @Suppress("DEPRECATION")
                ch.value = bytes
                @Suppress("DEPRECATION")
                gattServer.notifyCharacteristicChanged(device, ch, false)
            }
        } catch (e: SecurityException) {
            false
        }
        if (!started) {
            pendingNotifications.remove(address)
            return fail(promise, "BLE_NOTIFY_START", "Unable to start notification")
        }
        handler.postDelayed({
            if (pendingNotifications.remove(address) === pending) {
                pending.fail("BLE_NOTIFY_TIMEOUT", "Notification not acknowledged in ${TIMEOUT_NOTIFY_MS}ms")
            }
        }, TIMEOUT_NOTIFY_MS)
    }

    /** Ask the peer for a specific ATT MTU and report what was granted. */
    @ReactMethod
    fun requestMtu(address: String, mtu: Int, promise: Promise) {
        val link = links[address]
        val g = link?.gatt ?: return fail(promise, "BLE_NOT_READY", "No connection to $address")
        if (mtu < DEFAULT_MTU || mtu > 517) {
            return fail(promise, "BLE_MTU_RANGE", "Requested MTU $mtu outside 23..517")
        }
        link.pendingMtu?.reject("BLE_MTU_CANCELLED", "Superseded by a newer MTU request")
        link.pendingMtu = promise
        val started = try {
            g.requestMtu(mtu)
        } catch (e: SecurityException) {
            false
        }
        if (!started) {
            link.pendingMtu = null
            return fail(promise, "BLE_MTU_START", "Unable to request MTU")
        }
        handler.postDelayed({
            if (link.pendingMtu === promise) {
                link.pendingMtu = null
                promise.reject("BLE_MTU_TIMEOUT", "Peer did not answer MTU request $mtu")
            }
        }, TIMEOUT_MTU_MS)
    }

    @ReactMethod
    fun disconnect(address: String, promise: Promise) {
        if (!allowed(Manifest.permission.BLUETOOTH_CONNECT)) {
            return fail(promise, "BLE_PERMISSION", "Bluetooth connect permission required")
        }
        links.remove(address)?.let {
            it.close()
            it.gatt?.disconnect()
            it.gatt?.close()
        }
        promise.resolve(null)
    }

    @ReactMethod
    fun addListener(eventName: String) {}

    @ReactMethod
    fun removeListeners(count: Int) {}

    override fun onCatalystInstanceDestroy() {
        stopScan()
        stopAdvertising()
        links.values.forEach {
            it.close()
            it.gatt?.close()
        }
        links.clear()
        super.onCatalystInstanceDestroy()
    }
}
