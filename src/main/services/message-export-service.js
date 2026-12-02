const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { safeFileName } = require('../../common/safe-file-name');

const JSONL_KEY_CACHE_MAX_FILES = 16;
const JSONL_KEY_CACHE_MAX_TOTAL_KEYS = 200_000;
const jsonlKeyCache = new Map();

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

async function loadExistingJsonlKeys(filePath, stamp) {
    if (!stamp) return new Set();
    const cached = jsonlKeyCache.get(filePath);
    if (cached?.stamp === stamp) {
        jsonlKeyCache.delete(filePath);
        jsonlKeyCache.set(filePath, cached);
        return cached.keys;
    }

    const keys = new Set();
    const lines = createInterface({ input: fs.createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            const record = JSON.parse(trimmed);
            if (record && record.key) keys.add(String(record.key));
        } catch (error) {
            console.warn(`[JSONL 跳过] 无法解析消息记录: ${filePath}`);
        }
    }

    return keys;
}

function fileEndsWithNewline(descriptor, size) {
    if (size === 0) return true;
    const lastByte = Buffer.alloc(1);
    fs.readSync(descriptor, lastByte, 0, 1, size - 1);
    return lastByte[0] === 10;
}

async function saveExportJsonl(baseDir, { memberName, fileName, entries } = {}, onAppend) {
    try {
        const safeMemberName = safeFileName(memberName, '未命名成员');
        const memberDir = path.join(baseDir, safeMemberName);

        if (!fs.existsSync(memberDir)) {
            fs.mkdirSync(memberDir, { recursive: true });
        }

        const safeJsonlFileName = safeFileName(fileName || 'yaya_export.jsonl', 'yaya_export.jsonl')
            .replace(/\.(?:html|jsonl|json)$/i, '') + '.jsonl';
        const filePath = path.join(memberDir, safeJsonlFileName);
        const incomingEntries = normalizeIncomingEntries(entries);
        const stamp = getJsonlFileStamp(fs.statSync(filePath, { throwIfNoEntry: false }));
        const existingKeys = await loadExistingJsonlKeys(filePath, stamp);
        const newKeys = new Set();
        const newEntries = [];

        for (const entry of incomingEntries) {
            if (existingKeys.has(entry.key) || newKeys.has(entry.key)) continue;
            newKeys.add(entry.key);
            newEntries.push(entry);
        }
        if (getJsonlFileStamp(fs.statSync(filePath, { throwIfNoEntry: false })) !== stamp) {
            throw new Error('消息归档已变化，请重试导出');
        }

        if (newEntries.length === 0) {
            if (stamp) setJsonlKeyCacheEntry(filePath, { stamp, keys: existingKeys });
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
                for (const key of newKeys) existingKeys.add(key);
                setJsonlKeyCacheEntry(filePath, { stamp: getJsonlFileStamp(source), keys: existingKeys });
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
        console.error('[导出失败]', error);
        return {
            success: false,
            msg: error.message
        };
    }
}

module.exports = { saveExportJsonl };
