import { createGalleryThumbnails, dragOriginalImage, EMPTY_IMAGE_SRC } from './gallery-thumbnails.mjs';

export function createRoomAlbumFeature(deps) {
    const {
        getAppToken,
        getMemberData,
        getMemberDataLoaded,
        loadMemberData,
        getPinyinInitials,
        memberSortLogic,
        getTeamStyle,
        applyRoomAlbumChannelValue,
        ipcRenderer,
        showToast,
        downloadMediaFileIconMode,
        getCurrentPlayingAudio,
        getCurrentPlayingVideo,
        setCurrentPlayingVideo,
        getOptimizedThumbUrl,
        openImageModal
    } = deps;

    let albumQuery = null;
    let batchDownload = null;
    const view = document.getElementById('view-room-album');
    const thumbnails = createGalleryThumbnails(ipcRenderer, () => view);
    let lastScrollTop = 0;

    function loadNearBottom() {
        if (!albumQuery?.nextTime || albumQuery.request) return;
        if (view.scrollHeight - view.clientHeight - view.scrollTop <= 240) fetchRoomAlbum(true);
    }

    view?.addEventListener('scroll', () => {
        if (view.scrollTop > lastScrollTop) loadNearBottom();
        lastScrollTop = view.scrollTop;
    }, { passive: true });
    view?.addEventListener('wheel', event => {
        if (event.deltaY > 0 && view.scrollTop + view.clientHeight >= view.scrollHeight - 1) loadNearBottom();
    }, { passive: true });

    function readStringSetting(key, fallbackValue = '') {
        if (typeof window.readStoredStringSetting === 'function') {
            return window.readStoredStringSetting(key, fallbackValue);
        }
        const legacyValue = localStorage.getItem(key);
        return legacyValue === null ? fallbackValue : String(legacyValue);
    }

    function writeStringSetting(key, value) {
        if (typeof window.writeStoredStringSetting === 'function') {
            return window.writeStoredStringSetting(key, value);
        }
        localStorage.setItem(key, value);
        return value;
    }

    function getRoomAlbumChannelId() {
        return String(document.getElementById('room-album-channel-id')?.value || '').trim();
    }

    function getRoomAlbumSearchResultBox() {
        return document.getElementById('room-album-search-results');
    }

    function resetDownloadButton() {
        batchDownload = null;
        for (const [id, name] of [['btn-room-album-page', '下载本页'], ['btn-room-album-dl-all', '下载全部']]) {
            const button = document.getElementById(id);
            if (button) {
                button.disabled = false;
                button.innerText = window.YayaRendererUtils.t(name);
                button.style.background = '';
            }
        }
    }

    async function downloadAllRoomAlbum(all = true) {
        if (batchDownload) {
            batchDownload.stopped = true;
            batchDownload.button.innerText = window.YayaRendererUtils.t('正在停止');
            return;
        }
        const query = albumQuery;
        if (!query || (!query.files.length && !(all && (query.request || query.nextTime)))) {
            return showToast('当前没有可下载的媒体');
        }
        const pageButton = document.getElementById('btn-room-album-page');
        const allButton = document.getElementById('btn-room-album-dl-all');
        const button = all ? allButton : pageButton;
        const other = all ? pageButton : allButton;
        const task = { button, stopped: false };
        const current = () => batchDownload === task && !task.stopped && albumQuery === query;
        batchDownload = task;
        other.disabled = true;
        button.style.background = '#ff4d4f';
        button.innerText = window.YayaRendererUtils.t('停止下载');
        const folder = '【' + query.memberName + '】房间相册';
        const snapshot = all ? null : query.files.slice();
        let success = 0;
        let failed = 0;

        async function downloadPage(files) {
            let next = 0;
            async function worker() {
                while (current() && next < files.length) {
                    const { url, filename } = files[next++];
                    let saved = false;
                    for (let attempt = 0; attempt < 2 && current(); attempt++) {
                        try {
                            saved = await downloadMediaFileIconMode(url, filename, null, '', 'media', folder);
                        } catch (error) {
                            window.YayaRendererUtils.reportIgnoredError?.(error, 'album:download');
                        }
                        if (saved) break;
                        if (!attempt && current()) await new Promise(resolve => setTimeout(resolve, 500));
                    }
                    if (!current()) return;
                    if (saved) success++;
                    else failed++;
                    button.innerText = window.YayaRendererUtils.t('停止 (' + (success + failed) + ')');
                }
            }
            await Promise.all(Array.from({ length: Math.min(3, files.length) }, worker));
        }

        try {
            if (!readStringSetting('yaya_path_media', '')) {
                const selected = await ipcRenderer.invoke('dialog-open-directory');
                if (!current() || !selected) return;
                writeStringSetting('yaya_path_media', selected);
                const input = document.getElementById('path-media');
                if (input) input.value = selected;
            }
            if (all && query.request) await query.request;
            if (!current()) return;
            if (!query.loaded) return showToast('相册尚未加载成功，请重试');
            if (all) {
                const state = {
                    ...query, seen: new Set(query.seen), filenames: new Set(query.filenames),
                    cursors: new Set(query.cursors)
                };
                await downloadPage(query.files.slice());
                while (current() && state.nextTime) {
                    const page = await readAlbumPage(state);
                    if (!current()) return;
                    await downloadPage(collectAlbumFiles(page, state));
                }
                if (current() && state.repeated) throw new Error('分页重复，未能确认已下载全部');
            } else {
                await downloadPage(snapshot);
            }
            if (current()) showToast('下载结束：成功 ' + success + '，失败 ' + failed);
        } catch (error) {
            if (current()) showToast('下载中断：' + error.message + '（已成功 ' + success + '）');
        } finally {
            if (batchDownload === task) {
                if (task.stopped) showToast('已停止批量下载');
                resetDownloadButton();
            }
        }
    }


    function handleRoomAlbumSearch(keyword) {
        const resultBox = getRoomAlbumSearchResultBox();
        if (!resultBox) return;

        if (!keyword || !keyword.trim()) {
            resultBox.style.display = 'none';
            return;
        }

        if (!getMemberDataLoaded() && typeof loadMemberData === 'function') {
            loadMemberData();
        }

        const lowerKeyword = keyword.toLowerCase();
        const memberList = Array.isArray(getMemberData()) ? getMemberData() : [];
        const matches = memberList.filter(member => {
            const matchName = String(member.ownerName || '').includes(keyword);
            const pinyin = String(member.pinyin || '');
            const matchPinyin = pinyin.toLowerCase().includes(lowerKeyword);
            const initials = typeof getPinyinInitials === 'function' ? getPinyinInitials(pinyin) : '';
            return matchName || matchPinyin || String(initials).toLowerCase().includes(lowerKeyword);
        });

        matches.sort(memberSortLogic);

        if (!matches.length) {
            resultBox.style.display = 'none';
            return;
        }

        resultBox.innerHTML = matches.slice(0, 10).map(member => {
            const isInactive = member.isInGroup === false;
            const baseStyle = isInactive ? 'opacity:0.6; color:#999;' : '';
            const colorStyle = typeof getTeamStyle === 'function'
                ? (getTeamStyle(member.team, isInactive) || '')
                : '';

            return `<div class="suggestion-item"
                             onclick="selectRoomAlbumMember('${member.ownerName}', '${member.channelId || ''}', '${member.yklzId || ''}')"
                             style="display: flex; justify-content: space-between; align-items: center;">
                            <span style="font-weight:bold; ${baseStyle}">${member.ownerName}</span>
                            <span class="team-tag" style="${baseStyle} ${colorStyle}">${member.team}</span>
                        </div>`;
        }).join('');
        resultBox.style.display = 'block';
    }

    function selectRoomAlbumMember(name, channelId, smallChannelId = '') {
        const inputEl = document.getElementById('room-album-member-input');
        const channelInput = document.getElementById('room-album-channel-id');
        const resultBox = getRoomAlbumSearchResultBox();

        if (inputEl) inputEl.value = name || '';
        if (channelInput) {
            channelInput.dataset.bigChannelId = channelId || '';
            channelInput.dataset.smallChannelId = smallChannelId || '';
        }
        applyRoomAlbumChannelValue();
        if (resultBox) resultBox.style.display = 'none';
        return fetchRoomAlbum(false);
    }

    function resetRoomAlbum() {
        thumbnails.reset();
        albumQuery?.videoObserver?.disconnect();
        view?.querySelectorAll('video[src]').forEach(releaseVideo);
        if (batchDownload) batchDownload.stopped = true;
        resetDownloadButton();
        lastScrollTop = 0;
        if (view) view.scrollTop = 0;
        albumQuery = null;
        const container = document.getElementById('room-album-result-container');
        if (container) {
            container.replaceChildren();
            container.className = '';
        }
        const status = document.getElementById('room-album-status');
        if (status) status.textContent = '';
    }

    function fetchRoomAlbum(isLoadMore) {
        const container = document.getElementById('room-album-result-container');
        if (!container) return;
        const channelId = getRoomAlbumChannelId();
        const token = getAppToken ? getAppToken() : window.getAppToken?.();
        if (!isLoadMore || albumQuery?.channelId !== channelId || albumQuery?.token !== token) {
            resetRoomAlbum();
            if (!channelId || channelId === 'undefined') {
                container.innerHTML = '<div class="empty-state">该成员暂无此房间</div>';
                return;
            }
            if (!token) return showToast('请先在“账号设置”中登录');
            albumQuery = {
                channelId, token, loaded: false, nextTime: 0, request: null,
                memberName: document.getElementById('room-album-member-input')?.value || '成员',
                files: [], cursors: new Set(), seen: new Set(), filenames: new Set(), videoObserver: null
            };
            window.syncWebRoomAlbumRoute?.(channelId);
            container.innerHTML = '<div class="empty-state">正在加载房间相册</div>';
        }
        const query = albumQuery;
        if (query.request) return query.request;
        if (query.loaded && !query.nextTime) return;
        query.request = loadRoomAlbumPage(query, container).finally(() => {
            query.request = null;
        });
        return query.request;
    }

    async function readAlbumPage(state) {
        const { channelId, token, nextTime } = state;
        const result = await ipcRenderer.invoke('fetch-room-album', {
            token, pa: window.getPA?.() || null, channelId, nextTime
        });
        if (!result?.success || !result.content) throw new Error(result?.msg || '未知错误');

        const list = normalizeRoomAlbumList(result.content);
        const cursor = result.content.nextTime;
        state.cursors.add(String(nextTime));
        const hasMore = list.length && cursor && cursor !== '0';
        state.repeated = Boolean(hasMore && state.cursors.has(String(cursor)));
        state.nextTime = hasMore && !state.repeated ? cursor : 0;
        return list;
    }

    async function loadRoomAlbumPage(query, container) {
        const statusEl = document.getElementById('room-album-status');
        try {
            const list = await readAlbumPage(query);
            if (albumQuery !== query) return;
            if (!query.loaded) {
                container.replaceChildren();
                query.loaded = true;
                if (!list.length) {
                    container.innerHTML = '<div class="empty-state">该房间暂无照片/视频记录</div>';
                    return;
                }
                container.className = 'photo-card-grid';
            }
            const files = collectAlbumFiles(list, query);
            query.files.push(...files);
            renderRoomAlbumItems(files, container, query);
            if (statusEl) {
                const total = container.childElementCount;
                statusEl.innerText = window.YayaRendererUtils.t(query.nextTime
                    ? `已获取 ${total} 条` : `共获取 ${total} 条 (已到底部)`);
            }
        } catch (error) {
            if (albumQuery !== query) return;
            if (query.loaded) return showToast(error.message);
            container.innerHTML = '<div class="placeholder-tip"><h3>加载失败</h3><p></p></div>';
            container.querySelector('p').textContent = error.message;
        }
    }

    window.addEventListener('yaya:account-state-changed', resetRoomAlbum);

    function normalizeRoomAlbumList(content) {
        if (Array.isArray(content)) {
            return content;
        }

        if (!content || typeof content !== 'object') {
            return [];
        }

        let list = content.messageList || content.message || content.data || [];
        if (list.length) {
            return list;
        }

        for (const key in content) {
            if (Array.isArray(content[key])) {
                return content[key];
            }
        }

        return [];
    }

    function parseRoomAlbumBody(item) {
        try {
            if (typeof item.bodys === 'string') {
                let cleanBodys = item.bodys.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
                if (cleanBodys.startsWith('"') && cleanBodys.endsWith('"')) {
                    cleanBodys = cleanBodys.substring(1, cleanBodys.length - 1);
                }
                return JSON.parse(cleanBodys);
            }

            return item.bodys || {};
        } catch (error) {
            return null;
        }
    }

    function collectAlbumFiles(list, query) {
        const { memberName } = query;
        const files = [];

        list.forEach(item => {
            const bodyObj = parseRoomAlbumBody(item);
            if (!bodyObj) return;

            const isVideo = item.sourceType === 'VIDEO';
            const rawUrl = String(bodyObj.url || '').trim();
            if (!rawUrl) return;
            const safeUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : window.YayaRendererUtils.normalize48Url?.(rawUrl);
            if (!safeUrl) return;
            const id = item.msgIdClient || item.msgIdServer || item.msgId || item.id;
            const key = id ? 'id:' + id : JSON.stringify([safeUrl, item.createTime]);
            if (query.seen.has(key)) return;
            query.seen.add(key);

            const ext = bodyObj.ext || (isVideo ? 'mp4' : 'jpg');
            const base = `【${memberName}】房间相册_${item.createTime || Date.now()}`;
            let dlFilename = base + '.' + ext;
            let suffix = 1;
            while (query.filenames.has(dlFilename)) dlFilename = base + '_' + (++suffix) + '.' + ext;
            query.filenames.add(dlFilename);
            files.push({ url: safeUrl, filename: dlFilename, isVideo, senderName: item.starName || memberName, time: item.createTime });
        });
        return files;
    }

    function renderRoomAlbumItems(files, container, query) {
        const { memberName } = query;
        const fragment = document.createDocumentFragment();
        for (const { url: safeUrl, filename: dlFilename, isVideo, senderName, time } of files) {
            const card = document.createElement('div');
            card.className = 'photo-nft-card';
            const dateStr = formatRoomAlbumTime(time);
            const downloadIcon = `
        <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" style="margin-right:4px;">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="7 10 12 15 17 10"></polyline>
            <line x1="12" y1="15" x2="12" y2="3"></line>
        </svg>保存
    `;

            const mediaContainer = document.createElement('div');
            mediaContainer.style.cssText = 'aspect-ratio: 1 / 1; width: 100%; display: flex; align-items: center; justify-content: center; background: var(--input-bg); border-bottom: 1px solid var(--border); overflow: hidden; position: relative;';

            if (isVideo) {
                renderRoomAlbumVideo(mediaContainer, safeUrl, query);
            } else {
                renderRoomAlbumImage(mediaContainer, safeUrl);
            }

            const infoContainer = document.createElement('div');
            infoContainer.style.padding = '12px';
            infoContainer.innerHTML = `
        <div style="font-size: 13px; font-weight: bold; color: var(--text); margin-bottom: 2px;">
            <span class="album-sender"></span>
        </div>
        <div style="font-size: 11px; color: var(--text-sub); margin-bottom: 10px;">${dateStr}</div>

        <div>
            <button class="btn btn-secondary btn-full album-single-dl-btn" style="height: 30px; font-size: 12px; border-radius: 6px;">
                ${downloadIcon}
            </button>
        </div>
    `;

            infoContainer.querySelector('.album-sender').textContent = senderName;
            const save = infoContainer.querySelector('.album-single-dl-btn');
            save.dataset.url = safeUrl;
            save.dataset.filename = dlFilename;
            save.onclick = () => downloadMediaFileIconMode(safeUrl, dlFilename, save, save.innerHTML, 'media', '【' + memberName + '】房间相册');
            card.appendChild(mediaContainer);
            card.appendChild(infoContainer);
            fragment.appendChild(card);
        }
        thumbnails.observe(fragment);
        container.appendChild(fragment);
    }

    function formatRoomAlbumTime(timestamp) {
        if (!timestamp) return '未知时间';
        const date = new Date(Number(timestamp));
        const pad = value => String(value).padStart(2, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    function releaseVideo(video) {
        if (!video.hasAttribute('src')) return;
        video.pause();
        video.removeAttribute('src');
        video.load();
        if (getCurrentPlayingVideo?.() === video) setCurrentPlayingVideo(null);
        video.controls = false;
        video.style.objectFit = 'cover';
        const overlay = video.nextElementSibling;
        overlay.style.opacity = '1';
        overlay.style.pointerEvents = '';
    }

    function createVideoObserver(query) {
        return new IntersectionObserver(entries => {
            if (query !== albumQuery) return;
            for (const { target: video, isIntersecting } of entries) {
                if (isIntersecting) {
                    if (!video.hasAttribute('src')) {
                        video.preload = 'metadata';
                        video.src = video.dataset.src;
                    }
                } else if (video.paused) {
                    releaseVideo(video);
                }
            }
        }, { root: view, rootMargin: '400px 0px' });
    }


    function renderRoomAlbumVideo(mediaContainer, safeUrl, query) {
        mediaContainer.innerHTML = `
            <video preload="none"
                   style="width: 100%; height: 100%; object-fit: cover; background: #000; transition: transform 0.4s cubic-bezier(0.25, 0.46, 0.45, 0.94);"></video>

            <div class="album-video-overlay" style="position: absolute; top: 0; left: 0; width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,0.15); cursor: pointer; transition: opacity 0.3s;">
                <div style="position: absolute; top: 8px; right: 8px; background: rgba(0,0,0,0.62); color: white; font-size: 11px; padding: 2px 6px; border-radius: 4px;">🎬 视频</div>
                <div class="album-play-btn" style="width: 48px; height: 48px; border-radius: 50%; background: rgba(0,0,0,0.45); display: flex; align-items: center; justify-content: center; border: 1px solid rgba(255,255,255,0.6); box-shadow: 0 4px 12px rgba(0,0,0,0.15); transition: transform 0.2s ease, background-color 0.2s ease, border-color 0.2s ease;">
                    <svg viewBox="0 0 24 24" width="24" height="24" fill="white" style="margin-left: 4px;"><path d="M8 5v14l11-7z"/></svg>
                </div>
            </div>
        `;

        const overlay = mediaContainer.querySelector('.album-video-overlay');
        const playBtn = mediaContainer.querySelector('.album-play-btn');
        const videoEl = mediaContainer.querySelector('video');
        videoEl.dataset.src = safeUrl.split('#')[0] + '#t=0.1';
        videoEl.onpause = () => {
            if (!videoEl.isConnected || !view || !videoEl.paused) return;
            const bounds = view.getBoundingClientRect();
            const rect = videoEl.getBoundingClientRect();
            if (rect.bottom < bounds.top - 400 || rect.top > bounds.bottom + 400) releaseVideo(videoEl);
        };
        if (!query.videoObserver && typeof IntersectionObserver === 'function') {
            query.videoObserver = createVideoObserver(query);
        }
        query.videoObserver?.observe(videoEl);

        overlay.onmouseenter = () => {
            playBtn.style.transform = 'scale(1.15)';
            playBtn.style.background = 'var(--primary)';
            playBtn.style.borderColor = 'var(--primary)';
            videoEl.style.transform = 'scale(1.05)';
        };
        overlay.onmouseleave = () => {
            playBtn.style.transform = 'scale(1)';
            playBtn.style.background = 'rgba(0,0,0,0.45)';
            playBtn.style.borderColor = 'rgba(255,255,255,0.6)';
            videoEl.style.transform = 'scale(1)';
        };
        overlay.onclick = event => {
            event.stopPropagation();
            if (!videoEl.src) videoEl.src = videoEl.dataset.src;

            overlay.style.opacity = '0';
            overlay.style.pointerEvents = 'none';
            videoEl.style.transform = 'scale(1)';
            videoEl.style.objectFit = 'contain';
            videoEl.controls = true;

            const currentVideo = getCurrentPlayingVideo ? getCurrentPlayingVideo() : null;
            const currentAudio = getCurrentPlayingAudio ? getCurrentPlayingAudio() : null;
            if (currentVideo && currentVideo !== videoEl) currentVideo.pause();
            if (currentAudio) currentAudio.pause();
            setCurrentPlayingVideo(videoEl);
            videoEl.play().catch(() => {
                if (albumQuery === query && videoEl.hasAttribute('src')) {
                    releaseVideo(videoEl);
                    showToast('视频播放失败，请重试');
                }
            });
        };
    }

    function renderRoomAlbumImage(mediaContainer, safeUrl) {
        const imgEl = document.createElement('img');
        imgEl.src = EMPTY_IMAGE_SRC;
        imgEl.decoding = 'async';
        imgEl.dataset.fullUrl = safeUrl;
        imgEl.dataset.width = '520';
        imgEl.dataset.thumbUrl = getOptimizedThumbUrl?.(safeUrl, 520) || safeUrl;
        imgEl.dataset.loading = '1';
        imgEl.style.cssText = 'width: 100%; height: 100%; object-fit: cover; object-position: center; cursor: zoom-in; transition: transform 0.3s;';
        imgEl.onclick = () => openImageModal(safeUrl);
        imgEl.draggable = true;
        imgEl.ondragstart = event => dragOriginalImage(event, safeUrl);
        mediaContainer.appendChild(imgEl);
        imgEl.onmouseenter = () => { imgEl.style.transform = 'scale(1.05)'; };
        imgEl.onmouseleave = () => { imgEl.style.transform = 'scale(1)'; };
    }

    window.openImageModal = window.openImageModal || openImageModal;

    return {
        downloadAllRoomAlbum,
        handleRoomAlbumSearch,
        selectRoomAlbumMember,
        fetchRoomAlbum
    };
}
