'use strict';

function createRoomHistorySessionPool({ createClient, getToken, idleMs = 30_000, maxIdle = 8,
    setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    const entries = new Map();
    const senderIds = new WeakMap();
    const observed = new WeakSet();
    let nextSenderId = 0;

    function cancelled() {
        return Object.assign(new Error('抓取连接已取消，请重新抓取'), { code: 'ROOM_HISTORY_SESSION_CLOSED' });
    }

    function dispose(entry) {
        if (entry.closed) return;
        entry.closed = true;
        if (entries.get(entry.key) === entry) entries.delete(entry.key);
        if (entry.timer) clearTimer(entry.timer);
        entry.timer = null;
        try { entry.client?.destroy(); } catch {}
    }

    function closeSender(sender) {
        for (const entry of entries.values()) if (entry.sender === sender) dispose(entry);
    }

    function closeAll() {
        for (const entry of entries.values()) dispose(entry);
    }

    function current(entry) {
        return !entry.closed && !entry.sender.isDestroyed() && entry.token === getToken();
    }

    function release(entry) {
        entry.active--;
        if (!current(entry)) { dispose(entry); return; }
        if (entry.active) return;
        entry.timer = setTimer(() => dispose(entry), idleMs);
        entry.timer?.unref?.();
        const idle = [...entries.values()].filter(item => !item.active);
        while (idle.length > maxIdle) dispose(idle.shift());
    }

    async function run(sender, room, task) {
        if (!room.token || room.token !== getToken() || sender.isDestroyed()) throw cancelled();
        if (!observed.has(sender)) {
            observed.add(sender);
            sender.once?.('destroyed', () => closeSender(sender));
        }
        if (!senderIds.has(sender)) senderIds.set(sender, ++nextSenderId);
        const key = JSON.stringify([senderIds.get(sender), room.token, room.serverId, room.channelId]);
        let entry = entries.get(key);
        if (entry && (!current(entry) || (entry.readyDone && entry.client?.connected === false))) { dispose(entry); entry = null; }
        if (!entry) {
            entry = { key, sender, token: room.token, client: null, readyDone: false, active: 0, closed: false, timer: null, queue: Promise.resolve() };
            entries.set(key, entry);
            const created = entry;
            created.ready = Promise.resolve().then(async () => {
                if (!current(created)) throw cancelled();
                const client = await createClient(room);
                if (!current(created)) { client.destroy(); throw cancelled(); }
                created.client = client;
                const result = await client.connect();
                if (!current(created)) throw cancelled();
                if (!result?.accepted?.length) {
                    throw Object.assign(new Error('云信频道订阅失败'), { code: 'ROOM_HISTORY_SUBSCRIPTION_FAILED' });
                }
                created.readyDone = true;
                return client;
            }).catch(error => { dispose(created); throw error; });
        }
        if (entry.timer) clearTimer(entry.timer);
        entry.timer = null;
        entry.active++;
        const active = entry;
        const pending = active.queue.catch(() => {}).then(async () => {
            try {
                const client = await active.ready;
                if (!current(active)) throw cancelled();
                const result = await task(client, () => current(active));
                if (!current(active)) throw cancelled();
                return result;
            } catch (error) {
                dispose(active);
                throw error;
            } finally {
                release(active);
            }
        });
        active.queue = pending;
        return pending;
    }

    return { run, closeSender, closeAll };
}

module.exports = { createRoomHistorySessionPool };
