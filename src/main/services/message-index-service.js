const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { ensureStoragePaths: ensureDefaultStoragePaths } = require('../../common/storage-paths');
const { reportIgnoredError } = require('../../common/error-utils');
const { normalizeMessageRoomIds, getMessageRoomMetadata } = require('../../common/message-room-filter');
const { resolveGiftPrice, messageContext, isScoringGift, normalizeGiftInfo } = require('../../common/gift-pricing');

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;
const QUERY_COUNT_CACHE_MAX_ENTRIES = 32;
const MAX_ARCHIVE_HASH_STATES = 64;
const MESSAGE_INDEX_SCHEMA_VERSION = 5;
let database = null;
let hasTrigramSearch = false;
let syncPromise = null;
let hasCompletedFullSync = false;
let messageDirectoryWatcher = null;
let messageWatcherTimer = null;
let messageWatcherDirty = false;
let messageWatcherSyncing = false;
let messageWatcherListener = null;
let configuredStoragePaths = null;
let cachedSummary = null;
const cachedQueryCounts = new Map();
const archiveHashStates = new Map();
const deferredArchives = new Set();
const deferredReadErrors = new Set(['EBUSY', 'EAGAIN', 'EACCES', 'EPERM', 'EIO', 'EMFILE', 'ENFILE']);

function invalidateMessageIndexSummary() {
    cachedSummary = null;
    cachedQueryCounts.clear();
}

function configureMessageIndexStorage(paths) {
    if (database || messageDirectoryWatcher) throw new Error('消息索引已启动，不能更改存储位置');
    if (!paths || !path.isAbsolute(paths.htmlDir || '') || !path.isAbsolute(paths.messageIndexFile || '')) {
        throw new Error('无效的消息索引存储位置');
    }
    configuredStoragePaths = { ...paths };
}

function ensureStoragePaths() {
    return configuredStoragePaths || ensureDefaultStoragePaths();
}

function hasCurrentMessageSchema(db) {
    const columns = db.prepare('PRAGMA table_info(messages)').all();
    if (!columns.length) return true;
    const columnNames = new Set(columns.map(column => String(column.name || '')));
    const idColumn = columns.find(column => column.name === 'id');
    return String(idColumn?.type || '').toUpperCase() === 'INTEGER'
        && ['file_id', 'record_offset', 'record_length',
            'gift_id', 'gift_name', 'gift_count', 'gift_unit_cost', 'reply_target_name']
            .every(name => columnNames.has(name))
        && !columnNames.has('record_json');
}

function initializeDatabase(db) {
    db.exec('PRAGMA busy_timeout = 5000');
    if (!hasCurrentMessageSchema(db)) {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        db.exec('PRAGMA journal_mode = DELETE');
        db.exec(`
            DROP TABLE IF EXISTS message_trigrams;
            DROP TABLE IF EXISTS messages;
            DROP TABLE IF EXISTS message_files;
        `);
        db.exec('VACUUM');
    }

    invalidateMessageIndexSummary();
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -16384;
        CREATE TABLE IF NOT EXISTS message_files (
            file_id INTEGER PRIMARY KEY,
            path TEXT NOT NULL UNIQUE,
            size INTEGER NOT NULL,
            mtime_ms REAL NOT NULL,
            indexed_size INTEGER NOT NULL,
            message_count INTEGER NOT NULL DEFAULT 0,
            file_stamp TEXT NOT NULL DEFAULT '',
            indexed_hash TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY,
            file_id INTEGER NOT NULL,
            member_name TEXT NOT NULL,
            message_key TEXT NOT NULL,
            sort_time INTEGER NOT NULL,
            message_type TEXT NOT NULL,
            sender_name TEXT NOT NULL,
            user_id TEXT NOT NULL,
            search_text TEXT NOT NULL,
            has_image INTEGER NOT NULL DEFAULT 0,
            has_video INTEGER NOT NULL DEFAULT 0,
            has_audio INTEGER NOT NULL DEFAULT 0,
            is_reply INTEGER NOT NULL DEFAULT 0,
            is_live INTEGER NOT NULL DEFAULT 0,
            gift_id TEXT NOT NULL DEFAULT '',
            gift_name TEXT NOT NULL DEFAULT '',
            gift_count REAL NOT NULL DEFAULT 0,
            gift_unit_cost REAL NOT NULL DEFAULT 0,
            reply_target_name TEXT NOT NULL DEFAULT '',
            record_offset INTEGER NOT NULL,
            record_length INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_file_key ON messages(file_id, message_key);
        CREATE INDEX IF NOT EXISTS idx_messages_file_time ON messages(file_id, sort_time, id);
        CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(sort_time, id);
        CREATE INDEX IF NOT EXISTS idx_messages_member_time ON messages(member_name, sort_time, id);
        CREATE INDEX IF NOT EXISTS idx_messages_type_time ON messages(message_type, sort_time, id);
        CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_name, user_id);
        PRAGMA user_version = ${MESSAGE_INDEX_SCHEMA_VERSION};
    `);
    const fileColumns = new Set(db.prepare('PRAGMA table_info(message_files)').all().map(column => column.name));
    if (!fileColumns.has('file_stamp')) db.exec("ALTER TABLE message_files ADD COLUMN file_stamp TEXT NOT NULL DEFAULT ''");
    if (!fileColumns.has('indexed_hash')) db.exec("ALTER TABLE message_files ADD COLUMN indexed_hash TEXT NOT NULL DEFAULT ''");
    const columns = new Set(db.prepare('PRAGMA table_info(messages)').all().map(column => column.name));
    if (!columns.has('room_type') || !columns.has('channel_id')) {
        db.exec('BEGIN IMMEDIATE');
        try {
            if (!columns.has('room_type')) db.exec("ALTER TABLE messages ADD COLUMN room_type TEXT NOT NULL DEFAULT ''");
            if (!columns.has('channel_id')) db.exec("ALTER TABLE messages ADD COLUMN channel_id TEXT NOT NULL DEFAULT ''");
            db.exec('UPDATE message_files SET indexed_size = 0');
            db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_messages_room_time ON messages(room_type, sort_time, id)');
    return initializeTrigramIndex(db);
}

function initializeTrigramIndex(db) {
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'message_trigrams'");
    if (exists.get()) return true;

    try {
        db.exec('BEGIN IMMEDIATE');
        if (exists.get()) {
            db.exec('COMMIT');
            return true;
        }
        db.exec(`
            CREATE VIRTUAL TABLE message_trigrams USING fts5(
                search_text, content='messages', content_rowid='id', tokenize='trigram'
            );
            CREATE TRIGGER message_trigrams_insert AFTER INSERT ON messages BEGIN
                INSERT INTO message_trigrams(rowid, search_text) VALUES (new.id, new.search_text);
            END;
            CREATE TRIGGER message_trigrams_delete AFTER DELETE ON messages BEGIN
                INSERT INTO message_trigrams(message_trigrams, rowid, search_text)
                    VALUES ('delete', old.id, old.search_text);
            END;
            CREATE TRIGGER message_trigrams_update AFTER UPDATE OF id, search_text ON messages
            WHEN old.id IS NOT new.id OR old.search_text IS NOT new.search_text BEGIN
                INSERT INTO message_trigrams(message_trigrams, rowid, search_text)
                    VALUES ('delete', old.id, old.search_text);
                INSERT INTO message_trigrams(rowid, search_text) VALUES (new.id, new.search_text);
            END;
            INSERT INTO message_trigrams(message_trigrams) VALUES ('rebuild');
        `);
        db.exec('COMMIT');
        return true;
    } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        console.warn('无法建立消息文本索引，将使用普通检索:', error.message);
        return false;
    }
}

function getDatabase() {
    if (database) return database;

    const { messageIndexFile } = ensureStoragePaths();
    const db = new DatabaseSync(messageIndexFile);
    try {
        hasTrigramSearch = initializeDatabase(db);
        database = db;
        return database;
    } catch (error) {
        db.close();
        throw error;
    }
}

async function listJsonlFiles(rootDir) {
    const files = [];

    async function visit(dirPath) {
        const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(dirPath, entry.name);
            if (entry.isDirectory()) {
                await visit(fullPath);
            } else if (entry.isFile() && /\.jsonl$/i.test(entry.name)) {
                files.push(fullPath);
            }
        }
    }

    if (fs.existsSync(rootDir)) await visit(rootDir);
    files.sort((left, right) => left.localeCompare(right));
    return files;
}

function getRecordMessageType(record) {
    const content = record?.content && typeof record.content === 'object' ? record.content : {};
    return String(record?.messageType || record?.msgType || content.messageType || 'TEXT').toUpperCase();
}

function getRecordSearchText(record) {
    const sender = record?.sender && typeof record.sender === 'object' ? record.sender : {};
    let contentText = '';
    try {
        contentText = JSON.stringify(record?.content ?? record?.text ?? '');
    } catch (error) {
        contentText = String(record?.text || '');
    }
    return `${sender.name || record?.senderName || ''} ${contentText}`.toLowerCase();
}

function normalizeRecordForIndex(record, sourcePath, recordOffset, recordLength) {
    if (!record || typeof record !== 'object' || !record.key) return null;

    const sender = getIndexedSender(record);
    const content = getIndexedContent(record);
    const giftInfo = content.giftInfo && typeof content.giftInfo === 'object'
        ? content.giftInfo
        : content;
    const messageType = getRecordMessageType(record);
    const memberName = path.basename(path.dirname(sourcePath)) || '未命名成员';
    const messageKey = String(record.key);
    const explicitGiftCost = resolveGiftPrice(giftInfo).unitCost;

    return {
        memberName,
        ...getMessageRoomMetadata(record, sourcePath),
        messageKey,
        sortTime: Number(record.sortTime || record.msgTime || 0),
        messageType,
        senderName: sender.name,
        userId: sender.userId,
        searchText: getRecordSearchText(record),
        hasImage: messageType === 'IMAGE' ? 1 : 0,
        hasVideo: messageType === 'VIDEO' || messageType === 'FLIPCARD_VIDEO' ? 1 : 0,
        hasAudio: ['AUDIO', 'AUDIO_REPLY', 'AUDIO_GIFT_REPLY', 'FLIPCARD_AUDIO'].includes(messageType) ? 1 : 0,
        isReply: messageType.startsWith('FLIPCARD') ? 1 : 0,
        isLive: ['LIVEPUSH', 'SHARE_LIVE'].includes(messageType) ? 1 : 0,
        giftId: String(giftInfo.giftId || giftInfo.id || ''),
        giftName: String(giftInfo.giftName || giftInfo.name || ''),
        giftCount: Number(giftInfo.giftNum || giftInfo.num || giftInfo.count || 0) || 0,
        giftUnitCost: isScoringGift(giftInfo) ? -3 : explicitGiftCost === null ? -1 : explicitGiftCost === 0 ? -2 : explicitGiftCost,
        replyTargetName: getReplyTargetName(record),
        recordOffset: Number(recordOffset) || 0,
        recordLength: Number(recordLength) || 0
    };
}

function parseJsonlBuffer(buffer, baseOffset = 0) {
    const entries = [];
    let lineStart = 0;
    let indexedLength = 0;

    function parseLine(lineEnd, nextLineStart, isTrailingLine = false) {
        let contentEnd = lineEnd;
        if (contentEnd > lineStart && buffer[contentEnd - 1] === 13) contentEnd -= 1;
        const recordLength = Math.max(0, contentEnd - lineStart);
        const text = buffer.subarray(lineStart, contentEnd).toString('utf8').trim();
        if (!text) {
            indexedLength = nextLineStart;
            return;
        }

        try {
            entries.push({
                record: JSON.parse(text),
                recordOffset: baseOffset + lineStart,
                recordLength
            });
            indexedLength = nextLineStart;
        } catch (error) {
            reportIgnoredError(error, 'src/main/services/message-index-service.js');
            if (!isTrailingLine) indexedLength = nextLineStart;
        }
    }

    for (let index = 0; index < buffer.length; index += 1) {
        if (buffer[index] !== 10) continue;
        parseLine(index, index + 1);
        lineStart = index + 1;
    }
    if (lineStart < buffer.length) {
        parseLine(buffer.length, buffer.length, true);
    } else {
        indexedLength = buffer.length;
    }

    return { entries, indexedLength };
}

async function readFileRange(handle, start, end) {
    const length = Math.max(0, end - start);
    if (!length) return Buffer.alloc(0);

    const buffer = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
        const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, start + totalRead);
        if (!bytesRead) break;
        totalRead += bytesRead;
    }
    return buffer.subarray(0, totalRead);
}

function getFileStamp(stat) {
    return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.ctimeMs}`;
}

function isSameFileSnapshot(first, second) {
    return first && second?.isFile() && first.size === second.size && first.mtimeMs === second.mtimeMs
        && getFileStamp(first) === getFileStamp(second);
}

function rememberArchiveHash(filePath, stat, changes) {
    archiveHashStates.delete(filePath);
    if (changes.indexedSize !== stat.size) return;
    archiveHashStates.set(filePath, { stat, hash: changes.hash, digest: changes.indexedHash, lastByte: changes.lastByte });
    if (archiveHashStates.size > MAX_ARCHIVE_HASH_STATES) archiveHashStates.delete(archiveHashStates.keys().next().value);
}

function noteArchiveAppend(filePath, before, after, bytes) {
    const state = archiveHashStates.get(filePath);
    if (!state) return;
    if (!isSameFileSnapshot(state.appendEnd || state.stat, before)) {
        archiveHashStates.delete(filePath);
        return;
    }
    state.appendHash ??= createHash('sha256');
    state.appendHash.update(bytes);
    state.appendEnd = after;
}

async function readIndexChanges(filePath, stat, previous) {
    const handle = await fs.promises.open(filePath, 'r');
    try {
        if (!isSameFileSnapshot(stat, await handle.stat())) return null;
        let hash = createHash('sha256');
        let startOffset = 0;
        let lastIndexedByte;
        let buffer;
        const previousOffset = Number(previous?.indexed_size) || 0;
        const state = archiveHashStates.get(filePath);
        if (state?.appendEnd && previous?.indexed_hash === state.digest && previousOffset === state.stat.size
            && previous.size === state.stat.size && previous.mtime_ms === state.stat.mtimeMs
            && previous.file_stamp === getFileStamp(state.stat) && isSameFileSnapshot(stat, state.appendEnd)) {
            const tail = await readFileRange(handle, previousOffset, stat.size);
            if (tail.length === stat.size - previousOffset
                && createHash('sha256').update(tail).digest('hex') === state.appendHash.copy().digest('hex')) {
                startOffset = previousOffset;
                hash = state.hash.copy();
                lastIndexedByte = state.lastByte;
                buffer = tail;
            }
        }

        if (!buffer && previous?.indexed_hash && previousOffset > 0 && previousOffset <= stat.size && stat.size >= previous.size) {
            let prefixLength = 0;
            for await (const chunk of handle.createReadStream({ start: 0, end: previousOffset - 1, autoClose: false })) {
                hash.update(chunk);
                prefixLength += chunk.length;
                lastIndexedByte = chunk[chunk.length - 1];
            }
            if (prefixLength === previousOffset && hash.copy().digest('hex') === previous.indexed_hash) {
                startOffset = previousOffset;
            } else {
                hash = createHash('sha256');
            }
        }

        buffer ??= await readFileRange(handle, startOffset, stat.size);
        if (startOffset && buffer.length && lastIndexedByte !== 10
            && buffer[0] !== 10 && !(buffer[0] === 13 && buffer[1] === 10)) {
            startOffset = 0;
            hash = createHash('sha256');
            buffer = await readFileRange(handle, startOffset, stat.size);
        }

        if (buffer.length !== stat.size - startOffset
            || !isSameFileSnapshot(stat, await fs.promises.lstat(filePath))) return null;

        const { entries, indexedLength } = parseJsonlBuffer(buffer, startOffset);
        hash.update(buffer.subarray(0, indexedLength));
        return {
            entries, indexedSize: startOffset + indexedLength, indexedHash: hash.copy().digest('hex'),
            appendOnly: startOffset > 0, hash, lastByte: indexedLength ? buffer[indexedLength - 1] : lastIndexedByte
        };
    } finally {
        await handle.close();
    }
}

function indexFileRecords(db, fileId, filePath, records, replaceSource) {
    const staleKeys = replaceSource
        ? new Set(db.prepare('SELECT message_key FROM messages WHERE file_id = ?').all(fileId).map(row => row.message_key))
        : null;
    const insertMessage = db.prepare(`
        INSERT INTO messages (
            file_id, member_name, message_key, sort_time,
            message_type, sender_name, user_id, search_text,
            has_image, has_video, has_audio, is_reply, is_live,
            gift_id, gift_name, gift_count, gift_unit_cost, reply_target_name,
            record_offset, record_length, room_type, channel_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_id, message_key) DO UPDATE SET
            member_name = excluded.member_name,
            sort_time = excluded.sort_time,
            message_type = excluded.message_type,
            sender_name = excluded.sender_name,
            user_id = excluded.user_id,
            search_text = excluded.search_text,
            has_image = excluded.has_image,
            has_video = excluded.has_video,
            has_audio = excluded.has_audio,
            is_reply = excluded.is_reply,
            is_live = excluded.is_live,
            gift_id = excluded.gift_id,
            gift_name = excluded.gift_name,
            gift_count = excluded.gift_count,
            gift_unit_cost = excluded.gift_unit_cost,
            reply_target_name = excluded.reply_target_name,
            room_type = excluded.room_type,
            channel_id = excluded.channel_id,
            record_offset = excluded.record_offset,
            record_length = excluded.record_length
    `);

    let indexedCount = 0;
    for (const entry of records) {
        const item = normalizeRecordForIndex(
            entry.record,
            filePath,
            entry.recordOffset,
            entry.recordLength
        );
        if (!item) continue;
        staleKeys?.delete(item.messageKey);
        insertMessage.run(
            fileId, item.memberName, item.messageKey,
            item.sortTime, item.messageType, item.senderName, item.userId, item.searchText,
            item.hasImage, item.hasVideo, item.hasAudio, item.isReply, item.isLive,
            item.giftId, item.giftName, item.giftCount, item.giftUnitCost, item.replyTargetName,
            item.recordOffset, item.recordLength, item.roomType, item.channelId
        );
        indexedCount += 1;
    }
    if (staleKeys?.size) {
        const remove = db.prepare('DELETE FROM messages WHERE file_id = ? AND message_key = ?');
        for (const key of staleKeys) remove.run(fileId, key);
    }
    return { indexedCount, removedCount: staleKeys?.size || 0 };
}

async function syncMessageIndexInternal(files) {
    const db = getDatabase();
    const { htmlDir } = ensureStoragePaths();
    const fullSync = !hasCompletedFullSync || !Array.isArray(files);
    const jsonlFiles = fullSync ? await listJsonlFiles(htmlDir) : [...new Set(files)];
    const deleteMessages = db.prepare('DELETE FROM messages WHERE file_id = ?');
    const deleteFile = db.prepare('DELETE FROM message_files WHERE file_id = ?');
    let removedFiles = 0;
    let removedMessages = 0;
    let availabilityChanged = false;

    function setArchiveDeferred(filePath, deferred) {
        if (deferredArchives.has(filePath) === deferred) return;
        if (deferred) deferredArchives.add(filePath);
        else deferredArchives.delete(filePath);
        availabilityChanged = true;
        invalidateMessageIndexSummary();
    }

    function removeIndexedFiles(ids) {
        if (!ids.length) return;
        db.exec('BEGIN IMMEDIATE');
        try {
            for (const fileId of ids) {
                removedMessages += Number(deleteMessages.run(fileId).changes) || 0;
                deleteFile.run(fileId);
                removedFiles++;
            }
            db.exec('COMMIT');
            invalidateMessageIndexSummary();
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    if (fullSync) {
        const realPaths = new Set(jsonlFiles);
        const knownFiles = db.prepare('SELECT file_id, path FROM message_files').all();
        removeIndexedFiles(knownFiles.filter(row => !realPaths.has(row.path)).map(row => row.file_id));
        for (const filePath of archiveHashStates.keys()) {
            if (!realPaths.has(filePath)) archiveHashStates.delete(filePath);
        }
        for (const filePath of deferredArchives) {
            if (!realPaths.has(filePath)) setArchiveDeferred(filePath, false);
        }
    }

    const getFile = db.prepare('SELECT file_id, size, mtime_ms, indexed_size, message_count, file_stamp, indexed_hash FROM message_files WHERE path = ?');
    const getFileMessageCount = db.prepare('SELECT COUNT(*) AS count FROM messages WHERE file_id = ?');
    const upsertFile = db.prepare(`
        INSERT INTO message_files(path, size, mtime_ms, indexed_size, message_count, file_stamp, indexed_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
            size = excluded.size,
            mtime_ms = excluded.mtime_ms,
            indexed_size = excluded.indexed_size,
            message_count = excluded.message_count,
            file_stamp = excluded.file_stamp,
            indexed_hash = excluded.indexed_hash
    `);
    let changedFiles = 0;
    let indexedMessages = 0;
    const canonicalRoot = fullSync ? null : await fs.promises.realpath(htmlDir);

    for (const filePath of jsonlFiles) {
        const relative = path.relative(htmlDir, filePath);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
            || !/\.jsonl$/i.test(filePath)) throw new Error('消息索引文件路径无效');

        const previous = getFile.get(filePath);
        let stat;
        let changes;
        try {
            stat = await fs.promises.lstat(filePath);
            if (!stat.isFile()) {
                if (previous) removeIndexedFiles([previous.file_id]);
                archiveHashStates.delete(filePath);
                setArchiveDeferred(filePath, false);
                continue;
            }
            if (!fullSync) {
                const realPath = await fs.promises.realpath(filePath);
                const expected = path.join(canonicalRoot, relative);
                const matches = process.platform === 'win32'
                    ? realPath.toLowerCase() === expected.toLowerCase() : realPath === expected;
                if (!matches) throw new Error('消息索引文件位置已变化');
            }
            if (previous?.indexed_hash && previous.size === stat.size && previous.mtime_ms === stat.mtimeMs
                && previous.file_stamp === getFileStamp(stat) && previous.indexed_size === stat.size) {
                if (deferredArchives.has(filePath)) {
                    const handle = await fs.promises.open(filePath, 'r');
                    try {
                        if (isSameFileSnapshot(stat, await handle.stat())) {
                            setArchiveDeferred(filePath, false);
                            continue;
                        }
                    } finally {
                        await handle.close();
                    }
                } else {
                    continue;
                }
            }
            changes = await readIndexChanges(filePath, stat, previous);
            if (!changes) {
                stat = await fs.promises.lstat(filePath);
                if (stat.isFile()) changes = await readIndexChanges(filePath, stat, previous);
                if (!changes) {
                    setArchiveDeferred(filePath, true);
                    continue;
                }
            }
        } catch (error) {
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                if (previous) removeIndexedFiles([previous.file_id]);
                archiveHashStates.delete(filePath);
                setArchiveDeferred(filePath, false);
                continue;
            }
            if (deferredReadErrors.has(error?.code)) {
                setArchiveDeferred(filePath, true);
                continue;
            }
            throw error;
        }

        const { entries, indexedSize, indexedHash, appendOnly } = changes;
        const stamp = getFileStamp(stat);
        db.exec('BEGIN IMMEDIATE');
        try {
            if (!previous) upsertFile.run(filePath, stat.size, stat.mtimeMs, indexedSize, 0, stamp, indexedHash);
            const fileId = Number(previous?.file_id ?? getFile.get(filePath)?.file_id);
            if (!Number.isFinite(fileId)) throw new Error(`无法创建消息文件索引: ${filePath}`);
            const { indexedCount, removedCount } = indexFileRecords(db, fileId, filePath, entries, !appendOnly && Boolean(previous));
            const totalCount = Number(getFileMessageCount.get(fileId)?.count) || 0;
            upsertFile.run(filePath, stat.size, stat.mtimeMs, indexedSize, totalCount, stamp, indexedHash);
            db.exec('COMMIT');
            rememberArchiveHash(filePath, stat, changes);
            setArchiveDeferred(filePath, false);
            invalidateMessageIndexSummary();
            changedFiles++;
            indexedMessages += indexedCount;
            removedMessages += removedCount;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    let compacted = false;
    if (removedMessages > 0) {
        db.exec('PRAGMA optimize');
        const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count) || 0;
        const freePages = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count) || 0;
        const totalMessages = Number(db.prepare('SELECT COUNT(*) AS count FROM messages').get()?.count) || 0;
        if (totalMessages === 0 || (freePages >= 256 && pageCount > 0 && freePages / pageCount >= 0.15)) {
            db.exec('VACUUM');
            compacted = true;
        }
    }

    if (changedFiles > 0 || removedFiles > 0 || removedMessages > 0 || compacted) {
        invalidateMessageIndexSummary();
    }
    if (fullSync) hasCompletedFullSync = true;
    return {
        success: true,
        changedFiles: changedFiles + removedFiles,
        indexedMessages,
        removedFiles,
        removedMessages,
        compacted,
        availabilityChanged,
        deferredFiles: [...deferredArchives],
        ...getMessageIndexSummary()
    };
}

function syncMessageIndex({ files } = {}) {
    if (syncPromise) return Array.isArray(files) ? syncPromise.then(() => syncMessageIndex({ files })) : syncPromise;
    syncPromise = syncMessageIndexInternal(files).finally(() => {
        syncPromise = null;
    });
    return syncPromise;
}

async function flushMessageIndexWatcher() {
    if (messageWatcherSyncing) return;
    messageWatcherSyncing = true;

    try {
        if (syncPromise) await syncPromise;
        while (messageWatcherDirty) {
            messageWatcherDirty = false;
            const result = await syncMessageIndex();
            if (typeof messageWatcherListener === 'function'
                && (result.changedFiles > 0 || result.removedMessages > 0)) {
                messageWatcherListener(result);
            }
        }
    } catch (error) {
        console.warn('消息文件变化自动同步失败:', error);
    } finally {
        messageWatcherSyncing = false;
        if (messageWatcherDirty) scheduleMessageIndexWatcherSync();
    }
}

function scheduleMessageIndexWatcherSync() {
    messageWatcherDirty = true;
    if (messageWatcherTimer) clearTimeout(messageWatcherTimer);
    messageWatcherTimer = setTimeout(() => {
        messageWatcherTimer = null;
        flushMessageIndexWatcher();
    }, 500);
}

function startMessageIndexWatcher(listener) {
    messageWatcherListener = typeof listener === 'function' ? listener : null;
    if (messageDirectoryWatcher) return;

    const { htmlDir } = ensureStoragePaths();
    try {
        messageDirectoryWatcher = fs.watch(htmlDir, { recursive: true }, () => {
            scheduleMessageIndexWatcherSync();
        });
        messageDirectoryWatcher.on('error', error => {
            console.warn('消息数据目录监听失败:', error);
        });
    } catch (error) {
        console.warn('无法启动消息数据目录监听:', error);
    }
}

function stopMessageIndexWatcher() {
    if (messageWatcherTimer) clearTimeout(messageWatcherTimer);
    messageWatcherTimer = null;
    messageWatcherDirty = false;
    messageWatcherListener = null;
    if (messageDirectoryWatcher) messageDirectoryWatcher.close();
    messageDirectoryWatcher = null;
}

function getMessageIndexSummary() {
    if (cachedSummary) {
        return { totalCount: cachedSummary.totalCount, members: [...cachedSummary.members] };
    }
    const db = getDatabase();
    const query = buildQueryConditions({}, false, false, deferredArchives);
    const totalCount = Number(db.prepare(`SELECT COUNT(*) AS count FROM messages ${query.sql}`).get(...query.params)?.count) || 0;
    const members = db.prepare(`SELECT DISTINCT member_name FROM messages ${query.sql} ORDER BY member_name COLLATE NOCASE`)
        .all(...query.params)
        .map(row => String(row.member_name || ''))
        .filter(Boolean);
    cachedSummary = { totalCount, members };
    return { totalCount, members: [...members] };
}

function escapeLike(value) {
    return String(value || '').replace(/[\\%_]/g, match => `\\${match}`);
}

function buildQueryConditions(filters = {}, includeCursor = true, useTrigrams = false, unavailableArchives) {
    const where = [];
    const params = [];
    if (unavailableArchives?.size) {
        where.push('messages.file_id NOT IN (SELECT file_id FROM message_files WHERE path IN (SELECT value FROM json_each(?)))');
        params.push(JSON.stringify([...unavailableArchives]));
    }
    const member = String(filters.member || '').trim();
    if (member && member !== 'all') {
        where.push('member_name = ?');
        params.push(member);
    }

    const query = String(filters.query || '').trim().toLowerCase();
    if (filters.roomType === 'big' || filters.roomType === 'small') {
        const ids = normalizeMessageRoomIds(filters.channelIds);
        if (!ids.length) {
            where.push('messages.room_type = ?');
            params.push(filters.roomType);
        } else {
            where.push(`(messages.room_type = ? OR (messages.room_type = '' AND (
                messages.channel_id IN (SELECT value FROM json_each(?))
                OR (messages.channel_id = '' AND messages.file_id IN (
                SELECT file_id FROM message_files
                WHERE EXISTS (
                    SELECT 1 FROM json_each(?) AS room_channel
                    WHERE message_files.path LIKE '%-' || room_channel.value || '.jsonl'
                )
            )))))`);
            params.push(filters.roomType, JSON.stringify(ids), JSON.stringify(ids));
        }
    }
    if (query) {
        const terms = Array.from(new Set(query.split('|').map(term => term.trim()).filter(Boolean)));
        if (useTrigrams && terms.length > 0 && terms.length <= 32
            && terms.every(term => term.length <= 256 && !term.includes('\u0000') && [...term].length >= 3)) {
            where.push('messages.id IN (SELECT rowid FROM message_trigrams WHERE message_trigrams MATCH ?)');
            params.push(terms.map(term => '"' + term.replaceAll('"', '""') + '"').join(' OR '));
        }
        if (terms.length === 1) {
            where.push("search_text LIKE ? ESCAPE '\\'");
            params.push(`%${escapeLike(terms[0])}%`);
        } else if (terms.length) {
            where.push(`EXISTS (
                SELECT 1 FROM json_each(?) AS search_term
                WHERE search_text LIKE search_term.value ESCAPE '\\'
            )`);
            params.push(JSON.stringify(terms.map(term => `%${escapeLike(term)}%`)));
        }
    }

    const user = String(filters.user || '').trim().toLowerCase();
    if (user) {
        where.push("(LOWER(sender_name) LIKE ? ESCAPE '\\' OR user_id = ?)");
        params.push(`%${escapeLike(user)}%`, user);
    }

    const type = String(filters.type || 'all');
    if (type === 'image') where.push('has_image = 1 AND is_reply = 0');
    if (type === 'video') where.push('has_video = 1 AND is_reply = 0');
    if (type === 'audio') where.push('has_audio = 1 AND is_reply = 0');
    if (type === 'reply') where.push('is_reply = 1');
    if (type === 'live-record') where.push('is_live = 1');
    if (type === 'gift') where.push("message_type IN ('GIFT_TEXT', 'CHANNEL_PRESENT_TEXT', 'PRESENT_TEXT')");
    if (type === 'text') where.push('has_image = 0 AND has_video = 0 AND has_audio = 0 AND is_reply = 0 AND is_live = 0');

    const drilldown = String(filters.drilldown || '');
    if (drilldown === 'gift') where.push("message_type = 'GIFT_TEXT'");
    if (drilldown === 'interaction') {
        where.push("message_type IN ('REPLY', 'GIFTREPLY', 'AUDIO_REPLY', 'AUDIO_GIFT_REPLY')");
    }

    const hasFromTime = filters.fromTime !== null && filters.fromTime !== undefined && filters.fromTime !== '';
    const hasToTime = filters.toTime !== null && filters.toTime !== undefined && filters.toTime !== '';
    const fromTime = hasFromTime ? Number(filters.fromTime) : Number.NaN;
    const toTime = hasToTime ? Number(filters.toTime) : Number.NaN;
    if (hasFromTime && Number.isFinite(fromTime)) {
        where.push('sort_time >= ?');
        params.push(fromTime);
    }
    if (hasToTime && Number.isFinite(toTime)) {
        where.push('sort_time <= ?');
        params.push(toTime);
    }

    const sortOrder = String(filters.sortOrder || 'desc') === 'asc' ? 'asc' : 'desc';
    const cursor = filters.cursor && typeof filters.cursor === 'object' ? filters.cursor : null;
    if (includeCursor && cursor && Number.isFinite(Number(cursor.sortTime)) && Number.isFinite(Number(cursor.id))) {
        const comparator = sortOrder === 'asc' ? '>' : '<';
        where.push(`(sort_time ${comparator} ? OR (sort_time = ? AND id ${comparator} ?))`);
        params.push(Number(cursor.sortTime), Number(cursor.sortTime), Number(cursor.id));
    }

    return {
        sql: where.length ? `WHERE ${where.join(' AND ')}` : '',
        params,
        sortOrder
    };
}

function readIndexedRecord(row, source) {
    const recordOffset = Number(row.record_offset);
    const recordLength = Number(row.record_length);
    if (!Number.isSafeInteger(recordOffset) || recordOffset < 0
        || !Number.isSafeInteger(recordLength) || recordLength <= 0) {
        throw new Error(`消息索引位置无效，请重新建立索引: ${row.source_path}`);
    }

    let buffer;
    if (Buffer.isBuffer(source)) {
        const recordEnd = recordOffset + recordLength;
        if (recordEnd > source.length) {
            throw new Error(`消息源文件已变化，请重新建立索引: ${row.source_path}`);
        }
        buffer = source.subarray(recordOffset, recordEnd);
    } else {
        buffer = Buffer.allocUnsafe(recordLength);
        let totalRead = 0;
        while (totalRead < recordLength) {
            const bytesRead = fs.readSync(
                source,
                buffer,
                totalRead,
                recordLength - totalRead,
                recordOffset + totalRead
            );
            if (!bytesRead) break;
            totalRead += bytesRead;
        }
        if (totalRead !== recordLength) {
            throw new Error(`消息源文件已变化，请重新建立索引: ${row.source_path}`);
        }
    }

    try {
        const record = JSON.parse(buffer.toString('utf8').trim());
        return record && typeof record === 'object' ? record : {};
    } catch (error) {
        throw new Error(`消息源文件内容无法读取，请重新建立索引: ${row.source_path}`, { cause: error });
    }
}

function hydrateIndexedRows(rows, options = {}) {
    const wholeFiles = options.wholeFiles === true;
    const sources = new Map();
    const unavailable = new Set(deferredArchives);
    const records = [];

    try {
        for (const row of rows) {
            if (unavailable.has(row.source_path)) {
                if (options.preserveMissing) records.push(null);
                continue;
            }
            let source = sources.get(row.source_path);
            try {
                if (source === undefined) {
                    source = wholeFiles ? fs.readFileSync(row.source_path) : fs.openSync(row.source_path, 'r');
                    sources.set(row.source_path, source);
                }
                records.push({
                    ...readIndexedRecord(row, source),
                    indexId: row.id,
                    sourcePath: row.source_path,
                    fileName: path.basename(row.source_path),
                    memberName: row.member_name
                });
            } catch (error) {
                if (!deferredReadErrors.has(error?.code) && error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
                unavailable.add(row.source_path);
                if (options.preserveMissing) records.push(null);
            }
        }
        return records;
    } finally {
        if (!wholeFiles) {
            for (const handle of sources.values()) {
                try {
                    fs.closeSync(handle);
                } catch (error) { reportIgnoredError(error, 'src/main/services/message-index-service.js'); }
            }
        }
    }
}

function getMessageIndexContext(payload = {}) {
    const db = getDatabase();
    const id = Number(payload.indexId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('缺少目标消息 ID');
    const radius = Math.max(1, Math.min(50, Math.trunc(Number(payload.radius) || 10)));
    if (payload.scope === 'all') {
        const select = `SELECT messages.id, message_files.path AS source_path, member_name, sort_time,
            record_offset, record_length, message_key FROM messages
            JOIN message_files ON message_files.file_id = messages.file_id`;
        const key = String(payload.key || '');
        const sourcePath = String(payload.sourcePath || '');
        const center = (key && sourcePath && db.prepare(`${select} WHERE message_files.path = ? AND message_key = ?`).get(sourcePath, key))
            || db.prepare(`${select} WHERE messages.id = ?`).get(id);
        if (!center || (key && String(center.message_key) !== key) || (payload.memberName && center.member_name !== payload.memberName)) {
            throw new Error('目标消息已不在索引中，请刷新检索结果');
        }
        if (deferredArchives.has(center.source_path)) {
            throw new Error('目标消息所在归档暂不可用，请稍后重试');
        }
        const asc = payload.sortOrder === 'asc';
        const deferredList = deferredArchives.size ? JSON.stringify([...deferredArchives]) : '';
        const deferredFilter = deferredList
            ? 'messages.file_id NOT IN (SELECT file_id FROM message_files WHERE path IN (SELECT value FROM json_each(?))) AND '
            : '';
        const deferredParams = deferredList ? [deferredList] : [];
        const neighbors = (operator, direction) => db.prepare(`${select}
            WHERE ${deferredFilter}(sort_time, messages.id) ${operator} (?, ?)
            ORDER BY sort_time ${direction}, messages.id ${direction} LIMIT ?
        `).all(...deferredParams, center.sort_time, center.id, radius + 1);
        const before = neighbors(asc ? '<' : '>', asc ? 'DESC' : 'ASC');
        const after = neighbors(asc ? '>' : '<', asc ? 'ASC' : 'DESC');
        const rows = [...before.slice(0, radius).reverse(), center, ...after.slice(0, radius)];
        const cursorFor = row => ({ sortTime: Number(row.sort_time), id: Number(row.id) });
        return {
            records: hydrateIndexedRows(rows), targetId: center.id,
            previousCursor: before.length > radius ? cursorFor(rows[0]) : null,
            nextCursor: after.length > radius ? cursorFor(rows.at(-1)) : null
        };
    }
    const target = db.prepare(`
        SELECT messages.id, messages.file_id, messages.sort_time, message_files.path AS source_path
        FROM messages
        JOIN message_files ON message_files.file_id = messages.file_id
        WHERE messages.id = ?
    `).get(id);
    if (!target) throw new Error('目标消息已不在索引中，请刷新检索结果');
    if (deferredArchives.has(target.source_path)) {
        throw new Error('目标消息所在归档暂不可用，请稍后重试');
    }
    const select = `SELECT messages.id, message_files.path AS source_path, member_name,
        record_offset, record_length FROM messages
        JOIN message_files ON message_files.file_id = messages.file_id`;
    const neighbors = (operator, direction) => db.prepare(`${select}
        WHERE messages.file_id = ? AND (sort_time ${operator} ? OR (sort_time = ? AND messages.id ${operator} ?))
        ORDER BY sort_time ${direction}, messages.id ${direction} LIMIT ?
    `).all(target.file_id, target.sort_time, target.sort_time, target.id, radius);
    const before = neighbors('<', 'DESC').reverse();
    const center = db.prepare(`${select} WHERE messages.id = ?`).get(id);
    return { records: hydrateIndexedRows([...before, center, ...neighbors('>', 'ASC')]), targetId: id };
}

function getCachedQueryCount(db, countQuery) {
    const cacheKey = `${countQuery.sql}\0${JSON.stringify(countQuery.params)}`;
    if (cachedQueryCounts.has(cacheKey)) {
        const count = cachedQueryCounts.get(cacheKey);
        cachedQueryCounts.delete(cacheKey);
        cachedQueryCounts.set(cacheKey, count);
        return count;
    }
    const count = Number(db.prepare(`SELECT COUNT(*) AS count FROM messages ${countQuery.sql}`).get(...countQuery.params)?.count) || 0;
    cachedQueryCounts.set(cacheKey, count);
    while (cachedQueryCounts.size > QUERY_COUNT_CACHE_MAX_ENTRIES) {
        cachedQueryCounts.delete(cachedQueryCounts.keys().next().value);
    }
    return count;
}

function queryMessageIndexPage(filters = {}) {
    const db = getDatabase();
    const limit = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(Number(filters.limit) || DEFAULT_PAGE_SIZE)));
    const query = buildQueryConditions(filters, true, hasTrigramSearch, deferredArchives);
    const countQuery = buildQueryConditions(filters, false, hasTrigramSearch, deferredArchives);
    const direction = query.sortOrder === 'asc' ? 'ASC' : 'DESC';
    const rows = db.prepare(`
        SELECT messages.id, message_files.path AS source_path, member_name, sort_time,
            record_offset, record_length
        FROM messages
        JOIN message_files ON message_files.file_id = messages.file_id
        ${query.sql}
        ORDER BY sort_time ${direction}, messages.id ${direction}
        LIMIT ?
    `).all(...query.params, limit + 1);
    const totalCount = getCachedQueryCount(db, countQuery);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const records = hydrateIndexedRows(pageRows);
    const lastRow = pageRows[pageRows.length - 1];

    return {
        records,
        hasMore,
        totalCount,
        limit,
        nextCursor: lastRow ? { sortTime: Number(lastRow.sort_time), id: Number(lastRow.id) } : null
    };
}

function getIndexedSender(record, fallback = {}) {
    const sender = record?.sender && typeof record.sender === 'object' ? record.sender : {};
    return {
        name: String(sender.name || record?.senderName || fallback.senderName || ''),
        userId: String(sender.userId || record?.userId || fallback.userId || ''),
        avatarUrl: String(sender.avatarUrl || record?.avatarUrl || record?.avatar || '')
    };
}

function getIndexedContent(record) {
    return record?.content && typeof record.content === 'object' ? record.content : {};
}

function getIndexedContentPreview(record) {
    const content = getIndexedContent(record);
    const candidates = [
        content.text,
        content.replyInfo?.text,
        content.giftReplyInfo?.text,
        content.livePushInfo?.liveTitle,
        content.shareInfo?.shareTitle,
        record?.text
    ];
    const direct = candidates.find(value => value !== null && value !== undefined && String(value).trim());
    if (direct !== undefined) return String(direct).trim();
    const type = getRecordMessageType(record);
    const labels = {
        IMAGE: '图片',
        EXPRESSIMAGE: '表情',
        VIDEO: '视频',
        AUDIO: '语音',
        FLIPCARD: '翻牌',
        FLIPCARD_AUDIO: '语音翻牌',
        FLIPCARD_VIDEO: '视频翻牌',
        LIVEPUSH: '直播',
        SHARE_LIVE: '直播分享'
    };
    return labels[type] || type || '消息';
}

function appendAnalysisCondition(query, condition) {
    return query.sql
        ? `${query.sql} AND ${condition}`
        : `WHERE ${condition}`;
}

function queryLatestSenderRecords(db, whereSql, params = []) {
    const rows = db.prepare(`
        WITH ranked AS (
            SELECT
                id,
                file_id,
                member_name,
                sender_name,
                user_id,
                sort_time,
                record_offset,
                record_length,
                COUNT(*) OVER (PARTITION BY COALESCE(NULLIF(user_id, ''), sender_name)) AS message_count,
                ROW_NUMBER() OVER (
                    PARTITION BY COALESCE(NULLIF(user_id, ''), sender_name)
                    ORDER BY sort_time DESC, id DESC
                ) AS row_number
            FROM messages
            ${whereSql}
        )
        SELECT ranked.*, message_files.path AS source_path
        FROM ranked
        JOIN message_files ON message_files.file_id = ranked.file_id
        WHERE row_number = 1
        ORDER BY message_count DESC, sort_time DESC
    `).all(...params);
    const records = hydrateIndexedRows(rows, { preserveMissing: true });
    return rows.map((row, index) => ({ row, record: records[index] }));
}

function queryDateAnalysis(db, payload) {
    const filters = payload?.filters || {};
    const query = buildQueryConditions({ member: filters.member, roomType: filters.roomType, channelIds: filters.channelIds }, false, false, deferredArchives);
    const memberNames = Array.from(new Set(Array.isArray(payload?.memberNames) ? payload.memberNames.map(String).filter(Boolean) : []));
    const memberIds = Array.from(new Set(Array.isArray(payload?.memberIds) ? payload.memberIds.map(String).filter(Boolean) : []));
    const memberChecks = ['is_reply = 1', 'sender_name = member_name'];
    const memberParams = [];
    if (memberNames.length) {
        memberChecks.push('sender_name IN (SELECT value FROM json_each(?))');
        memberParams.push(JSON.stringify(memberNames));
    }
    if (memberIds.length) {
        memberChecks.push('user_id IN (SELECT value FROM json_each(?))');
        memberParams.push(JSON.stringify(memberIds));
    }

    const rows = db.prepare(`
        SELECT
            strftime('%Y-%m-%d', sort_time / 1000, 'unixepoch', 'localtime') AS date,
            COUNT(*) AS count,
            SUM(CASE WHEN ${memberChecks.join(' OR ')} THEN 1 ELSE 0 END) AS member_count
        FROM messages
        ${query.sql}
        GROUP BY date
        ORDER BY date DESC
    `).all(...memberParams, ...query.params);

    return {
        items: rows.filter(row => row.date).map(row => ({
            date: String(row.date),
            count: Number(row.count) || 0,
            memberCount: Number(row.member_count) || 0
        }))
    };
}

function querySpeechAnalysis(db, payload) {
    const query = buildQueryConditions(payload?.filters || {}, false, hasTrigramSearch, deferredArchives);
    const whereSql = appendAnalysisCondition(query, "message_type <> 'GIFT_TEXT' AND sender_name <> ''");
    const latestRecords = queryLatestSenderRecords(db, whereSql, query.params);

    const items = latestRecords.map(({ row, record }) => {
        const sender = getIndexedSender(record, { senderName: row.sender_name, userId: row.user_id });
        return {
            id: String(row.user_id || row.sender_name || ''),
            realUserId: String(row.user_id || ''),
            name: sender.name || String(row.sender_name || '未知用户'),
            count: Number(row.message_count) || 0,
            avatarUrl: sender.avatarUrl,
            lastText: getIndexedContentPreview(record),
            latestTime: Number(row.sort_time) || 0
        };
    });

    return {
        items,
        totalMessages: items.reduce((sum, item) => sum + item.count, 0)
    };
}

function queryGiftAnalysis(db, payload) {
    const query = buildQueryConditions(payload?.filters || {}, false, hasTrigramSearch, deferredArchives);
    const whereSql = appendAnalysisCondition(query, "message_type = 'GIFT_TEXT'");
    const rows = db.prepare(`
        SELECT messages.id, messages.file_id, message_files.path AS source_path, member_name,
            record_offset, record_length, sender_name, user_id, sort_time,
            gift_id, gift_name, gift_count, gift_unit_cost
        FROM messages
        JOIN message_files ON message_files.file_id = messages.file_id
        ${whereSql}
        ORDER BY sort_time ASC, id ASC
    `).all(...query.params);
    const giftPrices = (Array.isArray(payload?.giftPrices) ? payload.giftPrices : []).slice(0, 10000);
    const users = new Map();
    let totalRevenue = 0;
    let unknownRecords = 0;
    const legacySources = new Map(), legacyUpdates = [];
    const latestSenders = new Map(queryLatestSenderRecords(db, whereSql, query.params).map(({ row, record }) => {
        const key = String(row.user_id || row.sender_name || '未知用户');
        return [key, getIndexedSender(record, { senderName: row.sender_name, userId: row.user_id })];
    }));

    try { rows.forEach(row => {
        const giftName = String(row.gift_name || '未知礼物');
        const giftCount = Number(row.gift_count) || 1;
        let storedCost = Number(row.gift_unit_cost);
        const gift = { giftId: row.gift_id, giftName, giftNum: giftCount };
        if (storedCost === -3 || isScoringGift(gift)) {
            if (storedCost === 0) legacyUpdates.push([-3, row.id]);
            return;
        }
        if (storedCost === 0 || !gift.giftId || (gift.giftId === String(Number('1320115721784332288')) && giftName === '弦月回响')) {
            let handle = legacySources.get(row.source_path);
            if (handle === undefined) {
                if (legacySources.size >= 32) {
                    const [file, fd] = legacySources.entries().next().value;
                    fs.closeSync(fd); legacySources.delete(file);
                }
                handle = fs.openSync(row.source_path, 'r'); legacySources.set(row.source_path, handle);
            }
            const content = getIndexedContent(readIndexedRecord(row, handle));
            const originalGift = normalizeGiftInfo(content.giftInfo || content, { rules: payload?.giftPriceRules || [] });
            if (isScoringGift(originalGift)) { legacyUpdates.push([-3, row.id]); return; }
            const original = resolveGiftPrice(originalGift).unitCost;
            if (storedCost === 0 || !gift.giftId) {
                Object.assign(gift, originalGift);
                storedCost = original === null ? -1 : original === 0 ? -2 : original;
                legacyUpdates.push([storedCost, row.id]);
            }
        }
        if (storedCost > 0 || storedCost === -2) gift.money = storedCost === -2 ? 0 : storedCost;
        const unitCost = resolveGiftPrice(gift, { prices: giftPrices,
            rules: payload?.giftPriceRules || [], historical: true,
            ...messageContext({ sourcePath: row.source_path, sortTime: row.sort_time }) }).unitCost;
        const key = String(row.user_id || row.sender_name || '未知用户');
        const latestSender = latestSenders.get(key) || {};
        if (!users.has(key)) {
            users.set(key, {
                id: key,
                realUserId: String(row.user_id || ''),
                name: latestSender.name || String(row.sender_name || '未知用户'),
                totalCost: 0,
                totalCount: 0,
                unknownCount: 0,
                avatarUrl: latestSender.avatarUrl || '',
                latestTime: Number(row.sort_time) || 0
            });
        }
        const user = users.get(key);
        if (unitCost === null) { user.unknownCount++; unknownRecords++; }
        else { user.totalCost += unitCost * giftCount; totalRevenue += unitCost * giftCount; }
        user.totalCount += giftCount;
        if (Number(row.sort_time) >= user.latestTime) {
            user.name = latestSender.name || String(row.sender_name || user.name);
            user.avatarUrl = latestSender.avatarUrl || user.avatarUrl;
            user.latestTime = Number(row.sort_time) || user.latestTime;
        }
    }); } finally { for (const handle of legacySources.values()) fs.closeSync(handle); }
    if (legacyUpdates.length) {
        const update = db.prepare('UPDATE messages SET gift_unit_cost = ? WHERE id = ? AND gift_unit_cost IN (0, -1, -2)');
        db.exec('BEGIN IMMEDIATE');
        try { for (const values of legacyUpdates) update.run(...values); db.exec('COMMIT'); }
        catch (error) { db.exec('ROLLBACK'); throw error; }
    }

    return {
        items: Array.from(users.values()).sort((left, right) => right.totalCost - left.totalCost),
        totalRevenue,
        unknownRecords
    };
}

function getReplyTargetName(record) {
    const content = getIndexedContent(record);
    const info = content.replyInfo || content.giftReplyInfo
        || content.bodys?.replyInfo || content.bodys?.giftReplyInfo || {};
    return String(info.replyName || '').trim();
}

function queryInteractionAnalysis(db, payload) {
    const filters = payload?.filters || {};
    const memberQuery = buildQueryConditions({ member: filters.member, roomType: filters.roomType, channelIds: filters.channelIds }, false, false, deferredArchives);
    const available = buildQueryConditions({}, false, false, deferredArchives);
    const sendersWhere = appendAnalysisCondition(available, "sender_name <> ''");
    const aliasRows = db.prepare(`
        SELECT sender_name, user_id, MAX(sort_time) AS latest_time
        FROM messages
        ${sendersWhere}
        GROUP BY sender_name, user_id
    `).all(...available.params);
    const latestRecords = queryLatestSenderRecords(db, sendersWhere, available.params);
    const replyWhere = appendAnalysisCondition(memberQuery, "message_type IN ('REPLY', 'GIFTREPLY', 'AUDIO_REPLY', 'AUDIO_GIFT_REPLY')");
    const replyRows = db.prepare(`
        SELECT reply_target_name
        FROM messages
        ${replyWhere}
    `).all(...memberQuery.params);

    const nameToId = new Map();
    aliasRows.forEach(row => {
        if (row.sender_name && row.user_id) nameToId.set(String(row.sender_name), String(row.user_id));
    });
    const latestById = new Map();
    latestRecords.forEach(({ row, record }) => {
        const sender = getIndexedSender(record, { senderName: row.sender_name, userId: row.user_id });
        latestById.set(String(row.user_id || row.sender_name), {
            name: sender.name || String(row.sender_name || ''),
            avatarUrl: sender.avatarUrl
        });
    });

    const stats = new Map();
    let totalInteractions = 0;
    replyRows.forEach(row => {
        const rawName = String(row.reply_target_name || '').trim();
        if (!rawName) return;
        const realId = nameToId.get(rawName) || '';
        const key = realId || rawName;
        const latest = latestById.get(key) || {};
        if (!stats.has(key)) {
            stats.set(key, {
                id: key,
                realId,
                name: latest.name || rawName,
                count: 0,
                avatarUrl: latest.avatarUrl || '',
                aliases: []
            });
        }
        const item = stats.get(key);
        if (!item.aliases.includes(rawName)) item.aliases.push(rawName);
        if (item.name && !item.aliases.includes(item.name)) item.aliases.push(item.name);
        item.count += 1;
        totalInteractions += 1;
    });

    return {
        items: Array.from(stats.values()).sort((left, right) => right.count - left.count),
        totalInteractions
    };
}

function queryMessageAnalysis(payload = {}) {
    const db = getDatabase();
    const kind = String(payload.kind || '');
    if (kind === 'date') return queryDateAnalysis(db, payload);
    if (kind === 'speech') return querySpeechAnalysis(db, payload);
    if (kind === 'gift') return queryGiftAnalysis(db, payload);
    if (kind === 'interaction') return queryInteractionAnalysis(db, payload);
    throw new Error(`不支持的消息统计类型: ${kind || 'unknown'}`);
}

function getAllMessageIndexRecords() {
    const db = getDatabase();
    const query = buildQueryConditions({}, false, false, deferredArchives);
    const rows = db.prepare(`
        SELECT messages.id, message_files.path AS source_path, member_name,
            record_offset, record_length
        FROM messages
        JOIN message_files ON message_files.file_id = messages.file_id
        ${query.sql}
        ORDER BY sort_time ASC, messages.id ASC
    `).all(...query.params);
    return hydrateIndexedRows(rows, { wholeFiles: true });
}

function closeMessageIndex() {
    stopMessageIndexWatcher();
    invalidateMessageIndexSummary();
    archiveHashStates.clear();
    deferredArchives.clear();
    if (!database) return;
    database.close();
    database = null;
    hasCompletedFullSync = false;
    hasTrigramSearch = false;
}

module.exports = {
    configureMessageIndexStorage,
    noteArchiveAppend,
    syncMessageIndex,
    startMessageIndexWatcher,
    stopMessageIndexWatcher,
    getMessageIndexSummary,
    queryMessageIndexPage,
    getMessageIndexContext,
    queryMessageAnalysis,
    getAllMessageIndexRecords,
    closeMessageIndex
};
