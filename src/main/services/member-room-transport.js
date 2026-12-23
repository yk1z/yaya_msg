'use strict';

const { createNimCommonlinkQChatClient } = require('../../common/nim-commonlink-qchat');

const SUBSCRIPTION_BATCH_SIZE = 10;
const PRUNE_RETRY_DELAYS_MS = [1000, 5000, 15000, 60000];

function chunkList(items, size) {
    const chunks = [];
    for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, index + size));
    }
    return chunks;
}

function collectFailedChannelRefs(failed) {
    const failedRoomKeys = new Set();
    const failedChannelIds = new Set();
    for (const item of Array.isArray(failed) ? failed : []) {
        if (item instanceof Map || typeof item?.get === 'function') {
            const serverId = String(item.get(1) || '');
            const channelId = String(item.get(2) || '');
            if (serverId && channelId) failedRoomKeys.add(`${serverId}:${channelId}`);
            else if (channelId) failedChannelIds.add(channelId);
            continue;
        }
        if (item && typeof item === 'object') {
            const serverId = String(item.serverId || '');
            const channelId = String(item.channelId || '');
            if (serverId && channelId) failedRoomKeys.add(`${serverId}:${channelId}`);
            else if (channelId) failedChannelIds.add(channelId);
        } else if (item != null) {
            failedChannelIds.add(String(item));
        }
    }
    return { failedRoomKeys, failedChannelIds };
}

function collectFailedServerIds(failed) {
    const failedServerIds = new Set();
    for (const item of Array.isArray(failed) ? failed : []) {
        if (item instanceof Map || typeof item?.get === 'function') {
            const serverId = String(item.get(1) || '');
            if (serverId) failedServerIds.add(serverId);
            continue;
        }
        if (item && typeof item === 'object') {
            const serverId = String(item.serverId || '');
            if (serverId) failedServerIds.add(serverId);
        } else if (item != null) {
            failedServerIds.add(String(item));
        }
    }
    return failedServerIds;
}

function createMemberRoomTransport(createClient = createNimCommonlinkQChatClient) {
    const sessions = new Map();
    const keyOf = room => `${room.serverId}:${room.channelId}`;

    async function prune(current) {
        let retryNeeded = false;
        const desired = new Set([...current.consumers].flatMap(item => item.rooms.map(keyOf)));
        const staleChannels = [];
        for (const [roomKey, subscription] of current.subscriptions) {
            if (!desired.has(roomKey)) staleChannels.push([roomKey, subscription]);
        }
        if (typeof current.client.unsubscribeChannels === 'function') {
            const byVisitor = new Map([[true, []], [false, []]]);
            for (const entry of staleChannels) {
                byVisitor.get(Boolean(entry[1].visitor)).push(entry);
            }
            for (const [visitor, group] of byVisitor) {
                for (const batch of chunkList(group, SUBSCRIPTION_BATCH_SIZE)) {
                    const result = await current.client.unsubscribeChannels(
                        batch.map(([, sub]) => ({ serverId: sub.serverId, channelId: sub.channelId })),
                        visitor
                    );
                    const { failedRoomKeys, failedChannelIds } = collectFailedChannelRefs(result?.failed);
                    for (const [roomKey, sub] of batch) {
                        if (failedRoomKeys.has(roomKey) || failedChannelIds.has(String(sub.channelId || ''))) {
                            retryNeeded = true;
                        } else {
                            current.subscriptions.delete(roomKey);
                        }
                    }
                }
            }
        } else {
            for (const [roomKey, subscription] of staleChannels) {
                await current.client.unsubscribeChannel(subscription.serverId, subscription.channelId, subscription.visitor);
                current.subscriptions.delete(roomKey);
            }
        }
        const servers = new Set([...current.consumers].filter(item => item.options.voiceEvents)
            .flatMap(item => item.rooms.map(room => room.serverId)));
        const staleServers = [];
        for (const [serverId, subscription] of current.voiceServers) {
            if (!servers.has(serverId)) staleServers.push([serverId, subscription]);
        }
        if (typeof current.client.unsubscribeVoiceServers === 'function') {
            const byVisitor = new Map([[true, []], [false, []]]);
            for (const entry of staleServers) {
                byVisitor.get(Boolean(entry[1].visitor)).push(entry);
            }
            for (const [visitor, group] of byVisitor) {
                for (const batch of chunkList(group, SUBSCRIPTION_BATCH_SIZE)) {
                    const result = await current.client.unsubscribeVoiceServers(batch.map(([serverId]) => serverId), visitor);
                    const failedServerIds = collectFailedServerIds(result?.failed);
                    for (const [serverId] of batch) {
                        if (failedServerIds.has(String(serverId || ''))) {
                            retryNeeded = true;
                        } else {
                            current.voiceServers.delete(serverId);
                        }
                    }
                }
            }
        } else {
            for (const [serverId, subscription] of staleServers) {
                await current.client.unsubscribeVoiceServer(serverId, subscription.visitor);
                current.voiceServers.delete(serverId);
            }
        }
        if (!retryNeeded) {
            if (current.pruneTimer) clearTimeout(current.pruneTimer);
            current.pruneTimer = null;
            current.pruneAttempt = 0;
        } else if (!current.closed && !current.pruneTimer) {
            const delay = PRUNE_RETRY_DELAYS_MS[current.pruneAttempt];
            current.pruneAttempt = Math.min(current.pruneAttempt + 1, PRUNE_RETRY_DELAYS_MS.length - 1);
            current.pruneTimer = setTimeout(() => {
                current.pruneTimer = null;
                queuePrune(current);
            }, delay);
            current.pruneTimer.unref?.();
        }
    }

    function queuePrune(current) {
        current.queue = current.queue.catch(() => {}).then(async () => {
            if (!current.closed) await prune(current);
        }).catch(() => retire(current, true));
    }

    function retire(session, notify = false, details) {
        if (session.closed) return;
        session.closed = true;
        if (session.pruneTimer) clearTimeout(session.pruneTimer);
        session.pruneTimer = null;
        if (sessions.get(session.key) === session) sessions.delete(session.key);
        session.client.destroy();
        if (notify) for (const consumer of session.consumers) consumer.options.onDisconnected?.(details);
    }

    function create(options) {
        const rooms = options.rooms || [{ serverId: options.serverId, channelId: options.channelId }];
        let session;
        let disposed = false;
        const consumer = { options, rooms, requested: new Set(rooms.map(keyOf)), accepted: new Set(),
            voiceAccepted: new Set(), voiceStartAccepted: new Set() };
        const facade = {
            get connected() { return !disposed && !!session?.client.connected && !session.closed; },
            async connect() {
                if (disposed) throw new Error('成员房间连接已取消');
                const key = JSON.stringify([options.appKey, options.account, options.clientProfile || 'seine48', options.deviceId || '']);
                session = sessions.get(key);
                if (!session) {
                    session = { key, consumers: new Set(), subscriptions: new Map(), voiceServers: new Map(),
                        closed: false, queue: Promise.resolve(), pruneTimer: null, pruneAttempt: 0 };
                    const current = session;
                    current.client = createClient({
                        appKey: options.appKey, account: options.account, token: options.token,
                        clientProfile: options.clientProfile, deviceId: options.deviceId,
                        onDisconnected: details => retire(current, true, details),
                        onDiagnostic: details => {
                            if (!current.closed) for (const item of current.consumers) item.options.onDiagnostic?.(details);
                        },
                        onError: error => {
                            for (const item of current.consumers) item.options.onError?.(error);
                        },
                        onMessage: message => {
                            if (current.closed) return;
                            const roomKey = keyOf(message);
                            for (const item of current.consumers) {
                                if (item.accepted.has(roomKey)) item.options.onMessage?.(message);
                            }
                        },
                        onCustomNotification: notification => {
                            if (current.closed) return;
                            for (const item of current.consumers) item.options.onCustomNotification?.(notification);
                        },
                        onVoiceEvent: event => {
                            if (current.closed) return;
                            const roomKey = keyOf(event);
                            for (const item of current.consumers) {
                                const systemEvent = event.source === 'system';
                                if (item.requested.has(roomKey) && (systemEvent
                                    ? item.voiceStartAccepted.has(roomKey) : item.accepted.has(roomKey))) {
                                    item.options.onVoiceEvent?.(event);
                                }
                            }
                        }
                    });
                    sessions.set(key, current);
                    current.ready = Promise.resolve().then(() => {
                        if (current.closed) throw new Error('成员房间连接已取消');
                        return current.client.connect();
                    }).catch(error => {
                        retire(current, true);
                        throw error;
                    });
                }
                const current = session;
                current.consumers.add(consumer);
                try {
                    await current.ready;
                    if (disposed || current.closed) throw new Error('成员房间连接已取消');
                    const enqueue = work => {
                        const pending = current.queue.catch(() => {}).then(work);
                        current.queue = pending;
                        return pending;
                    };
                    await enqueue(async () => {
                        if (disposed || current.closed) throw new Error('成员房间连接已取消');
                        await prune(current);
                    });
                    const failed = [];
                    const serverFailures = new Map();
                    if (options.voiceEvents) {
                        const uniqueServers = [...new Set(rooms.map(room => room.serverId))];
                        if (typeof current.client.subscribeVoiceServers === 'function' && uniqueServers.length > 1) {
                            for (const batch of chunkList(uniqueServers, SUBSCRIPTION_BATCH_SIZE)) {
                                if (disposed || current.closed) throw new Error('成员房间连接已取消');
                                try {
                                    await enqueue(async () => {
                                        if (disposed || current.closed) throw new Error('成员房间连接已取消');
                                        const missing = [];
                                        const already = [];
                                        for (const serverId of batch) {
                                            if (current.voiceServers.has(serverId)) already.push(serverId);
                                            else missing.push(serverId);
                                        }
                                        for (const serverId of already) {
                                            for (const room of rooms) {
                                                if (room.serverId === serverId) consumer.voiceStartAccepted.add(keyOf(room));
                                            }
                                        }
                                        if (!missing.length) return;
                                        const res = await current.client.subscribeVoiceServers(missing);
                                        if (current.closed) throw new Error('成员房间连接已取消');
                                        for (const item of res.accepted || []) {
                                            current.voiceServers.set(item.serverId, { visitor: item.visitor });
                                        }
                                        if (disposed) throw new Error('成员房间连接已取消');
                                        for (const item of res.accepted || []) {
                                            for (const room of rooms) {
                                                if (room.serverId === item.serverId) consumer.voiceStartAccepted.add(keyOf(room));
                                            }
                                        }
                                        for (const item of res.failed || []) {
                                            serverFailures.set(item.serverId, { message: item.message, code: item.code });
                                        }
                                        if (res.error) throw res.error;
                                    });
                                } catch (error) {
                                    if (disposed || current.closed) throw error;
                                    for (const serverId of batch) {
                                        if (!current.voiceServers.has(serverId) && !serverFailures.has(serverId)) {
                                            serverFailures.set(serverId, { message: error.message, code: error.code });
                                        }
                                    }
                                    if (![403, 404].includes(Number(error.code))) break;
                                }
                            }
                        } else {
                            for (const serverId of uniqueServers) {
                                try {
                                    await enqueue(async () => {
                                        if (disposed || current.closed) throw new Error('成员房间连接已取消');
                                        if (!current.voiceServers.has(serverId)) {
                                            const subscription = await current.client.subscribeVoiceServer(serverId);
                                            if (current.closed) throw new Error('成员房间连接已取消');
                                            current.voiceServers.set(serverId, subscription);
                                            if (disposed) throw new Error('成员房间连接已取消');
                                        }
                                        for (const room of rooms) {
                                            if (room.serverId === serverId) consumer.voiceStartAccepted.add(keyOf(room));
                                        }
                                    });
                                } catch (error) {
                                    if (disposed || current.closed) throw error;
                                    serverFailures.set(serverId, { message: error.message, code: error.code });
                                    if (![403, 404].includes(Number(error.code))) break;
                                }
                            }
                        }
                    }
                    if (typeof current.client.subscribeChannels === 'function' && rooms.length > 1) {
                        for (const batch of chunkList(rooms, SUBSCRIPTION_BATCH_SIZE)) {
                            if (disposed || current.closed) throw new Error('成员房间连接已取消');
                            try {
                                await enqueue(async () => {
                                    if (disposed || current.closed) throw new Error('成员房间连接已取消');
                                    const missing = [];
                                    const already = [];
                                    for (const room of batch) {
                                        if (current.subscriptions.has(keyOf(room))) already.push(room);
                                        else missing.push(room);
                                    }
                                    for (const room of already) consumer.accepted.add(keyOf(room));
                                    if (!missing.length) return;
                                    const res = await current.client.subscribeChannels(missing);
                                    if (current.closed) throw new Error('成员房间连接已断开');
                                    for (const item of res.accepted || []) {
                                        current.subscriptions.set(keyOf(item), { serverId: item.serverId, channelId: item.channelId, visitor: item.visitor });
                                    }
                                    if (disposed) throw new Error('成员房间连接已取消');
                                    for (const item of res.accepted || []) {
                                        consumer.accepted.add(keyOf(item));
                                    }
                                    for (const item of res.failed || []) {
                                        failed.push({ serverId: item.serverId, channelId: item.channelId, message: item.message });
                                    }
                                    if (!options.allowPartial && res.failed?.length) {
                                        const error = new Error(res.failed[0].message || '订阅成员房间被拒绝');
                                        error.code = res.failed[0].code;
                                        throw error;
                                    }
                                    if (res.error) throw res.error;
                                });
                            } catch (error) {
                                if (disposed || current.closed) throw error;
                                for (const room of batch) {
                                    const roomKey = keyOf(room);
                                    if (!consumer.accepted.has(roomKey) && !failed.some(item => keyOf(item) === roomKey)) {
                                        failed.push({ ...room, message: error.message });
                                    }
                                }
                                if (!options.allowPartial) throw error;
                                if (![403, 404].includes(Number(error.code))) break;
                            }
                        }
                    } else {
                        for (const room of rooms) {
                            if (disposed || current.closed) throw new Error('成员房间连接已取消');
                            const roomKey = keyOf(room);
                            try {
                                await enqueue(async () => {
                                    if (disposed || current.closed) throw new Error('成员房间连接已取消');
                                    if (!current.subscriptions.has(roomKey)) {
                                        const result = await current.client.subscribeChannel(room.serverId, room.channelId);
                                        if (current.closed) throw new Error('成员房间连接已断开');
                                        current.subscriptions.set(roomKey, { ...room, visitor: result.visitor });
                                    }
                                    consumer.accepted.add(roomKey);
                                });
                            } catch (error) {
                                failed.push({ ...room, message: error.message });
                                if (options.allowTextOnly && options.authorizeText && roomKey === keyOf(options)
                                    && [403, 404].includes(Number(error.code))) continue;
                                if (!options.allowPartial) throw error;
                                if (![403, 404].includes(Number(error.code))) break;
                            }
                        }
                    }
                    if (options.voiceEvents) {
                        for (const room of rooms) {
                            const roomKey = keyOf(room);
                            if (consumer.accepted.has(roomKey) && consumer.voiceStartAccepted.has(roomKey)) consumer.voiceAccepted.add(roomKey);
                        }
                    }
                    const result = { accepted: rooms.filter(room => consumer.accepted.has(keyOf(room))),
                        voiceAccepted: rooms.filter(room => consumer.voiceAccepted.has(keyOf(room))),
                        voiceStartAccepted: rooms.filter(room => consumer.voiceStartAccepted.has(keyOf(room))),
                        failed: rooms.filter(room => !consumer.accepted.has(keyOf(room))).map(room =>
                            failed.find(item => keyOf(item) === keyOf(room)) || { ...room, message: '等待重新订阅' }),
                        voiceFailed: options.voiceEvents ? rooms.filter(room => !consumer.voiceAccepted.has(keyOf(room))).map(room => ({
                            ...room, ...(serverFailures.get(room.serverId)
                                || failed.find(item => keyOf(item) === keyOf(room)) || { message: '等待重新订阅频道消息' })
                        })) : [] };
                    if (disposed || current.closed) throw new Error('成员房间连接已取消');
                    options.onConnected?.(result);
                    return result;
                } catch (error) {
                    facade.destroy();
                    throw error;
                }
            },
            async readHistory({ serverId = options.serverId, channelId = options.channelId, beginTime = 0, endTime, excludeMsgId, limit = 100 }) {
                const target = keyOf({ serverId, channelId });
                const active = session;
                const subscribed = () => facade.connected && session === active && consumer.accepted.has(target);
                if (!subscribed()) throw new Error('成员房间未订阅');
                const rows = await active.client.getHistoryMessages({
                    serverId, channelId, beginTime, endTime, excludeMsgId, reverse: false, limit
                });
                if (!subscribed() || !Array.isArray(rows) || rows.some(row => keyOf(row) !== target)) {
                    throw new Error('成员房间历史消息已失效');
                }
                return rows;
            },
            sendMessage(payload) {
                if (!facade.connected) throw new Error('成员房间连接已失效');
                if (options.authorizeText && keyOf(payload) === keyOf(options)
                    && (payload.type === 'text' || (payload.type === 'custom' && consumer.accepted.has(keyOf(payload))))) {
                    return options.authorizeText().then(() => {
                        if (!facade.connected) throw new Error('成员房间连接已失效');
                        return session.client.sendMessage(payload);
                    });
                }
                if (!consumer.accepted.has(keyOf(payload))) throw new Error('成员房间连接已失效');
                return session.client.sendMessage(payload);
            },
            destroy() {
                if (disposed) return;
                disposed = true;
                consumer.accepted.clear();
                consumer.voiceAccepted.clear();
                consumer.voiceStartAccepted.clear();
                if (!session) return;
                const current = session;
                current.consumers.delete(consumer);
                if (!current.consumers.size) { retire(current); return; }
                queuePrune(current);
            }
        };
        return facade;
    }
    return { create, close() { for (const session of sessions.values()) retire(session); } };
}

const shared = createMemberRoomTransport();
module.exports = { createMemberRoomTransport, createSharedMemberRoomClient: options => {
    const settings = require('./settings-service').readSettings();
    return shared.create({
        ...options,
        clientProfile: options.clientProfile || settings.p48ClientProfile || 'pocket48',
        deviceId: options.deviceId || settings.p48ClientDeviceId || ''
    });
}, closeMemberRoomTransport: shared.close };
