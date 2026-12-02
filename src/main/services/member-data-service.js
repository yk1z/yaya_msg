const { createDataSync } = require('../../renderer/data-sync');
const { mergeMessageRoomHistory } = require('../../common/message-room-filter');
const { reportIgnoredError } = require('../../common/error-utils');
const { getRuntimeCacheValue, setRuntimeCacheValues } = require('./settings-service');

const MEMBER_URL = 'https://data.gnz.hk/members.json';
const MEMBER_CACHE = 'yaya_member_data_cache_v1';
const ROOM_HISTORY = 'yaya_message_room_history_v1';
const CHECK_INTERVAL_MS = 30_000;

function memberRows(value) {
    if (Array.isArray(value)) return value.filter(Boolean);
    return [value?.roomId, value?.members, value?.retired].filter(Array.isArray).flat().filter(Boolean);
}

function createSharedMemberDirectory({ fetch, publish }) {
    const sync = createDataSync({ fetch, setTimeout, clearTimeout }, { automatic: false });
    let lastCheckedAt = -Infinity;
    let pending;

    sync.subscribe(MEMBER_URL, payload => {
        const cached = getRuntimeCacheValue(MEMBER_CACHE).value;
        const previous = cached?.data || cached;
        const changed = JSON.stringify(previous) !== JSON.stringify(payload);
        const roomHistory = getRuntimeCacheValue(ROOM_HISTORY).value || {};
        const merged = mergeMessageRoomHistory(roomHistory, [...memberRows(previous), ...memberRows(payload)]);
        const updates = {};
        if (changed) updates[MEMBER_CACHE] = { updatedAt: Date.now(), data: payload };
        if (JSON.stringify(roomHistory) !== JSON.stringify(merged)) updates[ROOM_HISTORY] = merged;
        if (Object.keys(updates).length) {
            try {
                setRuntimeCacheValues(updates);
            } catch (error) {
                reportIgnoredError(error, 'member-directory:cache');
            }
        }
        if (changed) publish(payload);
    }, { validate: payload => memberRows(payload).length > 0 });

    function load(force = false) {
        if (pending) return pending;
        const data = sync.peek(MEMBER_URL);
        const now = Date.now();
        if (!force && data && now >= lastCheckedAt && now - lastCheckedAt < CHECK_INTERVAL_MS) {
            return Promise.resolve(data);
        }
        lastCheckedAt = now;
        const task = data && !force
            ? sync.check({ force: true, fallbackToData: true }).then(() => sync.peek(MEMBER_URL))
            : sync.read(MEMBER_URL, { force: true });
        pending = task.finally(() => { pending = null; });
        return pending;
    }

    return { load };
}

module.exports = { createSharedMemberDirectory };
