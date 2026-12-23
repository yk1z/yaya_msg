(function () {
    const statusDots = window.desktop?.platform === 'web' ? '...' : '';
    const statusEllipsis = window.desktop?.platform === 'web' ? '…' : '';
    window.YayaRendererFeatures = window.YayaRendererFeatures || {};

    window.YayaRendererFeatures.startFlvLiveCatchUp = function startFlvLiveCatchUp(video) {
        const timer = setInterval(() => {
            if (video.paused || video.ended || video.seeking) return;
            const { buffered, currentTime } = video;
            const lastRange = buffered.length - 1;
            if (lastRange < 0) return;
            const bufferEnd = buffered.end(lastRange);
            if (bufferEnd - currentTime > 2.5) {
                video.currentTime = Math.max(buffered.start(lastRange), bufferEnd - 0.15);
            }
        }, 3000);
        return () => clearInterval(timer);
    };

    window.YayaRendererFeatures.createPlayerCoreFeature = function createPlayerCoreFeature(deps) {
        const {
            backToLiveList,
            disconnectLiveDanmu,
            fetchDanmuNative,
            fetchPocketAPI,
            getArt,
            getCurrentPlayingItem,
            createLiveAnnouncementHandler,
            getNimInstance,
            getPlaybackViewToken,
            getSelectedLiveGiftId,
            initArtLiveDanmu,
            ipcRenderer,
            loadTimelineSubtitleText,
            parsePocketDanmu,
            renderDanmuListUI,
            resetClipTool,
            resetTimelinePanel,
            setArt,
            setCurrentPlayingItem,
            setNimInstance,
            setSelectedLiveGiftId,
            showToast,
            stopRoomRadio,
            syncDanmuHighlight,
            activateMediaPlaybackPage
        } = deps;

        let pendingLiveReconnectTimer = null;
        let playbackRequestRevision = 0;
        let updateLiveAnnouncement = null;
        let playerStartRevision = 0;
        let liveProxyActive = false;
        let detachedLiveDanmuVisible = true;
        const LIVE_STALL_RECOVERY_DELAY = 5000;
        const WEB_HLS_STALL_RECOVERY_DELAY = 10200;
        const MEDIA_SIGNATURE_TIMEOUT_MS = 6000;
        const LEGACY_FLV_FALLBACK_TIMEOUT_MS = 10000;
        const HLS_INITIAL_LOAD_TIMEOUT_MS = 15000;
        const HLS_RELOAD_MAX_ATTEMPTS = 4;
        const DETECTED_MEDIA_TYPE_CACHE_LIMIT = 500;
        const detectedMediaTypeCache = new Map();

        function setDetectedMediaTypeCache(key, value) {
            detectedMediaTypeCache.delete(key);
            detectedMediaTypeCache.set(key, value);
            while (detectedMediaTypeCache.size > DETECTED_MEDIA_TYPE_CACHE_LIMIT) {
                detectedMediaTypeCache.delete(detectedMediaTypeCache.keys().next().value);
            }
        }

        function getLiveReconnectDelay(attempt = 0) {
            return Math.min(5000 + Math.max(0, (Number(attempt) || 0) - 1) * 5000, 30000);
        }

        function createDetachedLiveDanmuControl() {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'detached-live-danmu-toggle';
            button.setAttribute('aria-label', '弹幕');
            const icon = document.createElement('span');
            icon.setAttribute('aria-hidden', 'true');
            button.appendChild(icon);
            const icons = window.artplayerPluginDanmuku?.icons;
            return {
                name: 'detached-live-danmu',
                position: 'right',
                index: 20,
                html: button,
                mounted() {
                    const update = () => {
                        this.template.$player.classList.toggle('detached-live-danmu-off', !detachedLiveDanmuVisible);
                        button.setAttribute('aria-pressed', String(detachedLiveDanmuVisible));
                        button.title = detachedLiveDanmuVisible ? '隐藏弹幕' : '显示弹幕';
                        const svg = detachedLiveDanmuVisible ? icons?.$on : icons?.$off;
                        if (svg) icon.innerHTML = svg;
                        else icon.textContent = '弹';
                    };
                    button.addEventListener('click', event => {
                        event.stopPropagation();
                        detachedLiveDanmuVisible = !detachedLiveDanmuVisible;
                        update();
                    });
                    update();
                }
            };
        }

        function isLivePlayerViewOpen() {
            const playerView = document.getElementById('live-player-view');
            const playbackPage = playerView?.closest('.media-playback-page');
            return !!playerView
                && playerView.style.display !== 'none'
                && (!playbackPage || playbackPage.style.display !== 'none');
        }

        function getPerpendicularVideoScale(video, bounds) {
            const containerWidth = Number(bounds?.width) || 0;
            const containerHeight = Number(bounds?.height) || 0;
            if (containerWidth <= 0 || containerHeight <= 0) return 1;

            const videoWidth = Number(video?.videoWidth) || 0;
            const videoHeight = Number(video?.videoHeight) || 0;
            if (videoWidth <= 0 || videoHeight <= 0) {
                return Math.min(1, containerWidth / containerHeight, containerHeight / containerWidth);
            }

            const mediaAspect = videoWidth / videoHeight;
            const containerAspect = containerWidth / containerHeight;
            let renderedWidth;
            let renderedHeight;
            if (mediaAspect > containerAspect) {
                renderedWidth = containerWidth;
                renderedHeight = containerWidth / mediaAspect;
            } else {
                renderedHeight = containerHeight;
                renderedWidth = containerHeight * mediaAspect;
            }

            const scale = Math.min(
                containerWidth / renderedHeight,
                containerHeight / renderedWidth
            );
            return Number.isFinite(scale) && scale > 0 ? scale : 1;
        }

        function ensureAnnouncementBar(comboWrapper, playerArea) {
            let announcementBar = document.getElementById('live-announcement-bar');
            if (!announcementBar && comboWrapper && playerArea) {
                announcementBar = document.createElement('div');
                announcementBar.id = 'live-announcement-bar';
                comboWrapper.insertBefore(announcementBar, playerArea);
            }

            if (announcementBar) {
                announcementBar.style.cssText = 'display: none; background: linear-gradient(135deg, rgba(250, 140, 22, 0.1) 0%, rgba(250, 140, 22, 0.02) 100%); color: #fa8c16; font-size: 12px; padding: 5px 12px; border-bottom: 1px solid rgba(250, 140, 22, 0.15); flex-shrink: 0; overflow: hidden;';
                announcementBar.innerHTML = `
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                        <div style="display:flex; align-items:center; gap:8px; flex:1; min-width:0;">
                            <div id="live-announcement-text" style="white-space: pre-wrap; line-height: 1.4; letter-spacing: 0.5px; flex:1; min-width:0; font-weight: 500; max-height: calc(1.4em * 2); overflow-y: auto; overflow-x: hidden; padding-right: 2px;"></div>
                        </div>
                        <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
                            <button type="button" class="live-announcement-action" title="关闭公告" aria-label="关闭公告" onclick="event.stopPropagation(); closeLiveAnnouncement();"><span class="ui-glyph ui-glyph-close" aria-hidden="true"></span></button>
                        </div>
                    </div>
                `;
            }

            return announcementBar;
        }

        function resetAnnouncementBar() {
            updateLiveAnnouncement = null;
            const announcementBar = document.getElementById('live-announcement-bar');
            const textEl = document.getElementById('live-announcement-text');

            if (textEl) {
                textEl.replaceChildren();
            }

            if (announcementBar) {
                announcementBar.style.display = 'none';
                announcementBar.scrollTop = 0;
            }
        }

        function resetRankContainer() {
            const rankContainer = document.getElementById('live-rank-container');
            const rankList = document.getElementById('live-rank-list');
            const rankArrow = document.getElementById('rank-panel-arrow');

            if (rankList) {
                rankList.style.display = 'none';
                rankList.replaceChildren();
            }

            if (rankArrow) {
                rankArrow.style.transform = 'rotate(0deg)';
            }

            if (rankContainer) {
                rankContainer.style.display = 'none';
            }
        }

        function ensureRankContainer(comboWrapper) {
            let rankContainer = document.getElementById('live-rank-container');
            if (!rankContainer) {
                rankContainer = document.createElement('div');
                rankContainer.id = 'live-rank-container';
            }

            if (comboWrapper) {
                comboWrapper.appendChild(rankContainer);
            }

            if (rankContainer) {
                rankContainer.style.cssText = 'display: none; background: transparent; border-top: 1px solid rgba(128,128,128,0.2);';
                rankContainer.innerHTML = `
                    <div onclick="toggleRankPanel()" style="padding: 10px 15px; display: flex; justify-content: space-between; align-items: center; cursor: pointer; background: var(--input-bg); user-select: none;">
                        <div style="display: flex; align-items: center;">
                            <span style="font-weight: bold; margin-right: 10px;">贡献榜</span>
                        </div>
                        <div style="display: flex; align-items: center; gap: 8px;">
                            <button type="button" class="live-rank-header-button live-rank-compact" onclick="event.stopPropagation(); fetchLiveRank();" title="刷新贡献榜" aria-label="刷新贡献榜"><span class="ui-glyph ui-glyph-refresh" aria-hidden="true"></span></button>
                            <span id="rank-panel-arrow" style="display: inline-block; font-size: 12px; color: #999; transition: transform 0.2s; transform: rotate(0deg);"><span class="ui-glyph ui-glyph-down" aria-hidden="true"></span></span>
                        </div>
                    </div>
                    <div id="live-rank-list" style="display: none; padding: 10px; border-top: 1px solid var(--border); background: var(--bg); max-height: 250px; overflow-y: auto;"></div>
                `;
            }

            return rankContainer;
        }

        function isMeet48Playback(mode, item) {
            return mode === 'meet-live' || mode === 'meet-vod' || item?.source === 'meet48';
        }

        function isLivePlaybackMode(mode, item) {
            return mode === 'live' || mode === 'meet-live' || (item?.source === 'meet48' && mode !== 'meet-vod');
        }

        function getMeet48StreamUrl(content) {
            if (!content) return '';
            if (content.playStreamPath) return content.playStreamPath;
            if (content.streamPath) return content.streamPath;
            if (Array.isArray(content.playStreams)) {
                const stream = content.playStreams.find(item => item && item.streamPath) || content.playStreams[0];
                return stream?.streamPath || '';
            }
            return '';
        }

        function normalizePlaybackUrl(url) {
            const value = String(url || '').trim();
            if (!value || !/^https?:\/\//i.test(value)) return value;

            try {
                const parsed = new URL(value);
                const hostname = parsed.hostname.toLowerCase();
                if (parsed.protocol === 'http:' && (hostname === '48.cn' || hostname.endsWith('.48.cn'))) {
                    parsed.protocol = 'https:';
                    return parsed.href;
                }
            } catch (error) {
                window.YayaRendererUtils.reportIgnoredError(error, 'player-core:normalize-playback-url');
            }

            return value;
        }

        async function readRemoteMediaSignature(url, byteCount = 16) {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), MEDIA_SIGNATURE_TIMEOUT_MS);
            let reader = null;

            try {
                const response = await fetch(url, {
                    method: 'GET',
                    headers: {
                        Range: `bytes=0-${Math.max(0, byteCount - 1)}`
                    },
                    cache: 'no-store',
                    credentials: 'omit',
                    signal: controller.signal
                });

                if (!response.ok) return null;

                if (!response.body || typeof response.body.getReader !== 'function') {
                    const contentLength = Number(response.headers.get('content-length'));
                    if (Number.isFinite(contentLength) && contentLength > 4096) return null;
                    return new Uint8Array(await response.arrayBuffer()).slice(0, byteCount);
                }

                reader = response.body.getReader();
                const bytes = [];
                while (bytes.length < byteCount) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    for (const byte of value) {
                        bytes.push(byte);
                        if (bytes.length >= byteCount) break;
                    }
                }
                return Uint8Array.from(bytes);
            } finally {
                clearTimeout(timeout);
                if (reader) {
                    try {
                        await reader.cancel();
                    } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:cancel-media-signature-read'); }
                }
            }
        }

        async function detectMediaPlaybackType(url) {
            const normalizedUrl = String(url || '').trim();
            if (!normalizedUrl) return '';
            if (/\.flv(?:$|[?#])/i.test(normalizedUrl)) return 'flv';
            if (/\.m3u8(?:$|[?#])/i.test(normalizedUrl)) return 'm3u8';
            if (!/^https?:\/\//i.test(normalizedUrl)) return '';

            if (detectedMediaTypeCache.has(normalizedUrl)) {
                return detectedMediaTypeCache.get(normalizedUrl);
            }

            try {
                const signature = await readRemoteMediaSignature(normalizedUrl);
                const detectedType = signature
                    && signature.length >= 3
                    && signature[0] === 0x46
                    && signature[1] === 0x4c
                    && signature[2] === 0x56
                    ? 'flv'
                    : '';

                if (detectedType) {
                    setDetectedMediaTypeCache(normalizedUrl, detectedType);
                    console.info('[播放器] 检测到扩展名与内容不一致，按 FLV 点播加载');
                }
                return detectedType;
            } catch (error) {
                if (error?.name !== 'AbortError') {
                    window.YayaRendererUtils.reportIgnoredError(error, 'player-core:detect-media-type');
                }
                return '';
            }
        }

        async function switchToCompatVodPlayback(video, videoUrl, player, reason = '', playbackState = {}) {
            if (!video || video.yayaCompatFallbackStarted) return;
            if (window.desktop?.platform === 'web') return;

            const currentArt = getArt();
            if (!currentArt || currentArt.video !== video) return;
            const savedResumeAt = Number(playbackState.resumeAt);
            const resumeAt = Math.max(0, Number.isFinite(savedResumeAt) ? savedResumeAt : (Number(video.currentTime) || 0));
            const shouldResumePlayback = typeof playbackState.shouldResumePlayback === 'boolean'
                ? playbackState.shouldResumePlayback
                : !video.paused && !video.ended;
            video.yayaCompatFallbackStarted = true;

            if (video.yayaCompatFallbackTimer) {
                clearTimeout(video.yayaCompatFallbackTimer);
                video.yayaCompatFallbackTimer = null;
            }

            try {
                if (currentArt.notice) {
                    currentArt.notice.show = `旧版视频加载较慢，正在切换兼容模式${statusDots}`;
                }
                if (player) {
                    try { player.unload(); } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:compat-unload'); }
                    try { player.detachMediaElement(); } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:compat-detach'); }
                    try { player.destroy(); } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:compat-destroy'); }
                }
                video.mpegts = null;

                const result = await ipcRenderer.invoke('prepare-compat-vod', videoUrl);
                const latestArt = getArt();
                if (!latestArt || latestArt.video !== video) {
                    if (result?.url) {
                        void ipcRenderer.invoke('release-compat-vod', result.url).catch(() => {});
                    }
                    return;
                }
                if (!result?.url) return;

                video.yayaCompatVodUrl = result.url;
                video.src = result.url;
                video.load();
                if (resumeAt > 0) {
                    await restoreCompatVodPosition(video, resumeAt);
                }
                if (getArt() !== latestArt || latestArt.video !== video) return;
                if (shouldResumePlayback) {
                    await video.play().catch((error) => {
                        window.YayaRendererUtils.reportIgnoredError(error, 'player-core:compat-autoplay');
                    });
                }
                if (latestArt.notice) latestArt.notice.show = '已切换兼容播放';
            } catch (error) {
                console.error('[播放器] 兼容播放失败:', reason, error);
                if (typeof showToast === 'function') {
                    showToast(error?.message || '旧版直播兼容播放失败');
                }
            }
        }

        function restoreCompatVodPosition(video, resumeAt) {
            const requestedTime = Math.max(0, Number(resumeAt) || 0);
            if (!video || requestedTime <= 0) return Promise.resolve();

            return new Promise((resolve) => {
                const metadataReady = video.readyState >= HTMLMediaElement.HAVE_METADATA;
                let seekStarted = false;
                let settled = false;
                let timeout = null;

                const cleanup = () => {
                    video.removeEventListener('loadedmetadata', handleMetadata);
                    video.removeEventListener('seeked', finish);
                    video.removeEventListener('error', finish);
                    if (timeout) clearTimeout(timeout);
                    timeout = null;
                };
                const finish = () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve();
                };
                const handleMetadata = () => {
                    if (seekStarted) return;
                    seekStarted = true;
                    const duration = Number(video.duration);
                    const targetTime = Number.isFinite(duration) && duration > 0
                        ? Math.min(requestedTime, Math.max(0, duration - 0.25))
                        : requestedTime;

                    try {
                        if (Math.abs((Number(video.currentTime) || 0) - targetTime) < 0.1) {
                            finish();
                            return;
                        }
                        video.addEventListener('seeked', finish, { once: true });
                        video.currentTime = targetTime;
                    } catch (error) {
                        window.YayaRendererUtils.reportIgnoredError(error, 'player-core:compat-restore-position');
                        finish();
                    }
                };

                video.addEventListener('loadedmetadata', handleMetadata, { once: true });
                video.addEventListener('error', finish, { once: true });
                timeout = setTimeout(finish, 10000);
                if (metadataReady) handleMetadata();
            });
        }

        function isSafariWebRuntime() {
            if (window.desktop?.platform !== 'web') return false;
            const ua = String(navigator.userAgent || '');
            const isIOS = /iPhone|iPad|iPod/i.test(ua)
                || (/Macintosh/i.test(ua) && Number(navigator.maxTouchPoints) > 1);
            const isDesktopSafari = /Safari/i.test(ua) && !/Chrome|Chromium|Edg|OPR|Android/i.test(ua);
            return isIOS || isDesktopSafari;
        }

        function isIPhoneWebRuntime() {
            if (window.desktop?.platform !== 'web') return false;
            return /iPhone|iPod/i.test(String(navigator.userAgent || ''));
        }

        function canUseNativeHls(video) {
            if (!video || typeof video.canPlayType !== 'function') return false;
            return Boolean(
                video.canPlayType('application/vnd.apple.mpegurl') ||
                video.canPlayType('application/x-mpegURL')
            );
        }

        function installSafariVodVisibilityResync(video) {
            if (!video || !isSafariWebRuntime()) return null;
            let disposed = false;
            let hiddenAt = 0;
            let lastPlayingAt = 0;
            let wasPlayingBeforeHidden = false;
            let pendingResyncUntil = 0;
            let rafId = 0;

            const isInPiP = () => video.webkitPresentationMode === 'picture-in-picture'
                || document.pictureInPictureElement === video;

            const performResync = () => {
                rafId = 0;
                if (disposed || video.ended || video.seeking || isInPiP()) return;
                if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
                if (video.hls && typeof video.hls.startLoad === 'function') {
                    try { video.hls.startLoad(); } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:safari-hls-resume'); }
                }
                const currentTime = Number(video.currentTime);
                const duration = Number(video.duration);
                if (!Number.isFinite(currentTime) || currentTime <= 0) return;
                if (Number.isFinite(duration) && duration > 0 && currentTime >= duration - 0.1) return;
                try {
                    video.currentTime = currentTime;
                } catch (error) {
                    window.YayaRendererUtils.reportIgnoredError(error, 'player-core:safari-vod-resync');
                }
            };

            const scheduleResync = () => {
                if (rafId) cancelAnimationFrame(rafId);
                rafId = requestAnimationFrame(performResync);
            };

            const markHidden = () => {
                if (disposed || hiddenAt) return;
                hiddenAt = Date.now();
                wasPlayingBeforeHidden = (!video.paused && !video.ended)
                    || (!video.ended && Date.now() - lastPlayingAt < 1200);
            };

            const handleVisibilityChange = () => {
                if (disposed) return;
                if (document.visibilityState === 'hidden') {
                    markHidden();
                    return;
                }
                if (document.visibilityState !== 'visible' || !hiddenAt) return;
                const awayMs = Date.now() - hiddenAt;
                const shouldAutoResume = wasPlayingBeforeHidden && video.paused && !video.ended && !isInPiP();
                hiddenAt = 0;
                wasPlayingBeforeHidden = false;
                if (shouldAutoResume) {
                    pendingResyncUntil = awayMs >= 1500 ? Date.now() + 15000 : 0;
                    void video.play().catch(() => {});
                    return;
                }
                if (awayMs < 1500 || isInPiP()) return;
                if (!video.paused && !video.ended) {
                    pendingResyncUntil = 0;
                    scheduleResync();
                } else if (!video.ended) {
                    pendingResyncUntil = Date.now() + 15000;
                }
            };

            const handlePlaying = () => {
                if (disposed) return;
                lastPlayingAt = Date.now();
                if (!pendingResyncUntil) return;
                const active = Date.now() <= pendingResyncUntil;
                pendingResyncUntil = 0;
                if (active) scheduleResync();
            };

            const handleTimeUpdate = () => {
                if (!disposed && !video.paused && !video.ended) {
                    lastPlayingAt = Date.now();
                }
            };

            document.addEventListener('visibilitychange', handleVisibilityChange);
            window.addEventListener('pagehide', markHidden);
            video.addEventListener('playing', handlePlaying);
            video.addEventListener('timeupdate', handleTimeUpdate);

            return () => {
                if (disposed) return;
                disposed = true;
                if (rafId) cancelAnimationFrame(rafId);
                rafId = 0;
                document.removeEventListener('visibilitychange', handleVisibilityChange);
                window.removeEventListener('pagehide', markHidden);
                video.removeEventListener('playing', handlePlaying);
                video.removeEventListener('timeupdate', handleTimeUpdate);
            };
        }

        function cleanupAttachedHls(video) {
            if (!video) return;

            if (typeof video.yayaHlsCleanup === 'function') {
                video.yayaHlsCleanup();
                return;
            }

            if (video.hls && typeof video.hls.destroy === 'function') {
                try {
                    video.hls.destroy();
                } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:hls-destroy'); }
            }
            video.hls = null;
        }

        function attachStableHls(video, videoUrl, isLiveContent) {
            const isVodPlayback = !isLiveContent;
            const isWebLivePlayback = isLiveContent && window.desktop?.platform === 'web';
            const resumeAt = isLiveContent
                ? 0
                : Math.max(0, Number(video.yayaHlsResumeAt) || Number(video.currentTime) || 0);
            const shouldResumePlayback = Boolean(video.yayaHlsShouldResume)
                || (!video.paused && !video.ended);
            cleanupAttachedHls(video);

            let stallRecoverCount = 0;
            let stallRecoverTimer = null;
            let initialLoadTimer = null;
            let reloadTimer = null;
            let lastRecoverAt = 0;
            let sourceLoaded = false;
            let hasPlayableMedia = false;
            let disposed = false;
            let lastPlaybackPosition = resumeAt;

            const clearReloadTimers = () => {
                clearTimeout(initialLoadTimer);
                clearTimeout(reloadTimer);
                initialLoadTimer = null;
                reloadTimer = null;
            };

            const rememberPlaybackState = () => {
                if (!isLiveContent) {
                    if (isVodPlayback) {
                        const currentTime = Number(video.currentTime);
                        if (Number.isFinite(currentTime) && currentTime >= 0) {
                            lastPlaybackPosition = currentTime;
                        }
                        video.yayaHlsResumeAt = Math.max(0, lastPlaybackPosition || 0);
                    } else {
                        video.yayaHlsResumeAt = Math.max(
                            0,
                            Number(video.yayaHlsResumeAt) || 0,
                            Number(video.currentTime) || 0,
                            resumeAt || 0
                        );
                    }
                }
                video.yayaHlsShouldResume = Boolean(video.yayaHlsShouldResume)
                    || shouldResumePlayback
                    || (!video.paused && !video.ended);
            };

            const scheduleFullReload = (reason = 'fatal error', delay = 800) => {
                if (disposed || reloadTimer) return;

                const attempts = Math.max(0, Number(video.yayaHlsRecoveryAttempts) || 0);
                if (attempts >= HLS_RELOAD_MAX_ATTEMPTS) {
                    console.error(`[播放器] HLS ${reason}，已达到自动重载上限`);
                    return;
                }

                rememberPlaybackState();
                video.yayaHlsRecoveryAttempts = attempts + 1;
                reloadTimer = setTimeout(() => {
                    reloadTimer = null;
                    if (disposed || video.hls !== hls) return;

                    const currentArt = getArt();
                    if (!currentArt || currentArt.video !== video) return;

                    console.warn(`[播放器] HLS ${reason}，重建播放器 #${attempts + 1}`);
                    cleanupAttachedHls(video);
                    currentArt.url = videoUrl;
                }, Math.max(0, Number(delay) || 0));
            };

            const recoverFromStall = (reason = 'stalled') => {
                if (disposed || !video || video.paused || video.ended) return;
                const now = Date.now();
                if (now - lastRecoverAt < 1200) return;
                lastRecoverAt = now;
                stallRecoverCount += 1;

                const resumeAt = Math.max(0, Number(video.currentTime) || 0);

                try {
                    hls.stopLoad();
                    hls.startLoad(Math.max(0, resumeAt - 1));
                } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'src/renderer/player-core-feature.js'); }

                if (stallRecoverCount % 2 === 0) {
                    try {
                        hls.recoverMediaError();
                    } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'src/renderer/player-core-feature.js'); }
                }

                if (stallRecoverCount === 3) {
                    try {
                        hls.detachMedia();
                        hls.attachMedia(video);
                        hls.startLoad(Math.max(0, resumeAt - 1));
                        if (Number.isFinite(resumeAt)) video.currentTime = resumeAt;
                    } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:hls-reattach'); }
                }

                console.warn(`[播放器] HLS ${reason}，尝试自动恢复 #${stallRecoverCount}`);
                if (stallRecoverCount < 5) {
                    clearTimeout(stallRecoverTimer);
                    stallRecoverTimer = setTimeout(() => {
                        if (video && !video.paused && !video.ended && video.readyState < 3) {
                            recoverFromStall('persistent stall');
                        }
                    }, 2500);
                }
            };

            const scheduleStallRecovery = (reason) => {
                if (!hasPlayableMedia || !isLiveContent || isWebLivePlayback) return;
                clearTimeout(stallRecoverTimer);
                stallRecoverTimer = setTimeout(() => {
                    if (video && !video.paused && !video.ended && video.readyState < 3) {
                        recoverFromStall(reason);
                    }
                }, 1800);
            };

            const clearStallRecovery = () => {
                clearTimeout(stallRecoverTimer);
                stallRecoverTimer = null;
                stallRecoverCount = 0;
            };

            const hls = new window.Hls({
                enableWorker: true,
                progressive: isVodPlayback ? false : true,
                lowLatencyMode: isLiveContent && !isWebLivePlayback,
                liveSyncDuration: isWebLivePlayback ? 8 : undefined,
                liveMaxLatencyDuration: isWebLivePlayback ? 24 : undefined,
                liveSyncDurationCount: isLiveContent && !isWebLivePlayback ? 3 : undefined,
                liveMaxLatencyDurationCount: isLiveContent && !isWebLivePlayback ? 6 : undefined,
                startFragPrefetch: !isLiveContent,
                backBufferLength: isLiveContent ? 30 : 90,
                maxBufferLength: isLiveContent ? 30 : 90,
                maxMaxBufferLength: isLiveContent ? 60 : 180,
                maxBufferSize: 128 * 1000 * 1000,
                maxBufferHole: isVodPlayback ? 0.5 : 0.1,
                highBufferWatchdogPeriod: isVodPlayback ? 1 : 2,
                nudgeMaxRetry: isVodPlayback ? 5 : 3,
                manifestLoadPolicy: {
                    default: {
                        maxTimeToFirstByteMs: 4000,
                        maxLoadTimeMs: 10000,
                        timeoutRetry: {
                            maxNumRetry: 3,
                            retryDelayMs: 300,
                            maxRetryDelayMs: 2000,
                            backoff: 'linear'
                        },
                        errorRetry: {
                            maxNumRetry: 3,
                            retryDelayMs: 500,
                            maxRetryDelayMs: 4000,
                            backoff: 'linear'
                        }
                    }
                },
                playlistLoadPolicy: {
                    default: {
                        maxTimeToFirstByteMs: 4000,
                        maxLoadTimeMs: 10000,
                        timeoutRetry: {
                            maxNumRetry: 3,
                            retryDelayMs: 300,
                            maxRetryDelayMs: 2000,
                            backoff: 'linear'
                        },
                        errorRetry: {
                            maxNumRetry: 3,
                            retryDelayMs: 500,
                            maxRetryDelayMs: 4000,
                            backoff: 'linear'
                        }
                    }
                },
                fragLoadPolicy: {
                    default: {
                        maxTimeToFirstByteMs: isVodPlayback ? 60000 : 4000,
                        maxLoadTimeMs: isVodPlayback ? 60000 : 15000,
                        timeoutRetry: {
                            maxNumRetry: isVodPlayback ? 6 : 4,
                            retryDelayMs: isVodPlayback ? 1000 : 300,
                            maxRetryDelayMs: isVodPlayback ? 64000 : 2500,
                            backoff: 'linear'
                        },
                        errorRetry: {
                            maxNumRetry: isVodPlayback ? 6 : 5,
                            retryDelayMs: isVodPlayback ? 1000 : 500,
                            maxRetryDelayMs: isVodPlayback ? 64000 : 5000,
                            backoff: 'linear'
                        }
                    }
                }
            });

            if (window.Hls.Events && window.Hls.ErrorTypes) {
                hls.on(window.Hls.Events.ERROR, (_event, data) => {
                    if (!data) return;

                    if (!data.fatal) {
                        if (data.details === 'bufferStalledError' || data.details === 'bufferNudgeOnStall') {
                            scheduleStallRecovery(data.details);
                        }
                        return;
                    }

                    if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
                        try {
                            hls.startLoad();
                        } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:hls-network-recover'); }
                        scheduleFullReload(data.details || 'network error', hasPlayableMedia ? 2500 : 1200);
                    } else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
                        try {
                            hls.recoverMediaError();
                        } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:hls-media-recover'); }
                        scheduleFullReload(data.details || 'media error', 1800);
                    } else {
                        scheduleFullReload(data.details || data.type || 'fatal error', 300);
                    }
                });
            }

            video.preservesPitch = true;
            video.mozPreservesPitch = true;
            video.webkitPreservesPitch = true;
            const handleWaiting = () => scheduleStallRecovery('waiting');
            const handleStalled = () => scheduleStallRecovery('stalled');
            const rememberCurrentPosition = () => {
                if (!isVodPlayback) return;
                const currentTime = Number(video.currentTime);
                if (Number.isFinite(currentTime) && currentTime >= 0) {
                    lastPlaybackPosition = currentTime;
                }
            };
            const handleSeeking = () => {
                if (!isVodPlayback) return;
                rememberCurrentPosition();
                const seekTarget = Math.max(0, lastPlaybackPosition || 0);
                video.yayaHlsResumeAt = seekTarget;
                clearStallRecovery();
            };
            const handleSeeked = () => {
                if (!isVodPlayback) return;
                rememberCurrentPosition();
                const seekTarget = Math.max(0, lastPlaybackPosition || 0);
                video.yayaHlsResumeAt = seekTarget;
            };
            const restorePlaybackPosition = () => {
                if (isLiveContent || resumeAt <= 0) return;
                const duration = Number(video.duration);
                const targetTime = Number.isFinite(duration) && duration > 0
                    ? Math.min(resumeAt, Math.max(0, duration - 0.25))
                    : resumeAt;
                try {
                    video.currentTime = targetTime;
                } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:hls-restore-position'); }
            };
            const markPlayable = () => {
                if (disposed) return;
                hasPlayableMedia = true;
                clearStallRecovery();
                clearReloadTimers();
                video.yayaHlsRecoveryAttempts = 0;
                video.yayaHlsResumeAt = 0;
                video.yayaHlsShouldResume = false;
                if (shouldResumePlayback && video.paused) {
                    video.play().catch((error) => {
                        window.YayaRendererUtils.reportIgnoredError(error, 'player-core:hls-resume');
                    });
                }
            };
            if (isVodPlayback) {
                video.addEventListener('timeupdate', rememberCurrentPosition);
                video.addEventListener('seeking', handleSeeking);
                video.addEventListener('seeked', handleSeeked);
            }
            video.addEventListener('waiting', handleWaiting);
            video.addEventListener('stalled', handleStalled);
            video.addEventListener('loadedmetadata', restorePlaybackPosition);
            video.addEventListener('loadeddata', markPlayable);
            video.addEventListener('playing', markPlayable);
            video.addEventListener('canplay', markPlayable);

            const loadSourceAfterAttach = () => {
                if (sourceLoaded) return;
                sourceLoaded = true;
                hls.loadSource(videoUrl);
            };
            if (window.Hls.Events?.MEDIA_ATTACHED) {
                hls.once(window.Hls.Events.MEDIA_ATTACHED, loadSourceAfterAttach);
            }
            hls.attachMedia(video);
            if (!window.Hls.Events?.MEDIA_ATTACHED) loadSourceAfterAttach();
            video.hls = hls;
            const cleanup = () => {
                if (disposed) return;
                disposed = true;
                clearStallRecovery();
                clearReloadTimers();
                if (isVodPlayback) {
                    video.removeEventListener('timeupdate', rememberCurrentPosition);
                    video.removeEventListener('seeking', handleSeeking);
                    video.removeEventListener('seeked', handleSeeked);
                }
                video.removeEventListener('waiting', handleWaiting);
                video.removeEventListener('stalled', handleStalled);
                video.removeEventListener('loadedmetadata', restorePlaybackPosition);
                video.removeEventListener('loadeddata', markPlayable);
                video.removeEventListener('playing', markPlayable);
                video.removeEventListener('canplay', markPlayable);
                try {
                    hls.destroy();
                } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:hls-cleanup'); }
                if (video.hls === hls) video.hls = null;
                if (video.yayaHlsCleanup === cleanup) video.yayaHlsCleanup = null;
            };
            video.yayaHlsCleanup = cleanup;
            initialLoadTimer = setTimeout(() => {
                if (!disposed && !hasPlayableMedia && video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
                    scheduleFullReload('首次加载超时', 0);
                }
            }, HLS_INITIAL_LOAD_TIMEOUT_MS);
            return hls;
        }

        function installArtLiveRecovery(art, sourceUrl, title, chatroomId, vodDanmuData, options = {}) {
            if (!art?.video) return;
            const video = art.video;
            const liveId = String(options.liveId || '');
            const isCurrent = options.isCurrent;
            const streamType = String(options.streamType || '');
            const stallRecoveryDelay = streamType === 'm3u8' && window.desktop?.platform === 'web'
                ? WEB_HLS_STALL_RECOVERY_DELAY
                : LIVE_STALL_RECOVERY_DELAY;
            const isSocketLive = options.isSocketLive === true;
            let disconnectReason = '';
            let disconnectTimer = null;
            let hasPlayed = false;
            let recoveryAttempt = Math.max(0, Number(options.autoRecoveryAttempt) || 0);
            let disposed = false;
            let recovering = false;
            let stallTimer = null;
            let lastVideoTime = Number(video.currentTime) || 0;
            let lastProgressAt = Date.now();
            let stableProgressStartedAt = 0;

            const clearStallTimer = () => {
                if (!stallTimer) return;
                clearTimeout(stallTimer);
                stallTimer = null;
            };

            const showNotice = (message) => {
                try {
                    if (art.notice) art.notice.show = message;
                } catch (error) { window.YayaRendererUtils.reportIgnoredError(error, 'player-core:art-live-notice'); }
            };

            const reloadLive = async (reason = '播放停滞') => {
                if (disposed || recovering || !isCurrent() || getArt() !== art || !isLivePlayerViewOpen()) return;
                recovering = true;
                clearStallTimer();
                const nextAttempt = recoveryAttempt + 1;
                console.warn(`[ArtPlayer 直播] ${reason}，自动重新加载 #${nextAttempt}`);
                showNotice(`直播卡顿，正在自动重新加载${statusEllipsis}`);
                await startPlayer(sourceUrl, title, true, chatroomId, vodDanmuData, {
                    clearAuxPanels: false,
                    autoRecoveryAttempt: nextAttempt,
                    liveId,
                    isCurrent
                });
            };

            const isPausedByUser = () => video.paused && !video.ended && (hasPlayed || video.currentTime > 0);
            const scheduleDisconnectRecovery = () => {
                if (!disconnectReason || disposed || recovering || disconnectTimer || isPausedByUser()) return;
                clearStallTimer();
                const delay = recoveryAttempt ? getLiveReconnectDelay(recoveryAttempt) : 1000;
                disconnectTimer = setTimeout(() => {
                    disconnectTimer = null;
                    if (!isPausedByUser()) void reloadLive(disconnectReason);
                }, delay);
            };
            const reportFailure = reason => {
                if (!isSocketLive) return void reloadLive(reason);
                disconnectReason = reason;
                scheduleDisconnectRecovery();
            };
            const handleEnded = () => {
                if (isSocketLive) reportFailure('直播连接已断开');
            };

            const markPlaybackProgress = () => {
                if (disposed) return;
                const currentTime = Number(video.currentTime) || 0;
                const now = Date.now();
                if (currentTime > lastVideoTime + 0.03) {
                    if (!stableProgressStartedAt) stableProgressStartedAt = now;
                    if (now - stableProgressStartedAt >= 10000) recoveryAttempt = 0;
                    lastVideoTime = currentTime;
                    lastProgressAt = now;
                    clearStallTimer();
                }
            };

            const scheduleStallRecovery = (reason = '缓冲超时') => {
                if (disposed || recovering || disconnectReason || stallTimer || video.paused || video.ended) return;
                stallTimer = setTimeout(() => {
                    stallTimer = null;
                    if (disposed || video.paused || video.ended) return;
                    const stalledFor = Date.now() - lastProgressAt;
                    if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || stalledFor >= stallRecoveryDelay) {
                        void reloadLive(reason);
                    }
                }, stallRecoveryDelay);
            };

            const handlePlaying = () => {
                hasPlayed = true;
                lastProgressAt = Date.now();
                stableProgressStartedAt = lastProgressAt;
                clearStallTimer();
            };
            const handleWaiting = () => scheduleStallRecovery('持续缓冲');
            const handleStalled = () => scheduleStallRecovery('视频流停滞');
            const handleError = () => reportFailure('播放错误');
            const handleFatalStreamError = event => reportFailure(event?.detail?.message || '直播流错误');

            video.addEventListener('play', scheduleDisconnectRecovery);
            video.addEventListener('ended', handleEnded);
            video.addEventListener('timeupdate', markPlaybackProgress);
            video.addEventListener('playing', handlePlaying);
            video.addEventListener('waiting', handleWaiting);
            video.addEventListener('stalled', handleStalled);
            video.addEventListener('error', handleError);
            video.addEventListener('yaya:live-stream-error', handleFatalStreamError);
            if (video.yayaPendingLiveStreamError) {
                const pendingError = String(video.yayaPendingLiveStreamError);
                video.yayaPendingLiveStreamError = '';
                setTimeout(() => reportFailure(pendingError), 0);
            }

            const stopLiveCatchUp = streamType === 'flv'
                ? window.YayaRendererFeatures.startFlvLiveCatchUp(video)
                : null;

            const liveHealthTimer = setInterval(() => {
                if (disposed || recovering || getArt() !== art || !isLivePlayerViewOpen()) return;
                if (disconnectReason) {
                    scheduleDisconnectRecovery();
                    return;
                }
                if (video.paused || video.ended) {
                    lastProgressAt = Date.now();
                    lastVideoTime = Number(video.currentTime) || 0;
                    stableProgressStartedAt = 0;
                    clearStallTimer();
                    return;
                }
                markPlaybackProgress();
                if (Date.now() - lastProgressAt >= stallRecoveryDelay) {
                    void reloadLive('播放时间停止推进');
                }
            }, 2000);

            art.yayaLiveCleanup = () => {
                if (disposed) return;
                disposed = true;
                clearStallTimer();
                stopLiveCatchUp?.();
                clearInterval(liveHealthTimer);
                clearTimeout(disconnectTimer);
                video.removeEventListener('play', scheduleDisconnectRecovery);
                video.removeEventListener('ended', handleEnded);
                video.removeEventListener('timeupdate', markPlaybackProgress);
                video.removeEventListener('playing', handlePlaying);
                video.removeEventListener('waiting', handleWaiting);
                video.removeEventListener('stalled', handleStalled);
                video.removeEventListener('error', handleError);
                video.removeEventListener('yaya:live-stream-error', handleFatalStreamError);
                video.yayaPendingLiveStreamError = '';
            };
        }

        function configurePlayerLayout(mode) {
            const onlineWrapper = document.getElementById('current-live-online-wrapper');
            const onlineCount = document.getElementById('current-live-online');
            if (onlineWrapper) onlineWrapper.style.display = mode === 'live' ? 'flex' : 'none';
            if (onlineCount && mode !== 'live') onlineCount.textContent = '--';
            const splitLayout = document.getElementById('player-split-layout');
            const timelineWrapper = document.getElementById('danmu-timeline-wrapper');
            const liveDanmuWrapper = document.getElementById('live-danmu-list-wrapper');
            const playerArea = document.getElementById('live-player-area');
            const rightWrapper = document.getElementById('player-right-column');
            const comboWrapper = document.getElementById('player-combo-wrapper');
            const playerView = document.getElementById('live-player-view');
            const isMobileLayout = window.matchMedia
                ? window.matchMedia('(max-width: 768px)').matches
                : window.innerWidth <= 768;

            if (!splitLayout || !playerView) return;

            const isLiveMode = mode === 'live'
                || mode === 'meet-live'
                || mode === 'open-live';
            const usesFullWidthLayout = mode === 'open-live-record'
                || mode === 'performance-record';

            for (const button of document.querySelectorAll('#btn-live-rank-refresh, #live-rank-container .live-rank-compact')) {
                button.style.display = isLiveMode ? '' : 'none';
            }

            if (isLiveMode) {
                splitLayout.style.flexDirection = isMobileLayout ? 'column' : 'row';
                splitLayout.style.alignItems = 'stretch';
                if (timelineWrapper) timelineWrapper.style.display = 'none';
                if (liveDanmuWrapper) liveDanmuWrapper.style.display = 'flex';

                if (rightWrapper) {
                    rightWrapper.style.width = isMobileLayout ? '100%' : 'auto';
                    rightWrapper.style.maxWidth = 'none';
                    rightWrapper.style.margin = '0';
                    rightWrapper.style.overflowY = isMobileLayout ? 'visible' : 'auto';
                    rightWrapper.style.paddingRight = isMobileLayout ? '0' : '5px';
                    rightWrapper.style.paddingBottom = '0';
                    rightWrapper.style.height = isMobileLayout ? 'auto' : '100%';
                }

                playerView.style.flex = '1';
                playerView.style.height = 'auto';
                playerView.style.minHeight = '0';
                playerView.style.setProperty('overflow', isMobileLayout ? 'visible' : 'hidden', 'important');

                if (comboWrapper) {
                    comboWrapper.style.flex = isMobileLayout ? 'none' : '1 0 auto';
                    comboWrapper.style.height = 'auto';
                    comboWrapper.style.width = isMobileLayout ? '100%' : '';
                    comboWrapper.style.maxWidth = '';
                    comboWrapper.style.margin = '';
                }
                if (playerArea) {
                    playerArea.style.flex = isMobileLayout ? 'none' : '1 0 auto';
                    playerArea.style.height = isMobileLayout ? 'min(68svh, 720px)' : 'auto';
                    playerArea.style.width = isMobileLayout ? '100%' : '';
                    playerArea.style.maxHeight = '';
                    playerArea.style.aspectRatio = 'auto';
                    playerArea.style.minHeight = isMobileLayout ? '0' : '300px';
                }
            } else if (usesFullWidthLayout) {
                splitLayout.style.flexDirection = 'column';
                splitLayout.style.alignItems = 'stretch';
                if (timelineWrapper) timelineWrapper.style.display = 'none';
                if (liveDanmuWrapper) liveDanmuWrapper.style.display = 'none';

                if (rightWrapper) {
                    rightWrapper.style.width = '100%';
                    rightWrapper.style.maxWidth = '1200px';
                    rightWrapper.style.margin = '0 auto';
                    rightWrapper.style.overflowY = 'visible';
                    rightWrapper.style.paddingRight = '0';
                    rightWrapper.style.paddingBottom = '0';
                    rightWrapper.style.height = 'auto';
                }

                playerView.style.flex = '1';
                playerView.style.height = 'auto';
                playerView.style.minHeight = '0';
                playerView.style.setProperty('overflow', 'visible', 'important');

                if (comboWrapper) {
                    comboWrapper.style.flex = 'none';
                    comboWrapper.style.height = 'auto';
                    comboWrapper.style.width = isMobileLayout ? '100%' : '';
                    comboWrapper.style.maxWidth = '';
                    comboWrapper.style.margin = '';
                }
                if (playerArea) {
                    playerArea.style.flex = 'none';
                    playerArea.style.height = isMobileLayout ? 'min(68svh, 720px)' : 'auto';
                    playerArea.style.width = isMobileLayout ? '100%' : '';
                    playerArea.style.maxHeight = '';
                    playerArea.style.aspectRatio = isMobileLayout ? 'auto' : '16 / 9';
                    playerArea.style.minHeight = isMobileLayout ? '0' : '350px';
                }
            } else {
                splitLayout.style.flexDirection = isMobileLayout ? 'column' : 'row';
                splitLayout.style.alignItems = 'stretch';
                if (timelineWrapper) timelineWrapper.style.display = 'flex';
                if (liveDanmuWrapper) liveDanmuWrapper.style.display = 'none';

                if (rightWrapper) {
                    rightWrapper.style.width = isMobileLayout ? '100%' : 'auto';
                    rightWrapper.style.maxWidth = 'none';
                    rightWrapper.style.margin = '0';
                    rightWrapper.style.overflowY = isMobileLayout ? 'visible' : 'auto';
                    rightWrapper.style.paddingRight = isMobileLayout ? '0' : '5px';
                    rightWrapper.style.paddingBottom = '0';
                    rightWrapper.style.height = isMobileLayout ? 'auto' : '100%';
                }

                playerView.style.flex = '1';
                playerView.style.height = 'auto';
                playerView.style.minHeight = '0';
                playerView.style.setProperty('overflow', isMobileLayout ? 'visible' : 'hidden', 'important');

                if (comboWrapper) {
                    comboWrapper.style.flex = isMobileLayout ? 'none' : '1 0 auto';
                    comboWrapper.style.height = 'auto';
                    comboWrapper.style.width = isMobileLayout ? '100%' : '';
                    comboWrapper.style.maxWidth = '';
                    comboWrapper.style.margin = '';
                }
                if (playerArea) {
                    playerArea.style.flex = isMobileLayout ? 'none' : '1 0 auto';
                    playerArea.style.height = isMobileLayout ? 'min(68svh, 720px)' : 'auto';
                    playerArea.style.width = isMobileLayout ? '100%' : '';
                    playerArea.style.maxHeight = '';
                    playerArea.style.aspectRatio = 'auto';
                    playerArea.style.minHeight = isMobileLayout ? '0' : '300px';
                }
            }
        }

        function resetLiveSidePanels(mode) {
            const giftContainer = document.getElementById('live-gift-container');
            if (giftContainer) {
                giftContainer.style.display = mode === 'live' ? 'block' : 'none';
            }
            if (mode === 'live' && typeof window.updateLiveBalance === 'function') {
                void window.updateLiveBalance();
            }

            const giftPanel = document.getElementById('live-gift-panel');
            const giftArrow = document.getElementById('gift-panel-arrow');
            const giftQuantity = document.getElementById('live-gift-num');
            const giftSendButton = document.getElementById('btn-confirm-send-gift');
            if (giftPanel) giftPanel.style.display = 'none';
            if (giftArrow) giftArrow.style.transform = 'rotate(0deg)';
            if (giftQuantity) giftQuantity.value = giftQuantity.defaultValue;
            if (giftSendButton) {
                giftSendButton.disabled = true;
                giftSendButton.textContent = window.YayaRendererUtils.t('发送');
                giftSendButton.removeAttribute('title');
            }
            giftContainer?.querySelector('.gift-control-bar')?.setAttribute('aria-expanded', 'false');
            if (typeof setSelectedLiveGiftId === 'function') {
                setSelectedLiveGiftId(null);
            }

            const rankList = document.getElementById('live-rank-list');
            const rankArrow = document.getElementById('rank-panel-arrow');
            if (rankList) rankList.style.display = 'none';
            if (rankArrow) rankArrow.style.transform = 'rotate(0deg)';
        }

        function updatePlayerMeta(item) {
            const memberName = item.userInfo?.nickname || item.nickname;
            if (memberName && window.desktop?.isLiveWindow) window.setDetachedLiveWindowTitle?.(memberName);
            const authorEl = document.getElementById('current-live-author');
            if (authorEl) {
                authorEl.textContent = window.YayaRendererUtils.t(item.userInfo ? item.userInfo.nickname : (item.nickname || '未知成员'));
            }

            const participantsButton = document.getElementById('btn-player-participants');
            const participantsModal = document.getElementById('openLiveParticipantsModal');
            if (participantsButton) {
                participantsButton.style.display = 'none';
                participantsButton.textContent = window.YayaRendererUtils.t('参与成员');
            }
            if (participantsModal) participantsModal.style.display = 'none';

            const titleContainer = document.getElementById('current-live-title');
            const dateContainer = document.getElementById('current-live-date');
            const timeContainer = document.getElementById('current-live-time');
            let dateLabel = '';
            let timeLabel = '';

            if (item.startTime || item.ctime) {
                const ts = Number(item.startTime || item.ctime);
                if (!Number.isNaN(ts)) {
                    const d = new Date(ts);
                    const pad = (n) => String(n).padStart(2, '0');
                    dateLabel = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
                    timeLabel = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
                }
            }

            if (titleContainer) titleContainer.textContent = window.YayaRendererUtils.t(item.title || item.liveTitle || '直播/回放');
            if (dateContainer) dateContainer.textContent = window.YayaRendererUtils.t(dateLabel || '未知');
            if (timeContainer) timeContainer.textContent = window.YayaRendererUtils.t(timeLabel || '未知');
            const onlineCount = document.getElementById('current-live-online');
            if (onlineCount) onlineCount.textContent = '--';
        }

        function mergeLiveResponseMeta(item, content) {
            if (!content || typeof content !== 'object') return item;
            const user = content.user || content.userInfo || {};
            return Object.assign({}, item, {
                chatroomId: content.chatroomId || content.roomId || item.chatroomId || item.roomId,
                roomId: content.roomId || content.chatroomId || item.roomId || item.chatroomId,
                crm: content.crm || item.crm || '',
                ...(window.desktop?.platform !== 'web' ? { liveType: content.liveType ?? item.liveType } : {}),
                title: content.title || content.liveTitle || item.title || item.liveTitle,
                liveTitle: content.liveTitle || content.title || item.liveTitle || item.title,
                startTime: content.startTime || content.ctime || content.beginTime || item.startTime || item.ctime,
                ctime: content.ctime || content.startTime || content.beginTime || item.ctime || item.startTime,
                userInfo: Object.assign({}, item.userInfo || {}, {
                    userId: user.userId || user.id || item.userInfo?.userId || item.userId,
                    nickname: user.userName || user.nickname || item.userInfo?.nickname || item.nickname
                }),
                nickname: user.userName || user.nickname || item.nickname
            });
        }

        function syncMediaDeepLink(item, mode) {
            if (!item || !item.liveId) return;
            if (!window.desktop || window.desktop.platform !== 'web') return;
            if (mode === 'live' && typeof window.syncWebLiveRoute === 'function') {
                window.syncWebLiveRoute(item);
            } else if (mode === 'vod' && typeof window.syncWebVodRoute === 'function') {
                window.syncWebVodRoute(item);
            }
        }

        function showSeparatedMediaPlayerPage(mode, item, playerView) {
            const mediaView = document.getElementById('view-media');
            const pageIdByMode = {
                live: 'view-live-player',
                vod: 'view-vod-player',
                'meet-live': 'view-meet-live-player',
                'meet-vod': 'view-meet-vod-player'
            };
            const fallbackPageId = isLivePlaybackMode(mode, item)
                ? 'view-live-player'
                : 'view-vod-player';
            const targetPage = document.getElementById(pageIdByMode[mode] || fallbackPageId);

            if (!targetPage || !playerView) return;
            if (typeof activateMediaPlaybackPage === 'function'
                && activateMediaPlaybackPage(targetPage.id, playerView)) {
                return;
            }
            if (playerView.parentElement !== targetPage) targetPage.appendChild(playerView);
            if (mediaView) mediaView.style.display = 'none';
            document.querySelectorAll('.media-playback-page').forEach(page => {
                page.style.display = 'none';
            });
            targetPage.style.display = 'flex';
            targetPage.style.flexDirection = 'column';
            targetPage.scrollTop = 0;
            playerView.style.display = 'flex';
        }

        async function playLiveStream(item, mode, { isCurrent: isRequested = () => true } = {}) {
            if (!isRequested()) return;
            destroyPlayers();
            const revision = playbackRequestRevision;
            const viewToken = getPlaybackViewToken?.();
            const accountGeneration = window.getPocketAccountSessionGeneration?.();
            const isCurrent = () => revision === playbackRequestRevision
                && viewToken === getPlaybackViewToken?.()
                && accountGeneration === window.getPocketAccountSessionGeneration?.()
                && isRequested();
            if (typeof setCurrentPlayingItem === 'function') {
                setCurrentPlayingItem(item);
            }

            const mediaListArea = document.getElementById('media-list-area');
            const vodPaginationControls = document.getElementById('vod-pagination-controls');
            const mediaListControls = document.getElementById('media-list-controls');
            const playerView = document.getElementById('live-player-view');
            const comboWrapper = document.getElementById('player-combo-wrapper');
            const playerArea = document.getElementById('live-player-area');
            const playerRankButton = document.getElementById('btn-player-rank');

            if (mediaListArea) mediaListArea.style.display = 'none';
            if (vodPaginationControls) vodPaginationControls.style.display = 'none';
            if (mediaListControls) mediaListControls.style.display = 'none';
            showSeparatedMediaPlayerPage(mode, item, playerView);
            if (typeof resetClipTool === 'function') {
                resetClipTool();
            }
            if (playerRankButton) {
                playerRankButton.style.display = (mode === 'live' || mode === 'vod') ? 'inline-flex' : 'none';
            }

            updatePlayerMeta(item);
            syncMediaDeepLink(item, mode);

            const announcementBar = ensureAnnouncementBar(comboWrapper, playerArea);
            const rankContainer = ensureRankContainer(comboWrapper);

            configurePlayerLayout(mode);
            resetLiveSidePanels(mode);

            const liveControls = document.getElementById('live-list-controls');
            if (liveControls) liveControls.style.display = 'none';

            const oldNotice = document.querySelector('#live-player-area .live-link-info');
            if (oldNotice) oldNotice.remove();

            const liveVideo = document.getElementById('live-video');
            if (liveVideo) liveVideo.style.display = 'none';

            try {
                const isMeet48 = isMeet48Playback(mode, item);
                const isLiveContent = isLivePlaybackMode(mode, item);
                const res = isMeet48
                    ? await ipcRenderer.invoke('fetch-meet48-live-one', { liveId: item.liveId })
                    : await fetchPocketAPI('/live/api/v1/live/getLiveOne', JSON.stringify({
                        liveId: item.liveId
                    }));
                if (!isCurrent()) return;

                if (res && (res.status === 200 || res.success) && res.content) {
                    const hydratedItem = mergeLiveResponseMeta(item, res.content);
                    if (typeof setCurrentPlayingItem === 'function') {
                        setCurrentPlayingItem(hydratedItem);
                    }
                    updatePlayerMeta(hydratedItem);
                    const streamUrl = isMeet48 ? getMeet48StreamUrl(res.content) : res.content.playStreamPath;
                    if (!streamUrl) {
                        showToast('无法获取流地址');
                        backToLiveList();
                        return;
                    }
                    const title = hydratedItem.title || hydratedItem.liveTitle;
                    const isLive = isLiveContent || /^rtmp:\/\//i.test(streamUrl);
                    const danmuUrl = res.content.msgFilePath;

                    if (announcementBar) {
                        const renderAnnouncement = createLiveAnnouncementHandler();
                        renderAnnouncement(res.content.announcement);
                        if (isLiveContent) updateLiveAnnouncement = renderAnnouncement;
                    }

                    if (rankContainer) {
                        if (mode === 'live') {
                            rankContainer.style.display = 'none';
                            if (typeof window.fetchLiveRank === 'function') {
                                window.fetchLiveRank(item.liveId);
                            }
                        } else {
                            rankContainer.style.display = 'none';
                        }
                    }

                    let danmuData = [];
                    if (!isLive && danmuUrl) {
                        try {
                            const secureUrl = danmuUrl.replace(/^http:\/\//i, 'https://');
                            const danmuText = await fetchDanmuNative(secureUrl);
                            if (!isCurrent()) return;
                            danmuData = parsePocketDanmu(danmuText);
                        } catch (e) { window.YayaRendererUtils.reportIgnoredError(e, 'src/renderer/player-core-feature.js'); }
                    }

                    if (!isCurrent()) return;
                    const chatroomId = res.content.chatroomId
                        || res.content.roomId
                        || hydratedItem.chatroomId
                        || hydratedItem.roomId;
                    await startPlayer(streamUrl, title, isLive, chatroomId, danmuData, {
                        liveId: res.content.liveId || hydratedItem.liveId || item.liveId,
                        isCurrent
                    });
                } else {
                    showToast(res?.msg || res?.message || '无法获取流地址');
                    backToLiveList();
                }
            } catch (err) {
                if (!isCurrent()) return;
                showToast('播放失败');
                backToLiveList();
            }
        }

        async function startPlayer(url, title = '直播/回放', isLiveContent = false, chatroomId = null, vodDanmuData = [], options = {}) {
            const {
                clearAuxPanels = false,
                autoRecoveryAttempt = 0,
                liveId = '',
                isCurrent = () => true
            } = options || {};
            if (!isCurrent()) return;
            url = normalizePlaybackUrl(url);
            const replayId = String(liveId || '').trim();
            const desktopReplay = !isLiveContent && window.desktop && window.desktop.platform !== 'web';
            const rememberReplay = Boolean(replayId && desktopReplay);
            const useDetachedLiveDanmu = isLiveContent && window.desktop?.isLiveWindow;
            const reconnectingArt = isLiveContent && chatroomId && autoRecoveryAttempt > 0 && window.desktop?.platform !== 'web'
                ? getArt() : null;
            if (!reconnectingArt) clearPlayer({ clearTimeline: isLiveContent || clearAuxPanels, clearAuxPanels });
            let startRevision = playerStartRevision;
            const isCurrentStart = () => startRevision === playerStartRevision && isCurrent();
            const container = document.getElementById('live-player-container');
            if (!container) return;

            const sourceUrl = url;
            if (isLiveContent) {
                try {
                    if (!reconnectingArt) {
                        container.innerHTML = `<div style="color:white;display:flex;height:100%;align-items:center;justify-content:center;">来自yk1z的提示：正在连接中${statusDots}</div>`;
                    }
                    const liveProxyPayload = window.desktop?.platform === 'web'
                        ? { url: sourceUrl, liveId }
                        : sourceUrl;
                    liveProxyActive = true;
                    url = await ipcRenderer.invoke('start-live-proxy', liveProxyPayload);
                    if (!isCurrentStart()) return;
                    if (window.desktop?.platform === 'web') await new Promise(resolve => setTimeout(resolve, 1000));
                } catch (error) {
                    if (!isCurrentStart()) return;
                    const nextAttempt = Math.max(0, Number(autoRecoveryAttempt) || 0) + 1;
                    const retryDelay = getLiveReconnectDelay(nextAttempt);
                    const message = `直播连接失败，${Math.ceil(retryDelay / 1000)} 秒后自动重试${statusEllipsis}`;
                    if (reconnectingArt) {
                        if (reconnectingArt.notice) reconnectingArt.notice.show = message;
                    } else {
                        container.innerHTML = `<div style="color:white;display:flex;height:100%;align-items:center;justify-content:center;">${message}</div>`;
                    }
                    console.warn(`[ArtPlayer 直播] 连接失败，准备自动重试 #${nextAttempt}:`, error);
                    pendingLiveReconnectTimer = setTimeout(() => {
                        pendingLiveReconnectTimer = null;
                        if (!isCurrentStart() || !isLivePlayerViewOpen()) return;
                        startPlayer(sourceUrl, title, true, chatroomId, vodDanmuData, {
                            clearAuxPanels: false,
                            autoRecoveryAttempt: nextAttempt,
                            liveId,
                            isCurrent
                        });
                    }, retryDelay);
                    return;
                }
            }

            if (!isCurrentStart()) return;
            if (reconnectingArt) {
                clearPlayer({ clearAuxPanels: false, keepLiveProxy: true });
                startRevision = playerStartRevision;
            }
            container.innerHTML = '<div class="artplayer-app"></div>';
            let playbackType = '';
            try {
                if (typeof window.ensureYayaWebPlayerLibs === 'function') {
                    await window.ensureYayaWebPlayerLibs('player');
                }
                if (window.Artplayer) Artplayer.CONTEXTMENU = false;
                playbackType = await detectMediaPlaybackType(url);
                if (!isCurrentStart()) return;
            } catch (error) {
                if (!isCurrentStart()) return;
                if (!isLiveContent) throw error;
                const nextAttempt = Math.max(0, Number(autoRecoveryAttempt) || 0) + 1;
                const retryDelay = getLiveReconnectDelay(nextAttempt);
                container.innerHTML = `<div style="color:white;display:flex;height:100%;align-items:center;justify-content:center;">播放器加载失败，${Math.ceil(retryDelay / 1000)} 秒后自动重试${statusEllipsis}</div>`;
                console.warn(`[ArtPlayer 直播] 资源加载失败，准备自动重试 #${nextAttempt}:`, error);
                pendingLiveReconnectTimer = setTimeout(() => {
                    pendingLiveReconnectTimer = null;
                    if (!isCurrentStart() || !isLivePlayerViewOpen()) return;
                    startPlayer(sourceUrl, title, true, chatroomId, vodDanmuData, {
                        clearAuxPanels: false,
                        autoRecoveryAttempt: nextAttempt,
                        liveId,
                        isCurrent
                    });
                }, retryDelay);
                return;
            }

            const applyVideoTransform = (art) => {
                if (!art || !art.video) return;
                const degree = Number(art.currentRotate) || 0;
                const mirror = art.currentMirror || 'none';
                const isPerpendicular = degree % 180 !== 0;
                const bounds = (art.container || art.video.parentElement || art.video).getBoundingClientRect();
                const rotateScale = isPerpendicular && bounds.width > 0 && bounds.height > 0
                    ? getPerpendicularVideoScale(art.video, bounds)
                    : 1;
                const rotateTransform = degree ? `rotate(${degree}deg)` : '';
                const scaleTransform = Math.abs(rotateScale - 1) > 0.001 ? `scale(${rotateScale})` : '';
                const mirrorTransform = mirror === 'horizontal'
                    ? 'scaleX(-1)'
                    : mirror === 'vertical'
                        ? 'scaleY(-1)'
                        : '';
                art.video.style.transition = 'transform 0.4s cubic-bezier(0.25, 1, 0.5, 1)';
                art.video.style.objectFit = isPerpendicular ? 'contain' : '';
                art.video.style.transform = [rotateTransform, scaleTransform, mirrorTransform].filter(Boolean).join(' ');
            };

            let liveDanmakuSender = null;
            let nextArt;
            try {
                nextArt = new Artplayer({
                container: '.artplayer-app',
                url,
                type: playbackType,
                title,
                isLive: isLiveContent,
                autoplay: isLiveContent,
                autoPlayback: rememberReplay,
                ...(rememberReplay ? { id: `yaya-replay:${replayId}` } : {}),
                ...(useDetachedLiveDanmu ? {
                    controls: [createDetachedLiveDanmuControl()],
                    cssVar: {
                        '--art-control-height': '38px',
                        '--art-control-icon-size': '30px'
                    }
                } : {}),
                theme: '#FF8EBF',
                playsInline: true,
                moreVideoAttr: {
                    playsinline: '',
                    'webkit-playsinline': 'true',
                    'x5-playsinline': 'true'
                },
                autoSize: false,
                fullscreen: !isIPhoneWebRuntime(),
                fullscreenWeb: true,
                setting: true,
                subtitleOffset: false,
                pip: !isLiveContent && window.desktop?.platform === 'web',
                flip: false,
                playbackRate: !isLiveContent && !desktopReplay,
                aspectRatio: false,
                contextmenu: [],
                subtitle: {
                    url: '',
                    type: 'vtt',
                    encoding: 'utf-8',
                    style: {
                        color: '#FFFFFF',
                        fontSize: '30px',
                        fontWeight: 'bold',
                        textShadow: '0 2px 4px rgba(0,0,0,0.8), 0 0 2px #000',
                        fontFamily: 'sans-serif',
                        marginBottom: '30px',
                        backgroundColor: 'transparent'
                    }
                },
                settings: [...(desktopReplay ? [{
                    name: 'playback-rate',
                    html: '播放速度',
                    tooltip: '正常',
                    width: 200,
                    selector: [0.5, 1, 1.5, 2, 5].map(value => ({
                        name: `playback-rate-${value}`,
                        value,
                        html: value === 1 ? '正常' : String(value),
                        default: value === 1
                    })),
                    onSelect(item) {
                        nextArt.playbackRate = item.value;
                        return item.html;
                    },
                    mounted() {
                        this.on('video:ratechange', () => {
                            const selected = this.setting.find(`playback-rate-${this.playbackRate}`);
                            if (selected) this.setting.check(selected);
                        });
                    }
                }] : []), {
                    html: '字幕颜色',
                    width: 250,
                    tooltip: '白色',
                    selector: [{
                        html: '<span style="color:#ffffff; font-weight:bold;">白色</span>',
                        url: '#FFFFFF',
                        default: true
                    }, {
                        html: '<span style="color:#ffff00; font-weight:bold;">黄色</span>',
                        url: '#FFFF00'
                    }, {
                        html: '<span style="color:#00ff00; font-weight:bold;">绿色</span>',
                        url: '#00FF00'
                    }, {
                        html: '<span style="color:#ff0000; font-weight:bold;">红色</span>',
                        url: '#FF0000'
                    }, {
                        html: '<span style="color:#00ffff; font-weight:bold;">青色</span>',
                        url: '#00FFFF'
                    }, {
                        html: '<span style="color:#ff00ff; font-weight:bold;">洋红</span>',
                        url: '#FF00FF'
                    }],
                    onSelect: function (item) {
                        nextArt.subtitle.style('color', item.url);
                        return item.html;
                    }
                }, {
                    html: '字幕大小',
                    width: 250,
                    tooltip: '30px',
                    selector: [{
                        html: '20px (小)',
                        url: '20px'
                    }, {
                        html: '30px (标准)',
                        url: '30px',
                        default: true
                    }, {
                        html: '40px (大)',
                        url: '40px'
                    }, {
                        html: '50px (特大)',
                        url: '50px'
                    }, {
                        html: '60px (极大)',
                        url: '60px'
                    }, {
                        html: '80px (巨型)',
                        url: '80px'
                    }],
                    onSelect: function (item) {
                        nextArt.subtitle.style('fontSize', item.url);
                        return item.html;
                    }
                }, {
                    html: '字幕位置',
                    width: 250,
                    tooltip: '30px',
                    selector: [{
                        html: '0px (最底)',
                        url: '0px'
                    }, {
                        html: '30px (标准)',
                        url: '30px',
                        default: true
                    }, {
                        html: '60px (偏高)',
                        url: '60px'
                    }, {
                        html: '100px (高)',
                        url: '100px'
                    }, {
                        html: '150px (很高)',
                        url: '150px'
                    }],
                    onSelect: function (item) {
                        nextArt.subtitle.style('marginBottom', item.url);
                        return item.html;
                    }
                }, {
                    html: '画面旋转',
                    width: 250,
                    tooltip: '正常',
                    selector: [{
                        html: '正常',
                        url: '0',
                        default: true
                    }, {
                        html: '90°',
                        url: '90'
                    }, {
                        html: '180°',
                        url: '180'
                    }, {
                        html: '270°',
                        url: '270'
                    }],
                    onSelect: function (item) {
                        const degree = Number(item.url) || 0;
                        nextArt.currentRotate = degree;
                        applyVideoTransform(nextArt);
                        if (nextArt.notice) nextArt.notice.show = `旋转: ${degree}°`;
                        return item.html;
                    }
                }, {
                    html: '镜像翻转',
                    width: 250,
                    tooltip: '关闭',
                    selector: [{
                        html: '关闭',
                        url: 'none',
                        default: true
                    }, {
                        html: '水平镜像',
                        url: 'horizontal'
                    }, {
                        html: '垂直镜像',
                        url: 'vertical'
                    }],
                    onSelect: function (item) {
                        nextArt.currentMirror = item.url || 'none';
                        applyVideoTransform(nextArt);
                        if (nextArt.notice) nextArt.notice.show = `镜像翻转: ${item.html}`;
                        return item.html;
                    }
                }],
                plugins: useDetachedLiveDanmu ? [] : [artplayerPluginDanmuku({
                    danmuku: isLiveContent ? [] : vodDanmuData,
                    speed: 8,
                    opacity: 1,
                    fontSize: 25,
                    color: '#FFFFFF',
                    theme: 'dark',
                    mode: 0,
                    margin: [10, '25%'],
                    antiOverlap: true,
                    useWorker: true,
                    synchronousPlayback: !isLiveContent,
                    emitter: isLiveContent,
                    maxLength: 100,
                    lockTime: 2,
                    beforeEmit: isLiveContent
                        ? async danmu => {
                            const text = String(danmu?.text || '').trim();
                            if (!text) {
                                showToast('请输入弹幕内容');
                                return false;
                            }
                            if (typeof liveDanmakuSender !== 'function') {
                                showToast('聊天室连接中，请稍候');
                                return false;
                            }
                            try {
                                await liveDanmakuSender(text);
                                return true;
                            } catch (error) {
                                showToast(error?.message || '发送弹幕失败');
                                return false;
                            }
                        }
                        : () => true,
                    beforeVisible: isLiveContent
                        ? danmu => {
                            if (danmu?.border) danmu.border = false;
                            return true;
                        }
                        : () => true,
                    heatmap: true,
                    points: []
                })],
                customType: {
                    flv: function (video, videoUrl) {
                        const canUseMpegts = typeof window.mpegts?.createPlayer === 'function'
                            && (typeof window.mpegts.getIsSupported !== 'function' || window.mpegts.getIsSupported());
                        if (canUseMpegts) {
                            const player = window.mpegts.createPlayer({
                                type: 'flv',
                                url: videoUrl,
                                isLive: isLiveContent
                            }, {
                                enableWorker: false,
                                enableStashBuffer: false,
                                stashInitialSize: 32 * 1024,
                                deferLoadAfterSourceOpen: false,
                                lazyLoad: !isLiveContent,
                                accurateSeek: !isLiveContent,
                                rangeLoadZeroStart: !isLiveContent,
                                reuseRedirectedURL: true,
                                autoCleanupSourceBuffer: true,
                                autoCleanupMaxBackwardDuration: 120,
                                autoCleanupMinBackwardDuration: 60
                            });

                            const reportLiveStreamError = message => {
                                if (!isCurrentStart()) return;
                                video.yayaPendingLiveStreamError = message;
                                video.dispatchEvent(new CustomEvent('yaya:live-stream-error', { detail: { message } }));
                            };
                            if (isLiveContent && /^wss?:\/\//i.test(videoUrl) && window.mpegts.Events?.LOADING_COMPLETE) {
                                player.on(window.mpegts.Events.LOADING_COMPLETE, () => reportLiveStreamError('直播连接已断开'));
                            }
                            if (window.mpegts.Events?.ERROR) {
                                player.on(window.mpegts.Events.ERROR, (errorType, errorDetail, errorInfo) => {
                                    const detail = String(errorInfo?.msg || errorDetail || errorType || '未知错误');
                                    const playbackState = {
                                        resumeAt: Math.max(0, Number(video.currentTime) || 0),
                                        shouldResumePlayback: !video.paused && !video.ended
                                    };
                                    console.error('[播放器] FLV 加载失败:', errorType, errorDetail, errorInfo);
                                    if (isLiveContent) {
                                        reportLiveStreamError(detail);
                                    } else {
                                        setTimeout(() => switchToCompatVodPlayback(video, videoUrl, player, detail, playbackState), 0);
                                    }
                                });
                            }
                            player.attachMediaElement(video);
                            player.load();
                            video.mpegts = player;
                            const clearFallbackTimer = () => {
                                if (!video.yayaCompatFallbackTimer) return;
                                clearTimeout(video.yayaCompatFallbackTimer);
                                video.yayaCompatFallbackTimer = null;
                            };
                            video.addEventListener('canplay', clearFallbackTimer, { once: true });
                            video.addEventListener('playing', clearFallbackTimer, { once: true });
                            if (!isLiveContent) {
                                video.yayaCompatFallbackTimer = setTimeout(() => {
                                    if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
                                    switchToCompatVodPlayback(video, videoUrl, player, 'playback timeout');
                                }, LEGACY_FLV_FALLBACK_TIMEOUT_MS);
                            }
                        } else {
                            video.src = videoUrl;
                        }
                    },
                    m3u8: function (video, videoUrl) {
                        video.playsInline = true;
                        video.setAttribute('playsinline', '');
                        video.setAttribute('webkit-playsinline', 'true');
                        if (!isLiveContent && isSafariWebRuntime() && canUseNativeHls(video)) {
                            cleanupAttachedHls(video);
                            video.preservesPitch = true;
                            video.webkitPreservesPitch = true;
                            video.src = videoUrl;
                            return;
                        }
                        if (window.Hls?.isSupported?.()) {
                            attachStableHls(video, videoUrl, isLiveContent);
                        } else {
                            cleanupAttachedHls(video);
                            video.src = videoUrl;
                        }
                    }
                }
                });
            } catch (error) {
                if (!isLiveContent) throw error;
                const nextAttempt = Math.max(0, Number(autoRecoveryAttempt) || 0) + 1;
                const retryDelay = getLiveReconnectDelay(nextAttempt);
                container.innerHTML = `<div style="color:white;display:flex;height:100%;align-items:center;justify-content:center;">播放器启动失败，${Math.ceil(retryDelay / 1000)} 秒后自动重试${statusEllipsis}</div>`;
                console.warn(`[ArtPlayer 直播] 播放器启动失败，准备自动重试 #${nextAttempt}:`, error);
                pendingLiveReconnectTimer = setTimeout(() => {
                    pendingLiveReconnectTimer = null;
                    if (!isCurrentStart() || !isLivePlayerViewOpen()) return;
                    startPlayer(sourceUrl, title, true, chatroomId, vodDanmuData, {
                        clearAuxPanels: false,
                        autoRecoveryAttempt: nextAttempt,
                        liveId,
                        isCurrent
                    });
                }, retryDelay);
                return;
            }

            setArt(nextArt);
            window.YayaRendererFeatures.installArtPlayerControlAutoHide?.(nextArt);
            if (!isLiveContent) {
                nextArt.yayaReplayMediaSession = window.YayaReplayMediaSession?.attach(nextArt.video, title);
                nextArt.yayaVodVisibilityCleanup = installSafariVodVisibilityResync(nextArt.video);
            }
            if (!isLiveContent && !clearAuxPanels) {
                renderDanmuListUI?.(vodDanmuData, window.desktop?.platform === 'web' ? null : {
                    id: replayId ? `member:${replayId}` : '',
                    source: sourceUrl
                });
            }

            const updateDanmukuEmitterCopy = () => {
                const input = nextArt.template?.$player?.querySelector?.('.artplayer-plugin-danmuku .apd-input');
                if (input) input.placeholder = '对成员说点什么吧';
            };
            updateDanmukuEmitterCopy();

            if (isLiveContent) {
                installArtLiveRecovery(nextArt, sourceUrl, title, chatroomId, vodDanmuData, {
                    liveId,
                    streamType: playbackType,
                    isSocketLive: /^wss?:\/\//i.test(url),
                    autoRecoveryAttempt,
                    isCurrent
                });
            }

            if (chatroomId && isLiveContent) {
                void Promise.resolve(initArtLiveDanmu(chatroomId, nextArt, {
                    liveId,
                    usePlayerEmitter: !useDetachedLiveDanmu,
                    onLiveAnnouncement: (text, time) => {
                        if (!isCurrentStart() || getArt() !== nextArt) return;
                        updateLiveAnnouncement?.(text, time);
                    },
                    onLiveEnded: window.desktop?.platform === 'web' ? undefined : () => {
                        if (!isCurrentStart() || getArt() !== nextArt) return;
                        liveDanmakuSender = null;
                        clearPlayer({ clearTimeline: false, clearAuxPanels: false, liveEnded: true });
                    }
                })).then(connection => {
                    if (getArt() !== nextArt) {
                        connection?.destroy?.();
                        return;
                    }
                    nextArt.yayaDanmakuConnection = connection;
                    liveDanmakuSender = typeof connection?.sendText === 'function'
                        ? connection.sendText.bind(connection)
                        : null;
                }).catch(error => {
                    console.error('[ArtPlayer 弹幕] 聊天室初始化失败:', error);
                    showToast(error?.message || '实时弹幕连接失败');
                });
            }

            nextArt.on('ready', () => {
                if (!isCurrentStart() || getArt() !== nextArt) return;
                updateDanmukuEmitterCopy();
                if (!isLiveContent) {
                    const removeInput = () => {
                        document.querySelectorAll('.art-control-danmuku-input, .art-danmuku-input, .art-control-danmuku-send').forEach(el => el.remove());
                    };
                    removeInput();
                    setTimeout(removeInput, 500);
                }
                const syncTimelinePosition = () => {
                    if (typeof syncDanmuHighlight === 'function') {
                        syncDanmuHighlight(Number(nextArt.currentTime) || 0);
                    }
                };
                nextArt.on('video:timeupdate', syncTimelinePosition);
                nextArt.on('video:seeked', syncTimelinePosition);
                if (!isLiveContent && !clearAuxPanels) {
                    const video = nextArt.video;
                    let timelineFrame = 0;
                    const stopTimeline = () => {
                        if (timelineFrame) cancelAnimationFrame(timelineFrame);
                        timelineFrame = 0;
                    };
                    const tickTimeline = () => {
                        timelineFrame = 0;
                        if (video.paused || video.ended || video.playbackRate <= 1 || getArt() !== nextArt) return;
                        if (!video.seeking) syncTimelinePosition();
                        timelineFrame = requestAnimationFrame(tickTimeline);
                    };
                    const updateTimeline = () => {
                        stopTimeline();
                        tickTimeline();
                    };
                    nextArt.on('video:playing', updateTimeline);
                    nextArt.on('video:ratechange', updateTimeline);
                    nextArt.on('video:pause', stopTimeline);
                    nextArt.on('video:waiting', stopTimeline);
                    nextArt.on('video:ended', stopTimeline);
                    nextArt.on('destroy', stopTimeline);
                    updateTimeline();
                }
                syncTimelinePosition();
                const playPromise = nextArt.play();
                if (playPromise && typeof playPromise.catch === 'function') {
                    playPromise.catch((error) => {
                        if (String(error?.name || '') === 'NotAllowedError') {
                            if (isLiveContent && nextArt.notice) {
                                nextArt.notice.show = '请点击画面开始播放';
                            }
                            return;
                        }
                        window.YayaRendererUtils.reportIgnoredError(error, 'player-core:autoplay');
                    });
                }
            });
        }

        function destroyPlayers(options) {
            playbackRequestRevision += 1;
            clearPlayer(options);
            setCurrentPlayingItem?.(null);
        }

        function clearPlayer({ clearTimeline = true, clearAuxPanels = true, keepLiveProxy = false, liveEnded = false } = {}) {
            playerStartRevision += 1;
            const currentArt = getArt();
            const nimInstance = getNimInstance();
            const container = document.getElementById('live-player-container');
            const history = liveEnded && window.desktop?.isLiveWindow
                ? container?.querySelector('.detached-live-danmu') : null;

            if (pendingLiveReconnectTimer) {
                clearTimeout(pendingLiveReconnectTimer);
                pendingLiveReconnectTimer = null;
            }
            if (liveProxyActive && !keepLiveProxy) {
                liveProxyActive = false;
                void ipcRenderer.invoke('stop-live-proxy').catch(error => {
                    window.YayaRendererUtils.reportIgnoredError(error, 'player-core:stop-live-proxy');
                });
            }

            if (!liveEnded && !keepLiveProxy && typeof stopRoomRadio === 'function') {
                stopRoomRadio(false);
            }

            if (currentArt && currentArt.destroy) {
                currentArt.yayaReplayMediaSession?.destroy();
                if (typeof currentArt.yayaVodVisibilityCleanup === 'function') {
                    currentArt.yayaVodVisibilityCleanup();
                    currentArt.yayaVodVisibilityCleanup = null;
                }
                if (typeof currentArt.yayaLiveCleanup === 'function') {
                    currentArt.yayaLiveCleanup();
                    currentArt.yayaLiveCleanup = null;
                }
                if (currentArt.video.yayaCompatVodUrl) {
                    const compatVodUrl = currentArt.video.yayaCompatVodUrl;
                    currentArt.video.yayaCompatVodUrl = '';
                    void ipcRenderer.invoke('release-compat-vod', compatVodUrl).catch(() => {});
                }
                if (currentArt.video.yayaCompatFallbackTimer) {
                    clearTimeout(currentArt.video.yayaCompatFallbackTimer);
                    currentArt.video.yayaCompatFallbackTimer = null;
                }
                if (currentArt.video.mpegts) {
                    currentArt.video.mpegts.destroy();
                    currentArt.video.mpegts = null;
                }
                cleanupAttachedHls(currentArt.video);
                currentArt.destroy(true);
                setArt(null);
            }

            if (typeof disconnectLiveDanmu === 'function') {
                disconnectLiveDanmu({ clearUi: !liveEnded });
            } else if (nimInstance) {
                if (typeof nimInstance.destroy === 'function') nimInstance.destroy();
                else nimInstance.disconnect();
                setNimInstance(null);
            }

            if (container) {
                container.replaceChildren();
                if (liveEnded) {
                    const message = document.createElement('div');
                    message.setAttribute('role', 'status');
                    message.style.color = '#fff';
                    message.textContent = '直播已结束';
                    container.appendChild(message);
                    if (history) container.appendChild(history);
                }
            }

            if (clearAuxPanels) {
                resetAnnouncementBar();
                resetRankContainer();
            }

            if (clearTimeline) {
                if (typeof resetTimelinePanel === 'function') {
                    resetTimelinePanel();
                }
            }
        }

        return {
            configurePlayerLayout,
            destroyPlayers,
            playLiveStream,
            getPerpendicularVideoScale,
            startPlayer
        };
    };
}());
