'use strict';

const { createSharedMemberRoomClient } = require('./member-room-transport');
const pocketService = require('./pocket-service');
const settingsService = require('./settings-service');
const { generatePa } = require('../../common/pocket-pa-node.mjs');
const APP_KEY = '632feff1f4c838541ab75195d1ceb3fa';

function createRoomNotificationService({ prefix = 'room-notification', voiceEvents = false, mapMessage = message => message } = {}) {
    const states = new Map();
    const observed = new WeakSet();

    function isCurrent(state) {
        return states.get(state.sender.id) === state && !state.sender.isDestroyed()
            && !!state.token && settingsService.getToken() === state.token;
    }

    function emit(state, channel, payload) {
        if (isCurrent(state)) state.sender.send(channel, { requestId: state.requestId, ...payload });
    }

    function stop(senderId, requestId) {
        const state = states.get(senderId);
        if (!state || (requestId && requestId !== state.requestId)) return false;
        states.delete(senderId);
        clearTimeout(state.timer);
        state.client?.destroy();
        return true;
    }

    function retry(state, delay) {
        clearTimeout(state.timer);
        if (!isCurrent(state)) { stop(state.sender.id, state.requestId); return; }
        state.timer = setTimeout(() => { void connect(state); }, delay);
        state.timer.unref?.();
    }

    async function recover(state, client, rooms) {
        const current = () => isCurrent(state) && state.client === client && client.connected;
        const end = Date.now();
        let index = 0;
        async function worker() {
            while (current() && index < rooms.length) {
                const room = rooms[index++];
                const key = room.serverId + ':' + room.channelId;
                const since = state.since.get(key) || 0;
                const limit = since ? 100 : 10;
                const progress = state.recovery.get(key) || { endTime: end, end, visited: new Set() };
                state.recovery.set(key, progress);
                try {
                    const messages = [];
                    let { endTime, excludeMsgId } = progress;
                    const visited = new Set();
                    let complete = false;
                    while (current() && messages.length < 1000) {
                        const rows = await client.readHistory({
                            ...room, beginTime: Math.max(0, since - 1), endTime, excludeMsgId, limit
                        });
                        if (!current()) return;
                        messages.push(...rows);
                        const last = rows.at(-1);
                        if (!since || rows.length < limit || last.time < since) {
                            complete = true;
                            break;
                        }
                        const cursor = last.time + ':' + last.msgIdServer;
                        if (!last.msgIdServer || !(last.time > 0 && last.time <= endTime)
                            || visited.has(cursor) || progress.visited.has(cursor)) {
                            throw new Error('云信历史游标未前进');
                        }
                        visited.add(cursor);
                        endTime = last.time;
                        excludeMsgId = last.msgIdServer;
                    }
                    if (!current()) return;
                    if (messages.length) emit(state, 'room-notification-message', { messages, since });
                    if (!complete) {
                        progress.endTime = endTime;
                        progress.excludeMsgId = excludeMsgId;
                        for (const cursor of visited) progress.visited.add(cursor);
                        rooms.push(room);
                        continue;
                    }
                    state.recovery.delete(key);
                    state.recovered.add(key);
                    if (since) state.since.set(key, progress.end);
                } catch {
                    if (!current()) return;
                }
            }
        }
        await Promise.all(Array.from({ length: Math.min(2, rooms.length) }, worker));
    }

    async function connect(state) {
        if (!isCurrent(state)) { stop(state.sender.id, state.requestId); return; }
        if (state.client?.connected && state.complete && (!state.recover || state.recovered.size === state.rooms.length)) { state.attempt = 0; retry(state, 60000); return; }
        try {
            if (!state.client?.connected) {
                emit(state, `${prefix}-status`, { status: 'connecting', accepted: [], startAccepted: [] });
                state.client?.destroy();
                state.client = null;
                if (!isCurrent(state)) return;
                const forceRefresh = Boolean(state.refreshCredentials || state.attempt > 0);
                const credentials = await pocketService.invoke('get-nim-login-info', {
                    token: state.token,
                    pa: generatePa() || '',
                    ...(forceRefresh ? { forceRefresh: true } : {})
                });
                if (!isCurrent(state)) return;
                if (!credentials?.success) throw new Error(credentials?.msg || '获取云信登录凭证失败');
                const client = createSharedMemberRoomClient({
                    appKey: APP_KEY, account: String(credentials.account || credentials.accid || ''), token: credentials.token,
                    rooms: state.rooms, allowPartial: true, voiceEvents,
                    onMessage: message => {
                        if (voiceEvents || !isCurrent(state)) return;
                        const mapped = mapMessage(message);
                        if (mapped) emit(state, `${prefix}-message`, { message: mapped });
                    },
                    onVoiceEvent: event => { if (voiceEvents) emit(state, `${prefix}-event`, { event }); },
                    onDisconnected() {
                        if (state.client !== client) return;
                        for (const key of state.recovered) {
                            if (state.since.has(key)) state.since.set(key, Math.max(state.since.get(key), Date.now() - 30000));
                        }
                        state.refreshCredentials = true;
                        pocketService.invalidateNimLoginInfoCache?.({ token: state.token });
                        emit(state, `${prefix}-status`, { status: 'disconnected', accepted: [], startAccepted: [] });
                        retry(state, [3000, 10000, 30000, 60000][Math.min(state.attempt++, 3)]);
                    }
                });
                state.recovery.clear();
                state.recovered.clear();
                state.client = client;
            }
            const client = state.client;
            const result = await client.connect();
            if (!isCurrent(state)) { client.destroy(); return; }
            const accepted = voiceEvents ? result.voiceAccepted : result.accepted;
            state.complete = accepted.length === state.rooms.length;
            state.attempt = 0;
            state.refreshCredentials = false;
            emit(state, `${prefix}-status`, {
                status: 'connected', accepted,
                startAccepted: voiceEvents ? (result.voiceStartAccepted || []) : [],
                failed: voiceEvents ? (result.voiceFailed || result.failed) : result.failed
            });
            if (state.recover) {
                await recover(state, client, accepted.filter(room => !state.recovered.has(room.serverId + ':' + room.channelId)));
                if (!isCurrent(state) || state.client !== client || !client.connected) return;
            }
            retry(state, 60000);
        } catch (_) {
            if (!isCurrent(state)) return;
            state.refreshCredentials = true;
            pocketService.invalidateNimLoginInfoCache?.({ token: state.token });
            state.client?.destroy();
            state.client = null;
            emit(state, `${prefix}-status`, { status: 'disconnected', accepted: [], startAccepted: [] });
            retry(state, [3000, 10000, 30000, 60000][Math.min(state.attempt++, 3)]);
        }
    }

    function configure(sender, payload = {}) {
        const requestId = String(payload.requestId || '');
        if (!/^[a-zA-Z0-9_-]{1,96}$/.test(requestId)) throw new Error('无效的消息提醒连接 ID');
        if (!Array.isArray(payload.rooms) || payload.rooms.length > 5000) throw new Error('无效的消息提醒房间列表');
        const rooms = [...new Map(payload.rooms.map(room => {
            const serverId = String(room.serverId || '');
            const channelId = String(room.channelId || '');
            if (!/^\d{1,32}$/.test(serverId) || !/^\d{1,32}$/.test(channelId)) throw new Error('无效的消息提醒房间 ID');
            return [`${serverId}:${channelId}`, { serverId, channelId }];
        })).values()];
        stop(sender.id);
        if (!rooms.length) return { success: true };
        const token = settingsService.getToken();
        if (!token) throw new Error('请先登录口袋48账号');
        const state = { sender, requestId, token, rooms, timer: null, client: null, attempt: 0 };
        state.recover = prefix === 'room-notification' && payload.history === true;
        state.recovery = new Map();
        state.recovered = new Set();
        state.since = new Map(payload.rooms.filter(room => Number.isSafeInteger(room.since) && room.since > 0)
            .map(room => [room.serverId + ':' + room.channelId, room.since]));
        states.set(sender.id, state);
        if (!observed.has(sender)) {
            observed.add(sender);
            sender.once('destroyed', () => stop(sender.id));
        }
        void connect(state);
        return { success: true };
    }

    function closeAll() { for (const id of states.keys()) stop(id); }
    return { configure, stop, closeAll };
}
module.exports = { ...createRoomNotificationService(), createRoomNotificationService };
