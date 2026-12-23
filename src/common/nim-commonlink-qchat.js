'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const zlib = require('node:zlib');
const { createNimClientIdentity } = require('./nim-client-identity');
const { normalizeRoomVoiceEvent } = require('./room-voice-event');
const { createNimSubscriptionQueue } = require('./nim-subscription-queue');

const DEFAULT_LBS_URL = 'https://lbs.netease.im/lbs/conf.jsp';
const MAX_RECEIVE_BUFFER_BYTES = 16 * 1024 * 1024;
const RSA_KEY_VERSION = 0;
const RSA_PUBLIC_KEY = crypto.createPublicKey({
    key: Buffer.from(
        'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCBxLuL8+xpQSddSnSvPkvNOHdcr5Euqw+kkOSzO/buDMheCfFILRC/v5+nv8BsL7/YZWVpDA8sIBTxfNRqSCu0uLjlbJqT/sMnPT1xxdQrkb1HSnuSyTbZbqaInQ13tBE2SfcAhsQZJJ1hKQSE2QyKOMxQPhP583qcsIhDbdExvwIDAQAB',
        'base64'
    ),
    format: 'der',
    type: 'spki'
});

function encodeVarint(input) {
    const bytes = [];
    let value = Number(input) >>> 0;
    do {
        let byte = value & 0x7f;
        value = Math.floor(value / 128);
        if (value) byte |= 0x80;
        bytes.push(byte);
    } while (value);
    return Buffer.from(bytes);
}

function readVarint(buffer, offset = 0) {
    let value = 0;
    let scale = 1;
    for (let index = offset; index < buffer.length && index < offset + 5; index += 1) {
        const byte = buffer[index];
        value += (byte & 0x7f) * scale;
        if ((byte & 0x80) === 0) return { value, size: index - offset + 1 };
        scale *= 128;
    }
    return null;
}

function encodeBytes(input) {
    const value = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
    return Buffer.concat([encodeVarint(value.length), value]);
}

function encodeProperties(input) {
    const entries = Object.entries(input)
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([key, value]) => [Number(key), value])
        .sort(([left], [right]) => left - right);
    const chunks = [encodeVarint(entries.length)];
    for (const [key, value] of entries) {
        chunks.push(encodeVarint(key), encodeBytes(value));
    }
    return Buffer.concat(chunks);
}

function decodeProperties(buffer) {
    let offset = 0;
    const count = readVarint(buffer, offset);
    if (!count) throw new Error('QChat 消息属性数量无效');
    offset += count.size;
    const properties = new Map();
    for (let index = 0; index < count.value; index += 1) {
        const key = readVarint(buffer, offset);
        if (!key) throw new Error('QChat 消息属性编号无效');
        offset += key.size;
        const length = readVarint(buffer, offset);
        if (!length) throw new Error('QChat 消息属性长度无效');
        offset += length.size;
        if (offset + length.value > buffer.length) throw new Error('QChat 消息属性不完整');
        properties.set(key.value, buffer.subarray(offset, offset + length.value).toString('utf8'));
        offset += length.value;
    }
    return properties;
}

function decodeStringArray(buffer) {
    let offset = 0;
    const count = readVarint(buffer, offset);
    if (!count) throw new Error('QChat 地址数量无效');
    offset += count.size;
    const values = [];
    for (let index = 0; index < count.value; index += 1) {
        const length = readVarint(buffer, offset);
        if (!length) throw new Error('QChat 地址长度无效');
        offset += length.size;
        if (offset + length.value > buffer.length) throw new Error('QChat 地址数据不完整');
        values.push(buffer.subarray(offset, offset + length.value).toString('utf8'));
        offset += length.value;
    }
    return values;
}

function makePacket(serviceId, commandId, serial, body = Buffer.alloc(0), tag = 0) {
    const header = Buffer.allocUnsafe(5);
    header[0] = serviceId;
    header[1] = commandId;
    header.writeInt16LE(serial, 2);
    header[4] = tag;
    return Buffer.concat([encodeVarint(header.length + body.length), header, body]);
}

function decodePacket(raw, options = {}) {
    const frameLength = readVarint(raw);
    if (!frameLength
        || (!options.embedded && raw.length < frameLength.size + frameLength.value)
        || (!options.embedded && frameLength.value < 5)
        || (options.embedded && raw.length < frameLength.size + 5)) {
        throw new Error('QChat 数据包不完整');
    }
    let offset = frameLength.size;
    const serviceId = raw[offset];
    const commandId = raw[offset + 1];
    const serial = raw.readInt16LE(offset + 2);
    const tag = raw[offset + 4];
    offset += 5;
    let resultCode = 200;
    if (tag & 2) {
        if (offset + 2 > raw.length) throw new Error('QChat 响应状态不完整');
        resultCode = raw.readInt16LE(offset);
        offset += 2;
    }
    const packetEnd = options.embedded ? raw.length : Math.min(raw.length, frameLength.size + frameLength.value);
    let body = raw.subarray(offset, packetEnd);
    if (tag & 1) {
        if (body.length < 4) throw new Error('QChat 压缩数据不完整');
        const expectedLength = body.readInt32LE(0);
        if (expectedLength < 0 || expectedLength > MAX_RECEIVE_BUFFER_BYTES) {
            throw new Error('QChat 压缩数据长度超限');
        }
        body = zlib.inflateSync(body.subarray(4), { maxOutputLength: MAX_RECEIVE_BUFFER_BYTES });
        if (body.length !== expectedLength) throw new Error('QChat 压缩数据长度不一致');
    }
    return { serviceId, commandId, serial, resultCode, body };
}

function decodeEmbeddedPacket(raw) {
    const frameLength = readVarint(raw);
    if (!frameLength || raw.length < frameLength.size + 5) return null;
    return decodePacket(raw, { embedded: true });
}

class Rc4Stream {
    constructor(key) {
        const s = Uint8Array.from({ length: 256 }, (_, index) => index);
        this.state = s;
        this.x = 0;
        this.y = 0;
        let cursor = 0;
        for (let index = 0; index < 256; index += 1) {
            cursor = (cursor + s[index] + key[index % key.length]) & 0xff;
            const tmp = s[index];
            s[index] = s[cursor];
            s[cursor] = tmp;
        }
    }

    apply(input) {
        const s = this.state;
        let x = this.x;
        let y = this.y;
        const output = Buffer.allocUnsafe(input.length);
        for (let index = 0; index < input.length; index += 1) {
            x = (x + 1) & 0xff;
            const sx = s[x];
            y = (y + sx) & 0xff;
            const sy = s[y];
            s[x] = sy;
            s[y] = sx;
            output[index] = input[index] ^ s[(sx + sy) & 0xff];
        }
        this.x = x;
        this.y = y;
        return output;
    }
}

function encryptHandshakePayload(payload) {
    const blocks = [];
    for (let offset = 0; offset < payload.length; offset += 117) {
        blocks.push(crypto.publicEncrypt({
            key: RSA_PUBLIC_KEY,
            padding: crypto.constants.RSA_PKCS1_PADDING
        }, payload.subarray(offset, offset + 117)));
    }
    return Buffer.concat(blocks);
}

function littleEndianInt32(value) {
    const buffer = Buffer.allocUnsafe(4);
    buffer.writeInt32LE(value);
    return buffer;
}

function parseTcpAddress(value) {
    const address = String(value || '').trim();
    const separator = address.lastIndexOf(':');
    const host = address.slice(0, separator).replace(/^\[|\]$/g, '');
    const port = Number(address.slice(separator + 1));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('云信没有返回有效的 TCP 地址');
    }
    return { host, port };
}

function parseTcpAddressStrings(values, invalidMessage) {
    const result = [];
    const seen = new Set();
    for (const value of Array.isArray(values) ? values : []) {
        const text = String(value || '').trim();
        if (!text) continue;
        try {
            const parsed = parseTcpAddress(text);
            const normalizedKey = `${parsed.host}:${parsed.port}`;
            if (seen.has(normalizedKey)) continue;
            seen.add(normalizedKey);
            result.push(text);
        } catch {
        }
    }
    if (!result.length) throw new Error(invalidMessage);
    return result;
}

function isRetryableConnectError(error) {
    if (!error) return true;
    return !(typeof error.code === 'number' && error.code >= 300 && error.code < 500);
}

function protocolError(message, code) {
    const error = new Error(`${message}：${code}`);
    error.code = code;
    return error;
}

class CommonlinkSession {
    constructor(options) {
        this.address = options.address;
        this.loginPacket = options.loginPacket;
        this.loginServiceId = options.loginServiceId;
        this.loginCommandId = options.loginCommandId;
        this.connectTimeoutMs = Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : 20_000;
        this.onPacket = options.onPacket;
        this.onClose = options.onClose;
        this.onDiagnostic = options.onDiagnostic;
        this.serial = 2;
        this.pendingRequests = new Map();
        this.connected = false;
    }

    async connect() {
        this.#diagnostic('connect-start', { address: this.address });
        const encryptionKey = crypto.randomBytes(16);
        const handshake = makePacket(1, 1, 0, Buffer.concat([
            littleEndianInt32(RSA_KEY_VERSION),
            encryptHandshakePayload(Buffer.concat([encodeBytes(encryptionKey), this.loginPacket]))
        ]));
        this.encryptor = new Rc4Stream(encryptionKey);
        this.decryptor = new Rc4Stream(encryptionKey);
        this.receiveBuffer = Buffer.alloc(0);
        this.closeError = null;

        await new Promise((resolve, reject) => {
            let loginSent = false;
            let settled = false;
            const settleError = error => {
                if (settled) return;
                settled = true;
                reject(error);
            };
            const timer = setTimeout(() => {
                const error = new Error('云信连接超时');
                error.code = 'ETIMEDOUT'; error.reason = 'connect-timeout';
                this.closeError = error;
                settleError(error);
                this.socket?.destroy();
            }, this.connectTimeoutMs);
            timer.unref?.();

            this.socket = net.createConnection(parseTcpAddress(this.address));
            this.socket.setKeepAlive(true, 15_000);
            this.socket.setTimeout(45_000, () => {
                const error = new Error('云信心跳超时');
                error.code = 'ETIMEDOUT'; error.reason = 'heartbeat-timeout';
                this.closeError = error;
                this.socket?.destroy(error);
            });
            this.socket.on('connect', () => { this.#diagnostic('tcp-connected', { address: this.address }); this.socket.write(handshake); });
            this.socket.on('data', chunk => {
                try {
                    this.receiveBuffer = Buffer.concat([this.receiveBuffer, this.decryptor.apply(chunk)]);
                    if (this.receiveBuffer.length > MAX_RECEIVE_BUFFER_BYTES) throw new Error('QChat 接收缓冲区超限');
                    while (this.receiveBuffer.length) {
                        const length = readVarint(this.receiveBuffer);
                        if (!length) {
                            if (this.receiveBuffer.length >= 5) throw new Error('QChat 数据包长度无效');
                            break;
                        }
                        const packetLength = length.size + length.value;
                        if (packetLength > MAX_RECEIVE_BUFFER_BYTES) throw new Error('QChat 数据包过大');
                        if (this.receiveBuffer.length < packetLength) break;
                        const raw = this.receiveBuffer.subarray(0, packetLength);
                        this.receiveBuffer = packetLength >= this.receiveBuffer.length
                            ? Buffer.alloc(0)
                            : this.receiveBuffer.subarray(packetLength);
                        let response = decodePacket(raw);
                        if (response.serviceId === 4 && [1, 2, 10, 11].includes(response.commandId) && response.body.length > 8) {
                            const embedded = decodeEmbeddedPacket(response.body.subarray(8));
                            if (!embedded) continue;
                            response = embedded;
                        }
                        this.#diagnostic('packet-received', { serviceId: response.serviceId, commandId: response.commandId,
                            serial: response.serial, resultCode: response.resultCode, bodyBytes: response.body.length });
                        if (response.serviceId === 1 && response.commandId === 1) {
                            if (response.resultCode !== 200) throw protocolError('云信握手失败', response.resultCode);
                            if (!loginSent) {
                                loginSent = true;
                                this.socket.write(this.encryptor.apply(this.loginPacket));
                            }
                            continue;
                        }
                        if (response.serviceId === this.loginServiceId && response.commandId === this.loginCommandId) {
                            if (response.resultCode !== 200) throw protocolError('云信登录失败', response.resultCode);
                            if (!settled) {
                                settled = true;
                                clearTimeout(timer);
                                this.connected = true;
                                this.#startHeartbeat();
                                resolve();
                            }
                            continue;
                        }
                        const pending = this.pendingRequests.get(response.serial);
                        if (pending) {
                            this.pendingRequests.delete(response.serial);
                            clearTimeout(pending.timer);
                            if (response.resultCode === 200) pending.resolve(response);
                            else pending.reject(protocolError(pending.failureMessage, response.resultCode));
                            continue;
                        }
                        this.onPacket?.(response);
                    }
                } catch (error) {
                    this.closeError = error;
                    settleError(error);
                    this.socket?.destroy(error);
                }
            });
            this.socket.on('error', error => {
                this.closeError = error;
                this.#diagnostic('socket-error', { error });
                settleError(error);
            });
            this.socket.on('close', () => {
                clearTimeout(timer);
                clearInterval(this.heartbeatTimer);
                const wasConnected = this.connected;
                this.connected = false;
                this.#diagnostic('socket-closed', { wasConnected, error: this.closeError,
                    bytesRead: this.socket?.bytesRead, bytesWritten: this.socket?.bytesWritten });
                this.#rejectPending(errorFromClose());
                settleError(errorFromClose());
                if (wasConnected) this.onClose?.({ code: this.closeError?.code,
                    reason: this.closeError?.reason || (this.closeError ? typeof this.closeError.code === 'string' ? 'network-error' : 'protocol-error' : 'remote-close') });
            });
        });
    }

    request(serviceId, commandId, body, failureMessage = '云信请求失败') {
        if (!this.connected || !this.socket || this.socket.destroyed) {
            return Promise.reject(new Error('云信连接已断开'));
        }
        const serial = this.#nextSerial();
        this.#diagnostic('packet-sent', { serviceId, commandId, serial, bodyBytes: body.length });
        const packet = makePacket(serviceId, commandId, serial, body);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingRequests.delete(serial);
                reject(new Error(`${failureMessage}：请求超时`));
            }, 12_000);
            timer.unref?.();
            this.pendingRequests.set(serial, { resolve, reject, timer, failureMessage });
            this.socket.write(this.encryptor.apply(packet), error => {
                if (!error) return;
                const pending = this.pendingRequests.get(serial);
                if (!pending) return;
                this.pendingRequests.delete(serial);
                clearTimeout(pending.timer);
                reject(error);
            });
        });
    }

    destroy() {
        this.connected = false;
        clearInterval(this.heartbeatTimer);
        this.socket?.destroy();
        this.#rejectPending(new Error('云信连接已关闭'));
    }

    #nextSerial() {
        const value = this.serial;
        this.serial = value >= 32767 ? 2 : value + 1;
        return value;
    }

    #diagnostic(phase, details) {
        try { this.onDiagnostic?.({ phase, ...details }); } catch {}
    }

    #startHeartbeat() {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
            if (!this.connected || !this.socket || this.socket.destroyed) return;
            this.socket.write(this.encryptor.apply(makePacket(1, 2, this.#nextSerial())));
        }, 15_000);
        this.heartbeatTimer.unref?.();
    }

    #rejectPending(error) {
        for (const pending of this.pendingRequests.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pendingRequests.clear();
    }
}

function errorFromClose() {
    return new Error('云信连接已关闭');
}

function buildNimLoginProperties(appKey, account, token, identity) {
    return {
        3: 1,
        4: '8.0.0',
        6: identity.sdkVersion,
        8: 1,
        9: 1,
        13: identity.deviceId,
        18: appKey,
        19: account,
        25: identity.packageName,
        40: identity.sdkHumanVersion,
        42: identity.userAgent,
        1000: token
    };
}

function buildQChatLoginProperties(appKey, account, token, identity) {
    return {
        1: appKey,
        2: account,
        3: 0,
        4: token,
        6: 1,
        8: identity.deviceId,
        9: identity.sdkVersion,
        10: 1,
        11: identity.userAgent,
        14: identity.sdkHumanVersion,
        32: identity.packageName
    };
}

function buildQChatMessageProperties(options) {
    const text = String(options.body || '').trim();
    const attachment = String(options.attachment || '').trim();
    const properties = {
        1: String(options.serverId || '').trim(),
        2: String(options.channelId || '').trim(),
        3: String(options.fromAccount || '').trim(),
        9: options.type === 'custom' ? 100 : 0,
        12: String(options.ext || ''),
        13: String(options.msgIdClient || crypto.randomUUID().replace(/-/g, '')),
        20: options.mentionAll ? 1 : 0,
        21: String(options.env || 'QChat'),
        100: options.historyEnable === false ? 0 : 1,
        101: options.pushEnable === false ? 0 : 1,
        102: options.needBadge === false ? 0 : 1,
        103: options.needPushNick === false ? 0 : 1,
        105: options.routeEnable === false ? 0 : 1
    };
    if (text) properties[10] = text;
    if (attachment) properties[11] = attachment;
    return properties;
}

function normalizeIncomingMessage(body) {
    return normalizeMessageProperties(decodeProperties(body));
}

function normalizeMessageProperties(properties) {
    return {
        serverId: properties.get(1) || '',
        channelId: properties.get(2) || '',
        fromAccount: properties.get(3) || '',
        fromClientType: Number(properties.get(4) || 0),
        fromNick: properties.get(6) || '',
        time: Number(properties.get(7) || 0),
        type: Number(properties.get(9) || 0),
        body: properties.get(10) || '',
        attachment: properties.get(11) || '',
        ext: properties.get(12) || '',
        msgIdClient: properties.get(13) || '',
        msgIdServer: properties.get(14) || ''
    };
}

function buildQChatSubscriptionsBody(rooms, visitor = true, subscribe = true) {
    if (!Array.isArray(rooms) || !rooms.length) throw new Error('缺少有效的云信订阅房间列表');
    const items = [];
    for (const room of rooms) {
        const serverId = String(room?.serverId || '');
        const channelId = String(room?.channelId || '');
        if (!/^\d{1,32}$/.test(serverId) || !/^\d{1,32}$/.test(channelId)) {
            throw new Error('缺少有效的云信订阅房间 ID');
        }
        items.push(encodeProperties({ 1: serverId, 2: channelId }));
    }
    return Buffer.concat([
        encodeProperties({ 1: visitor ? 6 : 1, 2: subscribe ? 1 : 2 }),
        encodeVarint(items.length),
        ...items
    ]);
}

function buildQChatSubscriptionBody(serverId, channelId, visitor = true, subscribe = true) {
    return buildQChatSubscriptionsBody([{ serverId, channelId }], visitor, subscribe);
}

function buildQChatServerSubscriptionsBody(serverIds, visitor = false, subscribe = true) {
    if (!Array.isArray(serverIds) || !serverIds.length) throw new Error('缺少有效的云信圈组 ID 列表');
    const items = [];
    for (const serverIdValue of serverIds) {
        const serverId = String(serverIdValue || '');
        if (!/^\d{1,32}$/.test(serverId)) throw new Error('缺少有效的云信圈组 ID');
        items.push(encodeProperties({ 1: serverId }));
    }
    return Buffer.concat([
        encodeProperties({ 1: visitor ? 7 : 4, 2: subscribe ? 1 : 2 }),
        encodeVarint(items.length),
        ...items
    ]);
}

function buildQChatServerSubscriptionBody(serverId, visitor = false, subscribe = true) {
    return buildQChatServerSubscriptionsBody([serverId], visitor, subscribe);
}

function parseSubscriptionFailedList(body, visitor) {
    const list = readPropertyList(body);
    return visitor
        ? list.values
        : (list.offset < body.length ? readPropertyList(body, list.offset).values : []);
}

function decodeVoiceEvents(response) {
    if (response.serviceId !== 24 || !response.body.length) return [];
    if (response.commandId === 11) {
        const event = normalizeRoomVoiceEvent(normalizeIncomingMessage(response.body));
        return event ? [event] : [];
    }
    if (![14, 24].includes(response.commandId)) return [];
    const properties = response.commandId === 14 ? [decodeProperties(response.body)] : readPropertyList(response.body).values;
    return properties.flatMap(p => {
        if (Number(p.get(11)) !== 100) return [];
        const event = normalizeRoomVoiceEvent({ serverId: p.get(2), channelId: p.get(3),
            attach: p.get(15), time: p.get(9), msgIdServer: p.get(13), msgIdClient: p.get(12) }, true);
        return event ? [event] : [];
    });
}

function readPropertyList(buffer, offset = 0) {
    const count = readVarint(buffer, offset);
    if (!count || count.value > 10000) throw new Error('云信订阅响应无效');
    offset += count.size;
    const values = [];
    for (let i = 0; i < count.value; i++) {
        const start = offset;
        const size = readVarint(buffer, offset);
        if (!size || size.value > 10000) throw new Error('云信订阅属性无效');
        offset += size.size;
        for (let n = 0; n < size.value; n++) {
            const key = readVarint(buffer, offset);
            if (!key) throw new Error('云信订阅属性无效');
            offset += key.size;
            const length = readVarint(buffer, offset);
            if (!length || offset + length.size + length.value > buffer.length) throw new Error('云信订阅响应不完整');
            offset += length.size + length.value;
        }
        values.push(decodeProperties(buffer.subarray(start, offset)));
    }
    return { values, offset };
}

class NimCommonlinkQChatClient {
    constructor(options = {}) {
        this.appKey = String(options.appKey || '').trim();
        this.account = String(options.account || '').trim();
        this.token = String(options.token || '').trim();
        this.identity = createNimClientIdentity(options);
        this.lbsUrl = String(options.lbsUrl || DEFAULT_LBS_URL);
        this.fetchImpl = options.fetchImpl || globalThis.fetch;
        this.onConnected = options.onConnected;
        this.onDisconnected = options.onDisconnected;
        this.onMessage = options.onMessage;
        this.onCustomNotification = options.onCustomNotification;
        this.onDiagnostic = options.onDiagnostic;
        this.onVoiceEvent = options.onVoiceEvent;
        this.subscriptionTiming = options.subscriptionTiming;
        this.subscriptionQueue = createNimSubscriptionQueue(this.subscriptionTiming);
        this.onError = options.onError;
        this.serverId = String(options.serverId || '');
        this.channelId = String(options.channelId || '');
        this.connected = false;
        this.destroyed = false;
        this.addressAbortController = null;
    }

    async connect() {
        if (!this.appKey || !this.account || !this.token) throw new Error('缺少云信 AppKey、账号或令牌');
        if (typeof this.fetchImpl !== 'function') throw new Error('当前 Node.js 环境不支持云信地址请求');
        this.destroyed = false;
        if (this.subscriptionQueue.closed) this.subscriptionQueue = createNimSubscriptionQueue(this.subscriptionTiming);
        const nimAddresses = await this.#requestNimAddresses();
        if (this.destroyed) throw new Error('成员房间连接已取消');
        try {
            await this.#connectSessionWithFailover(
                nimAddresses,
                (address, connectTimeoutMs) => {
                    const session = new CommonlinkSession({
                        address,
                        connectTimeoutMs,
                        loginPacket: makePacket(2, 2, 1, encodeProperties(buildNimLoginProperties(this.appKey, this.account, this.token, this.identity))),
                        loginServiceId: 2,
                        loginCommandId: 2,
                        onClose: details => this.#handleClose('NIM', details),
                        onDiagnostic: details => this.onDiagnostic?.({ transport: 'NIM', ...details }),
                        onPacket: response => {
                            try {
                                const notification = decodeNimCustomNotification(response);
                                if (notification) this.onCustomNotification?.(notification);
                            } catch (error) {
                                this.#reportError(error);
                            }
                        }
                    });
                    this.nimSession = session;
                    return session;
                },
                'NIM'
            );
            if (this.destroyed) throw new Error('成员房间连接已取消');
            const addressResponse = await this.nimSession.request(
                24,
                1,
                encodeProperties({ 1: 0 }),
                '获取 QChat 地址失败'
            );
            const qchatAddresses = parseTcpAddressStrings(
                decodeStringArray(addressResponse.body).filter(Boolean),
                '云信没有返回 QChat 连接地址'
            );
            if (this.destroyed) throw new Error('成员房间连接已取消');

            await this.#connectSessionWithFailover(
                qchatAddresses,
                (address, connectTimeoutMs) => {
                    const session = new CommonlinkSession({
                        address,
                        connectTimeoutMs,
                        loginPacket: makePacket(24, 2, 1, encodeProperties(buildQChatLoginProperties(this.appKey, this.account, this.token, this.identity))),
                        loginServiceId: 24,
                        loginCommandId: 2,
                        onClose: details => this.#handleClose('QChat', details),
                        onDiagnostic: details => this.onDiagnostic?.({ transport: 'QChat', ...details }),
                        onPacket: response => {
                            try {
                                for (const event of decodeVoiceEvents(response)) this.onVoiceEvent?.(event);
                                if (response.serviceId === 24 && response.commandId === 11 && response.body.length) {
                                    this.onMessage?.(normalizeIncomingMessage(response.body));
                                }
                            } catch (error) {
                                this.#reportError(error);
                            }
                        }
                    });
                    this.qchatSession = session;
                    return session;
                },
                'QChat'
            );
            if (this.destroyed) throw new Error('成员房间连接已取消');
            if (!this.nimSession?.connected || !this.qchatSession?.connected) throw protocolError('云信连接在登录期间已断开', 'ECONNRESET');
            if (this.serverId && this.channelId) await this.subscribeChannel(this.serverId, this.channelId);
            if (this.destroyed) throw new Error('成员房间连接已取消');
            this.connected = true;
            this.onConnected?.();
        } catch (error) {
            this.connected = false;
            this.qchatSession?.destroy();
            this.nimSession?.destroy();
            this.qchatSession = null;
            this.nimSession = null;
            throw error;
        }
    }

    async #connectSessionWithFailover(addresses, createSession, transport) {
        const candidates = addresses.slice(0, 3);
        for (let index = 0; index < candidates.length; index += 1) {
            if (this.destroyed) throw new Error('成员房间连接已取消');
            const connectTimeoutMs = index < candidates.length - 1 ? 10_000 : 20_000;
            const session = createSession(candidates[index], connectTimeoutMs);
            try {
                await session.connect();
                return session;
            } catch (error) {
                session.destroy();
                if (this.destroyed || index >= candidates.length - 1 || !isRetryableConnectError(error)) {
                    throw error;
                }
                this.onDiagnostic?.({
                    transport,
                    phase: 'connect-failover',
                    address: candidates[index],
                    nextAddress: candidates[index + 1],
                    error
                });
            }
        }
    }

    async subscribeChannel(serverId, channelId) {
        const subscribe = async visitor => {
            const response = await this.#subscriptionRequest(visitor ? 25 : 24, visitor ? 9 : 15,
                buildQChatSubscriptionBody(serverId, channelId, visitor), '订阅成员房间实时消息失败');
            const failed = parseSubscriptionFailedList(response.body, visitor);
            if (failed.some(item => item.get(2) === String(channelId))) throw protocolError('订阅成员房间被拒绝', 403);
            return { success: true, visitor };
        };
        try { return await subscribe(true); }
        catch (error) {
            if (![403, 404].includes(Number(error.code))) throw error;
            return subscribe(false);
        }
    }

    async subscribeChannels(rooms) {
        const uniqueMap = new Map();
        for (const room of Array.isArray(rooms) ? rooms : []) {
            const serverId = String(room?.serverId || '');
            const channelId = String(room?.channelId || '');
            const key = `${serverId}:${channelId}`;
            if (!uniqueMap.has(key)) uniqueMap.set(key, { serverId, channelId });
        }
        const normalized = [...uniqueMap.values()];
        if (!normalized.length) return { accepted: [], failed: [], error: null };

        const sendBatch = async (batch, visitor) => {
            const response = await this.#subscriptionRequest(
                visitor ? 25 : 24,
                visitor ? 9 : 15,
                buildQChatSubscriptionsBody(batch, visitor, true),
                '订阅成员房间实时消息失败'
            );
            const failedItems = parseSubscriptionFailedList(response.body, visitor);
            const failedPairs = new Set();
            const failedChannels = new Set();
            for (const item of failedItems) {
                const failedServerId = item.get(1);
                const failedChannelId = item.get(2);
                if (failedServerId && failedChannelId) {
                    failedPairs.add(`${failedServerId}:${failedChannelId}`);
                } else if (failedChannelId) {
                    failedChannels.add(String(failedChannelId));
                }
            }
            const succeeded = [];
            const rejected = [];
            for (const room of batch) {
                if (failedPairs.has(`${room.serverId}:${room.channelId}`) || failedChannels.has(room.channelId)) {
                    rejected.push(room);
                } else {
                    succeeded.push(room);
                }
            }
            return { succeeded, rejected };
        };

        let visitorAccepted = [];
        let needFallback = [];
        try {
            const res = await sendBatch(normalized, true);
            visitorAccepted = res.succeeded.map(room => ({ ...room, visitor: true }));
            needFallback = res.rejected;
        } catch (error) {
            if (![403, 404].includes(Number(error.code))) throw error;
            needFallback = normalized;
        }

        const accepted = [...visitorAccepted];
        const failed = [];
        if (needFallback.length) {
            try {
                const res = await sendBatch(needFallback, false);
                for (const room of res.succeeded) {
                    accepted.push({ ...room, visitor: false });
                }
                for (const room of res.rejected) {
                    failed.push({ ...room, code: 403, message: '订阅成员房间被拒绝：403' });
                }
            } catch (error) {
                if (![403, 404].includes(Number(error.code))) {
                    if (!visitorAccepted.length) throw error;
                    return { accepted, failed, error };
                }
                for (const room of needFallback) {
                    failed.push({ ...room, code: error.code, message: error.message });
                }
            }
        }
        return { accepted, failed, error: null };
    }

    async subscribeVoiceServer(serverId) {
        const subscribe = async visitor => {
            const response = await this.#subscriptionRequest(visitor ? 25 : 24, visitor ? 9 : 15,
                buildQChatServerSubscriptionBody(serverId, visitor), '订阅圈组语聊通知失败');
            const failed = parseSubscriptionFailedList(response.body, visitor);
            if (failed.some(item => item.get(1) === String(serverId))) throw protocolError('订阅圈组语聊通知被拒绝', 403);
            return { visitor };
        };
        try { return await subscribe(false); }
        catch (error) { if (![403, 404].includes(Number(error.code))) throw error; return subscribe(true); }
    }

    async subscribeVoiceServers(serverIds) {
        const normalized = [];
        const seen = new Set();
        for (const id of Array.isArray(serverIds) ? serverIds : []) {
            const serverId = String(id || '');
            if (seen.has(serverId)) continue;
            seen.add(serverId);
            normalized.push(serverId);
        }
        if (!normalized.length) return { accepted: [], failed: [], error: null };

        const sendBatch = async (batch, visitor) => {
            const response = await this.#subscriptionRequest(
                visitor ? 25 : 24,
                visitor ? 9 : 15,
                buildQChatServerSubscriptionsBody(batch, visitor, true),
                '订阅圈组语聊通知失败'
            );
            const failedItems = parseSubscriptionFailedList(response.body, visitor);
            const failedSet = new Set(failedItems.map(item => String(item.get(1) || '')).filter(Boolean));
            const succeeded = [];
            const rejected = [];
            for (const serverId of batch) {
                if (failedSet.has(serverId)) rejected.push(serverId);
                else succeeded.push(serverId);
            }
            return { succeeded, rejected };
        };

        let memberAccepted = [];
        let needFallback = [];
        try {
            const res = await sendBatch(normalized, false);
            memberAccepted = res.succeeded.map(serverId => ({ serverId, visitor: false }));
            needFallback = res.rejected;
        } catch (error) {
            if (![403, 404].includes(Number(error.code))) throw error;
            needFallback = normalized;
        }

        const accepted = [...memberAccepted];
        const failed = [];
        if (needFallback.length) {
            try {
                const res = await sendBatch(needFallback, true);
                for (const serverId of res.succeeded) {
                    accepted.push({ serverId, visitor: true });
                }
                for (const serverId of res.rejected) {
                    failed.push({ serverId, code: 403, message: '订阅圈组语聊通知被拒绝：403' });
                }
            } catch (error) {
                if (![403, 404].includes(Number(error.code))) {
                    if (!memberAccepted.length) throw error;
                    return { accepted, failed, error };
                }
                for (const serverId of needFallback) {
                    failed.push({ serverId, code: error.code, message: error.message });
                }
            }
        }
        return { accepted, failed, error: null };
    }

    async unsubscribeVoiceServer(serverId, visitor) {
        await this.#subscriptionRequest(visitor ? 25 : 24, visitor ? 9 : 15,
            buildQChatServerSubscriptionBody(serverId, visitor, false), '取消圈组语聊订阅失败');
    }

    async unsubscribeVoiceServers(serverIds, visitor = false) {
        if (!Array.isArray(serverIds) || !serverIds.length) return { success: true, failed: [] };
        const response = await this.#subscriptionRequest(
            visitor ? 25 : 24,
            visitor ? 9 : 15,
            buildQChatServerSubscriptionsBody(serverIds, visitor, false),
            '取消圈组语聊订阅失败'
        );
        return { success: true, failed: response.body?.length ? parseSubscriptionFailedList(response.body, visitor) : [] };
    }

    async unsubscribeChannel(serverId, channelId, visitor = true) {
        const response = await this.#subscriptionRequest(visitor ? 25 : 24, visitor ? 9 : 15,
            buildQChatSubscriptionBody(serverId, channelId, visitor, false), '取消成员房间订阅失败');
        const failed = parseSubscriptionFailedList(response.body, visitor);
        if (failed.some(item => item.get(2) === String(channelId))) throw protocolError('取消成员房间订阅被拒绝', 403);
        return { success: true };
    }

    async unsubscribeChannels(rooms, visitor = true) {
        if (!Array.isArray(rooms) || !rooms.length) return { success: true, failed: [] };
        const response = await this.#subscriptionRequest(
            visitor ? 25 : 24,
            visitor ? 9 : 15,
            buildQChatSubscriptionsBody(rooms, visitor, false),
            '取消成员房间订阅失败'
        );
        return { success: true, failed: response.body?.length ? parseSubscriptionFailedList(response.body, visitor) : [] };
    }

    async getHistoryMessages({
        serverId = this.serverId, channelId = this.channelId,
        beginTime = 0, endTime = 0, excludeMsgId, limit = 100, reverse = false
    } = {}) {
        if (!this.connected || !this.qchatSession?.connected) throw new Error('成员房间连接已断开');
        const ids = [serverId, channelId];
        if (excludeMsgId !== undefined) ids.push(excludeMsgId);
        if (ids.some(id => !(typeof id === 'string' || Number.isSafeInteger(id)) || !/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n)
            || ![beginTime, endTime].every(time => Number.isSafeInteger(time) && time >= 0)
            || (endTime !== 0 && beginTime > endTime)
            || !Number.isInteger(limit) || limit < 1 || limit > 100 || typeof reverse !== 'boolean') {
            throw new Error('成员房间历史查询参数无效');
        }
        const response = await this.qchatSession.request(24, 16, encodeProperties({
            1: serverId, 2: channelId, 3: beginTime, 4: endTime,
            5: excludeMsgId, 6: limit, 7: reverse ? 1 : 0
        }), '读取成员房间历史消息失败');
        const { values } = readPropertyList(response.body);
        return values.map(normalizeMessageProperties);
    }

    async sendMessage(options = {}) {
        if (!this.connected || !this.qchatSession?.connected) throw new Error('成员房间连接已断开');
        const message = buildQChatMessageProperties({ ...options, fromAccount: this.account });
        if (!message[1] || !message[2] || (!message[10] && !message[11])) throw new Error('成员房间消息参数不完整');
        const response = await this.qchatSession.request(
            24,
            10,
            encodeProperties(message),
            '发送成员房间消息失败'
        );
        const acknowledged = response.body.length ? normalizeIncomingMessage(response.body) : {};
        return {
            success: true,
            msgIdClient: acknowledged.msgIdClient || message[13],
            msgIdServer: acknowledged.msgIdServer || '',
            time: acknowledged.time || Date.now()
        };
    }

    destroy() {
        this.destroyed = true;
        this.addressAbortController?.abort();
        this.addressAbortController = null;
        this.subscriptionQueue.close();
        this.connected = false;
        this.qchatSession?.destroy();
        this.nimSession?.destroy();
        this.qchatSession = null;
        this.nimSession = null;
    }

    #subscriptionRequest(...args) {
        return this.subscriptionQueue.request(() => this.qchatSession.request(...args));
    }

    async #requestNimAddresses() {
        const url = new URL(this.lbsUrl);
        url.search = new URLSearchParams({
            k: this.appKey,
            id: this.account,
            v: String(this.identity.sdkVersion),
            tp: '1',
            dt: '0'
        }).toString();
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller && typeof setTimeout === 'function'
            ? setTimeout(() => controller.abort(), 15_000)
            : null;
        timer?.unref?.();
        if (controller) this.addressAbortController = controller;
        try {
            const signal = controller ? controller.signal : AbortSignal.timeout(15_000);
            const response = await this.fetchImpl(url, { signal });
            if (!response.ok) throw new Error(`获取云信地址失败：HTTP ${response.status}`);
            const result = await response.json();
            return parseTcpAddressStrings(result?.common?.link, '云信没有返回 NIM 连接地址');
        } finally {
            if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
            if (controller && this.addressAbortController === controller) this.addressAbortController = null;
        }
    }

    #handleClose(source, details) {
        if (this.destroyed) return;
        const wasConnected = this.connected;
        this.connected = false;
        if (wasConnected) {
            this.qchatSession?.destroy();
            this.nimSession?.destroy();
            this.qchatSession = null;
            this.nimSession = null;
            this.onDisconnected?.({ ...details, source });
        }
    }

    #reportError(error) {
        try {
            this.onError?.(error);
        } catch (_callbackError) {
        }
    }
}

function createNimCommonlinkQChatClient(options) {
    return new NimCommonlinkQChatClient(options);
}

function decodeNimCustomNotification(response) {
    if (response.serviceId !== 7 || response.commandId !== 3) return null;
    const properties = decodeProperties(response.body);
    if (![100, 101, 103].includes(Number(properties.get(1)))) return null;
    const content = properties.get(5);
    if (!content) return null;
    return { content, from: properties.get(3) || '', to: properties.get(2) || '', idServer: properties.get(6) || '' };
}

module.exports = {
    NimCommonlinkQChatClient,
    buildNimLoginProperties,
    buildQChatLoginProperties,
    buildQChatMessageProperties,
    buildQChatSubscriptionBody,
    buildQChatSubscriptionsBody,
    buildQChatServerSubscriptionBody,
    buildQChatServerSubscriptionsBody,
    decodeVoiceEvents,
    decodeNimCustomNotification,
    createNimCommonlinkQChatClient,
    decodeProperties,
    encodeProperties
};
