const { parentPort, workerData } = require('node:worker_threads');
const service = require('./message-index-service');
const { saveExportJsonl } = require('./message-export-service');

service.configureMessageIndexStorage(workerData.storagePaths);
const methods = new Set([
    'syncMessageIndex', 'getMessageIndexSummary', 'queryMessageIndexPage',
    'getMessageIndexContext', 'queryMessageAnalysis', 'getAllMessageIndexRecords', 'closeMessageIndex'
]);
let queue = Promise.resolve();
parentPort.on('message', ({ id, method, payload }) => {
    queue = queue.then(async () => {
        try {
            let result;
            if (method === 'saveExportJsonl') {
                result = await saveExportJsonl(workerData.storagePaths.htmlDir, payload, service.noteArchiveAppend);
            }
            else if (methods.has(method)) result = await service[method](payload);
            else throw new Error('不支持的消息索引操作');
            parentPort.postMessage({ id, result });
        } catch (error) {
            parentPort.postMessage({ id, error: { message: error.message, code: error.code } });
        }
    });
});
