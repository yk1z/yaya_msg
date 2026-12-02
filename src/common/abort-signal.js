'use strict';

function createTimeoutAbortSignal(signal, timeoutMs) {
    const controller = new AbortController();
    const listeners = [];
    let timer = null;
    let cleaned = false;

    const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        for (const [target, handler] of listeners) {
            target.removeEventListener('abort', handler);
        }
        listeners.length = 0;
    };

    const abortFromSource = (source) => {
        if (!controller.signal.aborted) {
            controller.abort(source?.reason);
        }
        cleanup();
    };

    if (signal) {
        if (signal.aborted) {
            abortFromSource(signal);
            return { signal: controller.signal, cleanup };
        }
        const onAbort = () => abortFromSource(signal);
        signal.addEventListener('abort', onAbort, { once: true });
        listeners.push([signal, onAbort]);
    }

    if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
        timer = setTimeout(() => {
            if (!controller.signal.aborted) {
                controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
            }
            cleanup();
        }, timeoutMs);
        timer.unref?.();
    }

    return { signal: controller.signal, cleanup };
}

module.exports = { createTimeoutAbortSignal };
