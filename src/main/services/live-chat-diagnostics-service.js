const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { getStoragePaths } = require('../../common/storage-paths');
const { getRuntimeCacheValue } = require('./settings-service');
const { reportIgnoredError } = require('../../common/error-utils');

const RECORD_LIMIT = 50;
const FLUSH_DELAY_MS = 1000;
const LEGACY_KEY = 'LIVE_CHAT_EVENT_DIAGNOSTIC_V1';
let savedRecords;
let queuedRecords = [];
let flushTimer;
let flushPromise;

async function readPreviousRecords(filePath) {
    try {
        const records = JSON.parse(await fs.readFile(filePath, 'utf8'));
        if (Array.isArray(records)) return records.slice(-RECORD_LIMIT);
    } catch (error) {
        if (error?.code !== 'ENOENT') reportIgnoredError(error, 'live-chat-diagnostics:read');
    }
    const legacy = getRuntimeCacheValue(LEGACY_KEY).value;
    return Array.isArray(legacy) ? legacy.slice(-RECORD_LIMIT) : [];
}

async function writeRecords(filePath, records) {
    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    try {
        await fs.writeFile(tempPath, JSON.stringify(records), 'utf8');
        await fs.rename(tempPath, filePath);
    } catch (error) {
        await fs.unlink(tempPath).catch(() => {});
        throw error;
    }
}

function flushLiveChatDiagnostics() {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (flushPromise || !queuedRecords.length) return flushPromise;

    const filePath = path.join(getStoragePaths().internalDataDir, 'live-chat-diagnostics.json');
    flushPromise = (async () => {
        savedRecords ??= await readPreviousRecords(filePath);
        while (queuedRecords.length) {
            const batch = queuedRecords;
            queuedRecords = [];
            const next = savedRecords.concat(batch).slice(-RECORD_LIMIT);
            try {
                await writeRecords(filePath, next);
                savedRecords = next;
            } catch (error) {
                queuedRecords = batch.concat(queuedRecords).slice(-RECORD_LIMIT);
                throw error;
            }
        }
    })().catch(error => reportIgnoredError(error, 'live-chat-diagnostics:write'))
        .finally(() => { flushPromise = null; });
    return flushPromise;
}

function appendLiveChatDiagnostics(records) {
    if (!Array.isArray(records)) return;
    const batch = records.slice(-RECORD_LIMIT).filter(record => record && typeof record === 'object' && !Array.isArray(record));
    if (!batch.length) return;
    queuedRecords = queuedRecords.concat(batch).slice(-RECORD_LIMIT);
    if (!flushTimer && !flushPromise) {
        flushTimer = setTimeout(flushLiveChatDiagnostics, FLUSH_DELAY_MS);
        flushTimer.unref?.();
    }
}

module.exports = { appendLiveChatDiagnostics, flushLiveChatDiagnostics };
