const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { safeFileName } = require('../../common/safe-file-name');

const JSONL_KEY_CACHE_MAX_FILES = 16;
const JSONL_KEY_CACHE_MAX_TOTAL_KEYS = 200_000;
const jsonlKeyCache = new Map();
const saveQueues = new Map();

function normalizeIncomingEntries(entries) {
    if (!Array.isArray(entries)) {
        return [];
    }

    return entries
        .filter((entry) => entry && entry.key)
        .map((entry) => ({
            ...entry,
            key: String(entry.key),
            sortTime: Number(entry.sortTime) || 0
        }));
}

function setJsonlKeyCacheEntry(filePath, entry) {
    jsonlKeyCache.delete(filePath);
    jsonlKeyCache.set(filePath, entry);
    let totalKeys = 0;
    for (const item of jsonlKeyCache.values()) {
        totalKeys += item.keys.size;
    }
    while (jsonlKeyCache.size > 1 && (jsonlKeyCache.size > JSONL_KEY_CACHE_MAX_FILES || totalKeys > JSONL_KEY_CACHE_MAX_TOTAL_KEYS)) {
        const oldestKey = jsonlKeyCache.keys().next().value;
        const oldestEntry = jsonlKeyCache.get(oldestKey);
        jsonlKeyCache.delete(oldestKey);
        totalKeys -= oldestEntry ? oldestEntry.keys.size : 0;
    }
}

function getJsonlFileStamp(stat) {
    return stat ? `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : '';
}

function legacySignature(record) {
    const user = String(record.sender?.userId || '');
    if (!user || !record.sortTime || !record.content) return '';
    const stable = value => {
        if (Array.isArray(value)) return value.map(stable);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.keys(value).sort().map(k => {
            let field = value[k];
            if (['giftInfo', 'replyInfo', 'giftReplyInfo'].includes(k) && typeof field === 'string') {
                try { field = JSON.parse(field); } catch {}
            }
            if (['url', 'emotionRemote'].includes(k) && typeof field === 'string') {
                field = field.replace(/^https?:\/\/(?:source3?|mp4)\.48\.cn\//i, '/');
            }
            return [k, stable(field)];
        }));
    };
    const body = stable(record.content);
    if (body.messageType === record.messageType) delete body.messageType;
    return createHash('sha256').update(JSON.stringify([user, Number(record.sortTime), record.messageType, body])).digest('hex');
}

function createArchiveIndex() {
    const keys = new Set(), ids = new Set(), legacy = new Map(), aliasKeys = new Map(), records = new Map();
    function aliases(record) {
        const prefix = String(record.channelId || '') + ':';
        const result = [];
        if (record.msgIdServer) result.push(prefix + 's:' + record.msgIdServer);
        if (record.msgIdClient) result.push(prefix + 'c:' + record.msgIdClient);
        return result;
    }
    function add(record) {
        keys.add(String(record.key));
        records.set(String(record.key), { key: String(record.key), channelId: record.channelId,
            msgIdServer: record.msgIdServer, msgIdClient: record.msgIdClient });
        const names = aliases(record);
        for (const id of names) {
            ids.add(id);
            aliasKeys.set(id, String(record.key));
        }
        if (!names.length && String(record.key).startsWith('msg_')) {
            const signature = legacySignature(record);
            if (signature) legacy.set(signature, record.key);
        }
    }
    return { keys, ids, legacy, aliasKeys, records, add, aliases };
}

async function loadExistingJsonlKeys(filePath, stamp) {
    if (!stamp) return createArchiveIndex();
    const cached = jsonlKeyCache.get(filePath);
    if (cached?.stamp === stamp) {
        jsonlKeyCache.delete(filePath);
        jsonlKeyCache.set(filePath, cached);
        return cached.index;
    }

    const index = createArchiveIndex();
    const lines = createInterface({ input: fs.createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            const record = JSON.parse(trimmed);
            if (record && record.key) index.add(record);
        } catch (error) {
            console.warn(`[JSONL 跳过] 无法解析消息记录: ${filePath}`);
        }
    }

    return index;
}

function fileEndsWithNewline(descriptor, size) {
    if (size === 0) return true;
    const lastByte = Buffer.alloc(1);
    fs.readSync(descriptor, lastByte, 0, 1, size - 1);
    return lastByte[0] === 10;
}

async function saveExportJsonlUnlocked(baseDir, { memberName, fileName, entries } = {}, onAppend) {
    let activeFilePath;
    try {
        const safeMemberName = safeFileName(memberName, '未命名成员');
        const memberDir = path.join(baseDir, safeMemberName);

        if (!fs.existsSync(memberDir)) {
            fs.mkdirSync(memberDir, { recursive: true });
        }

        const safeJsonlFileName = safeFileName(fileName || 'yaya_export.jsonl', 'yaya_export.jsonl')
            .replace(/\.(?:html|jsonl|json)$/i, '') + '.jsonl';
        const filePath = path.join(memberDir, safeJsonlFileName);
        activeFilePath = filePath;
        const incomingEntries = normalizeIncomingEntries(entries);
        const stamp = getJsonlFileStamp(fs.statSync(filePath, { throwIfNoEntry: false }));
        const index = await loadExistingJsonlKeys(filePath, stamp);
        const existingKeys = index.keys;
        const incoming = createArchiveIndex();
        const enrichments = new Map();
        const matchedLegacy = new Set();
        const newKeys = new Set();
        const newEntries = [];

        function mergeIds(key, entry) {
            const previous = index.records.get(key) || incoming.records.get(key);
            if (!previous) return;
            const identity = { ...previous, channelId: previous.channelId || entry.channelId };
            for (const field of ['msgIdServer', 'msgIdClient']) {
                if (identity[field] && entry[field] && String(identity[field]) !== String(entry[field])) {
                    throw new Error('消息 ID 对应关系冲突，已停止保存，请检查后重试');
                }
                if (entry[field]) identity[field] = String(entry[field]);
            }
            if (index.records.has(key)) {
                if (['channelId', 'msgIdServer', 'msgIdClient'].some(field => identity[field] !== previous[field])) enrichments.set(key, identity);
                index.add(identity);
            } else {
                Object.assign(newEntries.find(record => record.key === key), identity);
                incoming.add(identity);
            }
        }

        for (const entry of incomingEntries) {
            const aliases = index.aliases(entry);
            const matching = new Set(aliases.map(id => index.aliasKeys.get(id) || incoming.aliasKeys.get(id)).filter(Boolean));
            if (existingKeys.has(entry.key) || newKeys.has(entry.key)) matching.add(entry.key);
            if (matching.size > 1) throw new Error('归档中存在冲突的消息 ID，已停止保存，请检查后重试');
            if (matching.size) {
                mergeIds(matching.values().next().value, entry);
                continue;
            }
            if (aliases.length && (index.legacy.size || existingKeys.has(entry.legacyKey))) {
                const oldKey = existingKeys.has(entry.legacyKey) ? entry.legacyKey : index.legacy.get(legacySignature(entry));
                if (oldKey && !matchedLegacy.has(oldKey)) {
                    matchedLegacy.add(oldKey);
                    mergeIds(oldKey, entry);
                    continue;
                }
            }
            newKeys.add(entry.key);
            newEntries.push(entry);
            incoming.add(entry);
        }
        if (getJsonlFileStamp(fs.statSync(filePath, { throwIfNoEntry: false })) !== stamp) {
            throw new Error('消息归档已变化，请重试导出');
        }

        if (enrichments.size) {
            const original = fs.readFileSync(filePath, 'utf8');
            const updated = original.split('\n').map(line => {
                if (!line.trim()) return line;
                try {
                    const record = JSON.parse(line);
                    const identity = enrichments.get(String(record.key));
                    return identity ? JSON.stringify({ ...record, ...identity }) : line;
                } catch { return line; }
            }).join('\n');
            const appended = newEntries.map(entry => JSON.stringify(entry)).join('\n');
            const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
            try {
                fs.writeFileSync(tempPath, updated + (updated.endsWith('\n') ? '' : '\n') + (appended ? appended + '\n' : ''), { flag: 'wx' });
                if (getJsonlFileStamp(fs.statSync(filePath, { throwIfNoEntry: false })) !== stamp) throw new Error('消息归档已变化，请重试导出');
                fs.renameSync(tempPath, filePath);
            } finally {
                if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
            }
            jsonlKeyCache.delete(filePath);
            return { success: true, changed: true, path: filePath, addedCount: newEntries.length, totalCount: existingKeys.size + newKeys.size };
        }
        if (newEntries.length === 0) {
            if (stamp) setJsonlKeyCacheEntry(filePath, { stamp, keys: existingKeys, index });
            console.log(`[导出跳过] 没有新增消息: ${filePath}`);
            return {
                success: true,
                changed: false,
                path: filePath,
                addedCount: 0,
                totalCount: existingKeys.size
            };
        }

        const jsonlContent = newEntries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
        const totalCount = existingKeys.size + newKeys.size;
        const descriptor = fs.openSync(filePath, stamp ? 'a+' : 'ax+');
        let before;
        let after;
        let bytes;
        let closed = false;
        try {
            before = fs.fstatSync(descriptor);
            if (stamp && getJsonlFileStamp(before) !== stamp) throw new Error('消息归档已变化，请重试导出');
            const prefix = fileEndsWithNewline(descriptor, before.size) ? '' : '\n';
            bytes = Buffer.from(prefix + jsonlContent, 'utf8');
            fs.appendFileSync(descriptor, bytes);
            after = fs.fstatSync(descriptor);
            fs.closeSync(descriptor);
            closed = true;
            const source = fs.lstatSync(filePath, { throwIfNoEntry: false });
            if (source?.isFile() && source.dev === after.dev && source.ino === after.ino
                && source.size === after.size && after.size === before.size + bytes.length) {
                for (const entry of newEntries) index.add(entry);
                setJsonlKeyCacheEntry(filePath, { stamp: getJsonlFileStamp(source), keys: existingKeys, index });
                onAppend?.(filePath, before, source, bytes);
            }
        } finally {
            if (!closed) fs.closeSync(descriptor);
        }
        console.log(`[导出成功] ${filePath}`);
        return {
            success: true,
            changed: true,
            path: filePath,
            addedCount: newEntries.length,
            totalCount
        };
    } catch (error) {
        if (activeFilePath) jsonlKeyCache.delete(activeFilePath);
        console.error('[导出失败]', error);
        return {
            success: false,
            msg: error.message
        };
    }
}

function saveExportJsonl(baseDir, payload = {}, onAppend) {
    const memberName = safeFileName(payload.memberName, '未命名成员');
    const fileName = safeFileName(payload.fileName || 'yaya_export.jsonl', 'yaya_export.jsonl')
        .replace(/\.(?:html|jsonl|json)$/i, '') + '.jsonl';
    const key = path.resolve(baseDir, memberName, fileName);
    const pending = (saveQueues.get(key) || Promise.resolve()).catch(() => {}).then(() => saveExportJsonlUnlocked(baseDir, payload, onAppend));
    const tracked = pending.finally(() => {
        if (saveQueues.get(key) === tracked) saveQueues.delete(key);
    });
    saveQueues.set(key, tracked);
    return tracked;
}

module.exports = { saveExportJsonl };
