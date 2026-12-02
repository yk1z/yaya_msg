const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { ensureStoragePaths } = require('../../common/storage-paths');
const CLOSE_INDEX_TIMEOUT_MS = 4000;
const WATCH_DEBOUNCE_MS = 500;
const WATCH_MAX_WAIT_MS = 2000;
const ARCHIVE_RETRY_DELAY_MS = 2000;
const ARCHIVE_MAX_RETRY_DELAY_MS = 30000;

function createMessageIndexClient(options = {}) {
    let worker = null;
    let requestId = 0;
    let closed = false;
    let closePromise = null;
    let syncPromise = null;
    let watcher = null;
    let watchTimer = null;
    let watchRetryTimer = null;
    let archiveRetryTimer = null;
    let archiveRetryDelay = ARCHIVE_RETRY_DELAY_MS;
    let deferredFiles = [];
    let watchBatchStartedAt = null;
    let watchDirty = false;
    let watchFullSync = false;
    const watchFiles = new Set();
    let watchRunning = false;
    let watchListener = null;
    let storagePaths = options.storagePaths || null;
    const pending = new Map();
    const getPaths = () => storagePaths || (storagePaths = ensureStoragePaths());

    function ensureWorker() {
        if (worker) return worker;
        const makeWorker = options.createWorker || ((file, config) => new Worker(file, config));
        const current = makeWorker(path.join(__dirname, 'message-index-worker.js'), {
            workerData: { storagePaths: getPaths() }
        });
        worker = current;
        current.unref();
        current.on('message', message => {
            const request = pending.get(message.id);
            if (!request) return;
            pending.delete(message.id);
            if (message.error) {
                request.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
            } else request.resolve(message.result);
        });
        const fail = error => {
            if (worker !== current) return;
            worker = null;
            for (const request of pending.values()) request.reject(error);
            pending.clear();
        };
        current.on('error', fail);
        current.on('exit', code => fail(new Error(`消息索引后台任务已退出 (${code})，请重试`)));
        return current;
    }

    function request(method, payload, duringClose = false) {
        if (closed && !duringClose) return Promise.reject(new Error('消息索引正在关闭'));
        return new Promise((resolve, reject) => {
            const id = ++requestId;
            try {
                const current = ensureWorker();
                pending.set(id, { resolve, reject });
                current.postMessage({ id, method, payload });
            } catch (error) {
                pending.delete(id);
                reject(error);
            }
        });
    }

    async function runIndexSync(payload) {
        const result = await request('syncMessageIndex', payload);
        if (closed) return result;
        deferredFiles = result.deferredFiles || [];
        if (!deferredFiles.length) {
            clearTimeout(archiveRetryTimer);
            archiveRetryTimer = null;
            archiveRetryDelay = ARCHIVE_RETRY_DELAY_MS;
        } else if (!archiveRetryTimer) {
            archiveRetryTimer = setTimeout(() => {
                archiveRetryTimer = null;
                archiveRetryDelay = Math.min(archiveRetryDelay * 2, ARCHIVE_MAX_RETRY_DELAY_MS);
                for (const file of deferredFiles) scheduleWatcher('change', file);
            }, archiveRetryDelay);
            archiveRetryTimer.unref?.();
        }
        return result;
    }

    function syncMessageIndex() {
        if (!syncPromise) syncPromise = runIndexSync().finally(() => { syncPromise = null; });
        return syncPromise;
    }

    async function flushWatcher() {
        if (watchRunning || closed || !watchDirty) return;
        watchRunning = true;
        const files = watchFullSync ? null : [...watchFiles];
        watchFiles.clear();
        watchFullSync = false;
        watchDirty = false;
        watchBatchStartedAt = null;
        try {
            let recovered = false;
            const result = files
                ? await runIndexSync({ files }).catch(() => {
                    recovered = true;
                    return runIndexSync();
                })
                : await runIndexSync();
            if (!closed && (recovered || result.availabilityChanged || result.changedFiles > 0 || result.removedMessages > 0)) {
                watchListener?.(result);
            }
        } catch (error) {
            if (!closed) console.warn('消息文件变化自动同步失败:', error);
        } finally {
            watchRunning = false;
            if (watchDirty && !closed && !watchTimer) queueWatcherFlush();
        }
    }

    function queueWatcherFlush() {
        const now = performance.now();
        watchBatchStartedAt ??= now;
        const remaining = Math.max(0, WATCH_MAX_WAIT_MS - (now - watchBatchStartedAt));
        if (watchTimer && remaining === 0) return;
        clearTimeout(watchTimer);
        watchTimer = setTimeout(() => { watchTimer = null; void flushWatcher(); }, Math.min(WATCH_DEBOUNCE_MS, remaining));
        watchTimer.unref?.();
    }

    function scheduleWatcher(eventType, filename) {
        if (closed) return;
        const root = getPaths().htmlDir;
        const file = typeof filename === 'string' && filename ? path.resolve(root, filename) : '';
        const relative = file && path.relative(root, file);
        const inside = relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
        if (eventType === 'change' && inside) {
            if (!/\.jsonl$/i.test(file)) return;
            if (!watchFullSync) watchFiles.add(file);
            if (watchFiles.size > 256) watchFullSync = true;
        } else {
            watchFullSync = true;
        }
        if (watchFullSync) watchFiles.clear();
        watchDirty = true;
        queueWatcherFlush();
    }

    function stopMessageIndexWatcher() {
        if (watchTimer) clearTimeout(watchTimer);
        if (watchRetryTimer) clearTimeout(watchRetryTimer);
        if (archiveRetryTimer) clearTimeout(archiveRetryTimer);
        watchTimer = null;
        watchRetryTimer = null;
        archiveRetryTimer = null;
        archiveRetryDelay = ARCHIVE_RETRY_DELAY_MS;
        deferredFiles = [];
        watchBatchStartedAt = null;
        watchDirty = false;
        watchFullSync = false;
        watchFiles.clear();
        watchListener = null;
        watcher?.close();
        watcher = null;
    }

    function retryMessageIndexWatcher() {
        if (closed || watchRetryTimer) return;
        watchRetryTimer = setTimeout(() => {
            watchRetryTimer = null;
            startMessageIndexWatcher(watchListener);
            if (watcher) scheduleWatcher();
        }, 5000);
        watchRetryTimer.unref?.();
    }

    function startMessageIndexWatcher(listener) {
        if (closed) return;
        watchListener = typeof listener === 'function' ? listener : null;
        if (watcher) return;
        try {
            watcher = fs.watch(getPaths().htmlDir, { recursive: true }, scheduleWatcher);
            watcher.on('error', error => {
                console.warn('消息数据目录监听失败:', error);
                watcher?.close();
                watcher = null;
                scheduleWatcher();
                retryMessageIndexWatcher();
            });
        } catch (error) {
            console.warn('无法启动消息数据目录监听:', error);
            scheduleWatcher();
            retryMessageIndexWatcher();
        }
    }

    function closeMessageIndex() {
        if (closePromise) return closePromise;
        closed = true;
        stopMessageIndexWatcher();
        closePromise = (async () => {
            const current = worker;
            if (!current) return;
            let timeoutTimer = null;
            let closeError = null;
            try {
                const closeRequest = request('closeMessageIndex', undefined, true);
                const timeoutPromise = new Promise((_, reject) => {
                    timeoutTimer = setTimeout(() => reject(new Error('关闭消息索引后台任务超时')), CLOSE_INDEX_TIMEOUT_MS);
                });
                await Promise.race([closeRequest, timeoutPromise]);
            } catch (error) {
                closeError = error;
                console.warn('关闭消息索引后台任务失败:', error);
            } finally {
                if (timeoutTimer) clearTimeout(timeoutTimer);
                if (worker === current) {
                    worker = null;
                    for (const task of pending.values()) task.reject(closeError || new Error('消息索引已关闭'));
                    pending.clear();
                }
                const termination = current.terminate().catch(() => {});
                if (closeError) current.unref();
                else await termination;
            }
        })();
        return closePromise;
    }

    return {
        syncMessageIndex, saveExportJsonl: payload => request('saveExportJsonl', payload),
        startMessageIndexWatcher, stopMessageIndexWatcher, closeMessageIndex,
        getMessageIndexSummary: () => request('getMessageIndexSummary'),
        queryMessageIndexPage: payload => request('queryMessageIndexPage', payload),
        getMessageIndexContext: payload => request('getMessageIndexContext', payload),
        queryMessageAnalysis: payload => request('queryMessageAnalysis', payload),
        getAllMessageIndexRecords: () => request('getAllMessageIndexRecords')
    };
}

module.exports = { ...createMessageIndexClient(), createMessageIndexClient };
