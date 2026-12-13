'use strict';

const { randomUUID } = require('node:crypto');
const { normalizeOutgoingText } = require('../../common/member-room-message');

const validId = value => typeof value === 'string' && /^[1-9]\d{0,31}$/.test(value);
const minute = 60000;
const minIntervalSeconds = 3;

function nextTime(task, now) {
    if (task.mode === 'once') return 0;
    if (task.mode === 'interval') {
        const step = task.seconds * 1000;
        return task.next + (Math.floor((now - task.next) / step) + 1) * step;
    }
    const date = new Date(now);
    date.setHours(...task.time.split(':').map(Number), 0, 0);
    if (date.getTime() <= now) date.setDate(date.getDate() + 1);
    return date.getTime();
}

function createTask(input, now) {
    const { serverId, channelId, memberId, roomType, mode, time, seconds } = input;
    if (![serverId, channelId, memberId].every(validId) || !['big', 'small'].includes(roomType)) {
        throw new Error('请先打开已关注的成员房间');
    }
    const text = normalizeOutgoingText(input.text);
    const task = { id: randomUUID(), serverId, channelId, memberId, roomType, mode, text,
        name: String(input.name || memberId).slice(0, 80), next: now, paused: false, result: '' };
    if (mode === 'once') {
        if (!Number.isSafeInteger(input.next) || input.next <= now || !Number.isFinite(new Date(input.next).getTime())) {
            throw new Error('请选择将来的发送时间');
        }
        task.next = input.next;
    } else if (mode === 'daily' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        task.time = time;
        task.next = nextTime(task, now);
    } else if (mode === 'interval' && Number.isInteger(seconds) && seconds >= minIntervalSeconds && seconds <= 604800) {
        task.seconds = seconds;
        task.next = now + seconds * 1000;
    } else {
        throw new Error('请检查发送时间或间隔（' + minIntervalSeconds + '–604800 秒）');
    }
    return task;
}

function createRoomSchedule({ settings, identify, followed, send, read, write, changed, clock = Date.now }) {
    let session = null;
    let timer = null;
    let generation = 0;
    let running = false;
    let stopped = false;
    let earliest = 0;
    const pending = new Map();
    const current = s => !stopped && session === s && s.token === settings.getToken();
    const active = t => !t.paused && t.next > 0;
    const key = (uid, member) => uid + ':' + member;
    const blocked = (s, task) => pending.has(key(s.uid, task.memberId));
    const snapshot = s => ({ scope: s.scope, tasks: s.tasks.map(task => ({ ...task, sending: task === s.sending })) });

    function detach() {
        generation++;
        session = null;
        clearTimeout(timer);
    }

    function arm() {
        clearTimeout(timer);
        if (running || !session || !current(session)) return;
        const due = Math.min(...session.tasks.filter(t => active(t) && !blocked(session, t)).map(t => t.next));
        if (Number.isFinite(due)) {
            timer = setTimeout(run, Math.min(2147483647, Math.max(0, Math.max(due, earliest) - clock())));
            timer.unref?.();
        }
    }

    function save(s) {
        try {
            write(s.uid, s.tasks);
        } catch {
            detach();
            throw new Error('无法保存任务，已停止自动发送');
        }
        arm();
        changed();
    }

    function skipMissed(task, now) {
        if (!task.next || task.next > now) return;
        task.next = nextTime(task, now);
        task.result = '已错过，未补发';
    }

    async function sync(uid) {
        const token = settings.getToken();
        if (!token || !validId(uid) || stopped) throw new Error('请先登录口袋48');
        if (session && current(session) && session.uid === uid) return session;
        const revision = generation;
        if (await identify(token) !== uid || revision !== generation || settings.getToken() !== token || stopped) {
            throw new Error('登录状态已变化，请重新打开');
        }
        if (session?.uid === uid && current(session)) return session;
        const tasks = read(uid);
        const s = { token, uid, scope: randomUUID(), tasks, sending: null, relations: 0 };
        const now = clock();
        for (const task of tasks) {
            if (task.result === '发送中') task.result = '上次发送结果未知，未重发';
            if (task.mode === 'interval' && task.seconds < minIntervalSeconds) {
                task.seconds = minIntervalSeconds;
                task.next = now + minIntervalSeconds * 1000;
            }
            if (!task.paused) skipMissed(task, now);
        }
        session = s;
        if (tasks.length) {
            save(s);
            void followed(token).then(ids => {
                if (current(s)) prune(uid, id => ids.has(id));
            }).catch(() => {});
        }
        return s;
    }

    function prune(uid, keep) {
        const s = session?.uid === uid ? session : null;
        const list = s ? s.tasks : read(uid);
        const remaining = list.filter(t => keep(t.memberId));
        if (remaining.length === list.length) return;
        if (s) {
            s.tasks = remaining;
            save(s);
        } else write(uid, remaining);
    }

    async function run() {
        const s = session;
        if (!s || running || !current(s)) return;
        const now = clock();
        const task = s.tasks.filter(t => active(t) && !blocked(s, t) && t.next <= now).sort((a, b) => a.next - b.next)[0];
        if (!task || now < earliest) return arm();
        running = true;
        const due = task.next;
        const valid = () => current(s) && s.tasks.includes(task) && !blocked(s, task) && clock() - due < minute;
        let checking = true;
        try {
            if (now - due >= (task.mode === 'interval' ? Math.min(minute, task.seconds * 1000) : minute)) {
                skipMissed(task, now);
                return;
            }
            s.sending = task;
            task.next = nextTime(task, now);
            task.result = '发送中';
            save(s);
            const ids = await followed(s.token);
            if (!valid()) return;
            if (!ids.has(task.memberId)) {
                prune(s.uid, id => id !== task.memberId);
                return;
            }
            checking = false;
            const receipt = await send(task, s.token, s.uid, valid);
            if (!receipt?.success) throw new Error();
            task.result = '已发送';
        } catch {
            task.result = checking ? '未能确认关注，已跳过' : '发送未确认，未重发';
            if (!checking && task.next) task.paused = true;
        } finally {
            running = false;
            earliest = clock() + 1500;
            s.sending = null;
            if (current(s) && s.tasks.includes(task)) {
                if (task.result === '发送中') task.result = '已跳过';
                if (task.mode === 'interval' && task.next <= clock()) task.next = nextTime(task, clock());
                try { save(s); } catch { changed(); }
            }
            arm();
        }
    }

    async function command(input = {}) {
        const { action, uid, scope, id } = input;
        if (action === 'detach') {
            detach();
            return { tasks: [] };
        }
        if (action === 'restore' && !session && validId(uid) && !read(uid).length) return { empty: true };
        if (action === 'sync' || action === 'restore') return snapshot(await sync(uid));
        const s = session;
        if (!s || !current(s) || s.scope !== scope || s.uid !== uid) throw new Error('账号已变化，请重新打开');
        if (action === 'list') return snapshot(s);
        if (action === 'add') {
            const task = createTask(input, clock());
            const revision = s.relations;
            const ids = await followed(s.token);
            if (!current(s) || revision !== s.relations || blocked(s, task) || !ids.has(task.memberId)) {
                throw new Error('账号或关注状态已变化，请重新打开');
            }
            if (task.next <= clock()) throw new Error('已超过发送时间，请重新选择');
            if (s.tasks.length >= 100) throw new Error('最多保留 100 项任务，请先删除旧任务');
            if (s.tasks.some(t => t.next && t.channelId === task.channelId && t.serverId === task.serverId
                && t.mode === task.mode && t.text === task.text && t.time === task.time && t.seconds === task.seconds
                && (t.mode !== 'once' || t.next === task.next))) throw new Error('相同任务已存在');
            s.tasks.push(task);
        } else {
            const task = s.tasks.find(t => t.id === id);
            if (!task || s.sending === task) throw new Error('任务已变化或正在发送');
            if (action === 'remove') s.tasks = s.tasks.filter(t => t !== task);
            else if (action === 'pause' && task.next) task.paused = true;
            else if (action === 'resume' && task.paused) {
                skipMissed(task, clock());
                task.paused = false;
            } else throw new Error('操作无效');
        }
        save(s);
        return snapshot(s);
    }

    async function unfollow(token, member, action) {
        const s = session;
        if (!validId(member) || !token) return action();
        if (!s || s.token !== token) {
            const result = await action();
            if (result?.success && session?.token === token) {
                session.relations++;
                prune(session.uid, id => id !== member);
            }
            return result;
        }
        const k = key(s.uid, member);
        pending.set(k, (pending.get(k) || 0) + 1);
        s.relations++;
        try {
            const result = await action();
            if (result?.success) {
                if (session?.uid === s.uid) session.relations++;
                prune(s.uid, id => id !== member);
            }
            return result;
        } finally {
            if (pending.get(k) === 1) pending.delete(k);
            else pending.set(k, pending.get(k) - 1);
            arm();
        }
    }

    const unsubscribe = settings.onAuthChange(() => {
        if (!session || !current(session)) detach();
    });
    return {
        command, unfollow,
        reconcile(token, ids) {
            if (session && current(session) && session.token === token) prune(session.uid, id => ids.has(id));
        },
        close() { stopped = true; detach(); unsubscribe(); }
    };
}

function desktopRoomSchedule({ settings, room, changed, directory }) {
    const fs = require('node:fs');
    const path = require('node:path');
    const file = uid => path.join(directory, 'room-schedules', uid + '.json');
    return createRoomSchedule({
        settings, changed, identify: room.identifyScheduleAccount,
        followed: room.getScheduleFollowedIds, send: room.sendScheduledRoomMessage,
        read(uid) {
            const target = file(uid);
            if (!fs.existsSync(target)) return [];
            const tasks = JSON.parse(fs.readFileSync(target, 'utf8'));
            if (!Array.isArray(tasks)) throw new Error('任务文件格式错误');
            return tasks;
        },
        write(uid, tasks) {
            const target = file(uid);
            const temporary = target + '.tmp';
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(temporary, JSON.stringify(tasks), { mode: 0o600 });
            fs.renameSync(temporary, target);
        }
    });
}

module.exports = { createRoomSchedule, desktopRoomSchedule };
