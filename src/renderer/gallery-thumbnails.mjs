export const EMPTY_IMAGE_SRC = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

export function createGalleryThumbnails(ipcRenderer, getScrollRoot) {
    let generation = 0;
    let observer = null;
    const active = new Set();
    const queue = new Set();
    const isWeb = window.desktop?.platform === 'web';
    const THUMB_CONCURRENCY = isWeb ? 6 : 18;
    const checking = new WeakSet();
    let frame = 0;
    let preloadDistance = 0;

    function reset() {
        generation += 1;
        observer?.disconnect();
        observer = null;
        queue.clear();
        active.clear();
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
    }

    function observe(root) {
        const renderToken = generation;
        const images = root.querySelectorAll('img[data-thumb-url]');
        if (!images.length) return;
        if (!observer && typeof IntersectionObserver === 'function') {
            const view = getScrollRoot();
            preloadDistance = Math.round((view?.clientHeight || window.innerHeight) * (isWeb ? 0.5 : 1));
            observer = new IntersectionObserver(entries => {
                if (renderToken !== generation) return;
                for (const { target, isIntersecting } of entries) {
                    if (isIntersecting) queueThumb(target, renderToken);
                    else queue.delete(target);
                }
                processThumbQueue();
            }, { root: view, rootMargin: preloadDistance + 'px 0px' });
        }
        for (const img of images) {
            if (observer) observer.observe(img);
            else queueThumb(img, renderToken);
        }
        if (!observer) processThumbQueue();
    }

    function thumbRequest(img) {
        return { url: img.dataset.fullUrl, width: Number(img.dataset.width), previewUrl: img.dataset.thumbUrl };
    }

    function finishThumb(img) {
        observer?.unobserve(img);
        queue.delete(img);
        img.dataset.loaded = '1';
        img.removeAttribute('data-loading');
    }

    async function queueThumb(img, renderToken) {
        if (img.dataset.loaded || img.dataset.failed) return;
        queue.add(img);
        if (!ipcRenderer?.invoke || window.desktop?.platform === 'web'
            || checking.has(img) || active.has(img)) return;
        checking.add(img);
        const current = () => renderToken === generation && img.isConnected;
        try {
            const cached = await ipcRenderer.invoke('cache-image-thumbnail', {
                ...thumbRequest(img), cacheOnly: true
            });
            if (cached?.success && cached.url && current() && queue.has(img)
                && await displayThumb(img, cached.url) && current()) {
                finishThumb(img);
            }
        } catch (error) {
            window.YayaRendererUtils.reportIgnoredError?.(error, 'gallery:cached-thumbnail');
        } finally {
            checking.delete(img);
            if (current() && queue.has(img) && !frame) {
                frame = requestAnimationFrame(() => {
                    frame = 0;
                    processThumbQueue();
                });
            }
        }
    }

    function processThumbQueue() {
        if (!queue.size || active.size >= THUMB_CONCURRENCY) return;
        const view = getScrollRoot()?.getBoundingClientRect();
        if (!view) return;
        const pending = [];
        for (const img of queue) {
            if (checking.has(img) || active.has(img) || img.dataset.retrying) continue;
            const rect = img.getBoundingClientRect();
            const distance = Math.max(0, view.top - rect.bottom, rect.top - view.bottom);
            if (observer && distance > preloadDistance) continue;
            pending.push({ img, distance });
        }
        pending.sort((a, b) => a.distance - b.distance);
        for (const { img } of pending) {
            if (active.size >= THUMB_CONCURRENCY) break;
            active.add(img);
            loadThumb(img, generation).finally(() => {
                active.delete(img);
                processThumbQueue();
            });
        }
    }

    function displayThumb(img, src, timeout = 7000) {
        const objectUrl = typeof src === 'string' ? null : URL.createObjectURL(new Blob([src], { type: 'image/jpeg' }));
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                finish(false);
                img.src = EMPTY_IMAGE_SRC;
            }, timeout);
            function finish(success) {
                clearTimeout(timer);
                if (objectUrl) URL.revokeObjectURL(objectUrl);
                img.onload = null;
                img.onerror = null;
                resolve(success);
            }
            img.onload = () => finish(true);
            img.onerror = () => finish(false);
            img.src = objectUrl || src;
        });
    }

    async function loadThumb(img, renderToken) {
        const { fullUrl, thumbUrl } = img.dataset;
        const current = () => img.isConnected && renderToken === generation;
        const desktop = ipcRenderer?.invoke && window.desktop?.platform !== 'web';
        let preview = thumbUrl;
        if (desktop) {
            try {
                const result = await ipcRenderer.invoke('cache-image-thumbnail', {
                    ...thumbRequest(img), immediate: true
                });
                preview = result?.success ? result.bytes || result.url : null;
            } catch (error) {
                preview = null;
                window.YayaRendererUtils.reportIgnoredError(error, 'gallery:thumbnail');
            }
        }

        for (const src of new Set([preview, fullUrl])) {
            if (!current() || !queue.has(img)) return;
            const timeout = src === thumbUrl && src !== fullUrl ? 2000 : 7000;
            if (src && await displayThumb(img, src, timeout)) {
                if (!current()) return;
                finishThumb(img);
                return;
            }
        }

        if (!current()) return;
        if (!img.dataset.retried) {
            img.dataset.retried = '1';
            img.dataset.retrying = '1';
            setTimeout(() => {
                if (!current()) return;
                delete img.dataset.retrying;
                processThumbQueue();
            }, 1000);
        } else {
            observer?.unobserve(img);
            queue.delete(img);
            img.dataset.failed = '1';
            img.removeAttribute('data-loading');
        }
    }

    return { observe, reset };
}

export function dragOriginalImage(event, original) {
    const transfer = event.dataTransfer;
    if (!transfer || !/^https?:\/\//i.test(original || '')) return;
    const name = original.split(/[?#]/)[0].split('/').pop();
    const ext = name.match(/\.(png|webp|gif|jpe?g|avif)$/i)?.[1].toLowerCase() || 'jpg';
    const base = name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(-96) || 'image';
    const mime = ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
    transfer.clearData();
    transfer.effectAllowed = 'copy';
    transfer.setData('DownloadURL', mime + ':' + base + '.' + ext + ':' + original);
    transfer.setData('text/uri-list', original);
    transfer.setData('text/plain', original);
}
