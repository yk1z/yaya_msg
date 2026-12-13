import { dragOriginalImage } from './gallery-thumbnails.mjs';

export function createMemberPhotosFeature(deps) {
    const {
        getAppToken,
        getMemberData,
        getMemberDataLoaded,
        loadMemberData,
        getPinyinInitials,
        memberSortLogic,
        getTeamStyle,
        ipcRenderer,
        showToast,
        createCustomAudioPlayer,
        getAlbumVideoObserver,
        getCurrentPlayingAudio,
        getCurrentPlayingVideo,
        setCurrentPlayingVideo,
        getOptimizedThumbUrl,
        openImageModal
    } = deps;

    const { normalizeUrl, escapeHtml } = window.YayaRendererUtils;
    const view = document.getElementById('view-photos');
    const container = document.getElementById('photos-result-container');
    const status = document.getElementById('photos-status');
    const pageSize = 20;
    let query = null;
    let revision = 0;

    function resetPhotos() {
        revision++;
        query = null;
        const observer = getAlbumVideoObserver?.();
        container?.querySelectorAll('video').forEach(video => {
            observer?.unobserve(video);
            video.pause();
            if (getCurrentPlayingVideo?.() === video) setCurrentPlayingVideo(null);
        });
        container?.querySelectorAll('audio').forEach(audio => audio.pause());
        if (container) {
            container.replaceChildren();
            container.className = '';
        }
        if (status) status.textContent = '';
        if (view) view.scrollTop = 0;
    }

    window.addEventListener('yaya:account-state-changed', resetPhotos);

    function getPhotoSearchResultBox() {
        return document.getElementById('photo-search-results');
    }

    function handlePhotoSearch(keyword) {
        const resultBox = getPhotoSearchResultBox();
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

        resultBox.replaceChildren(...matches.slice(0, 10).map(member => {
            const inactive = member.isInGroup === false;
            const row = document.createElement('div');
            row.className = 'suggestion-item';
            row.style.cssText = 'display:flex; justify-content:space-between; align-items:center;';
            if (inactive) row.style.opacity = '0.6';
            const label = document.createElement('span');
            label.style.fontWeight = 'bold';
            label.textContent = member.ownerName;
            const team = document.createElement('span');
            team.className = 'team-tag';
            team.style.cssText = getTeamStyle?.(member.team, inactive) || '';
            team.textContent = member.team || '';
            row.append(label, team);
            row.onclick = () => selectPhotoMember(member.ownerName, member.id || member.userId || member.ownerId || member.memberId);
            return row;
        }));
        resultBox.style.display = 'block';
    }

    function selectPhotoMember(name, userId) {
        const inputEl = document.getElementById('photo-member-input');
        const idEl = document.getElementById('photo-member-id');
        const resultBox = getPhotoSearchResultBox();

        if (inputEl) inputEl.value = name || '';
        if (idEl) idEl.value = userId || '';
        if (resultBox) resultBox.style.display = 'none';
        return fetchAllMemberPhotos();
    }

    async function openMemberPhotosById(memberId) {
        const normalizedMemberId = String(memberId || '').trim();
        if (!/^\d{1,32}$/.test(normalizedMemberId)) return false;

        const pending = ++revision;
        if (!getMemberDataLoaded() && typeof loadMemberData === 'function') {
            try {
                await loadMemberData();
            } catch (error) {
                console.warn('按成员 ID 打开个人相册时加载成员资料失败:', error);
            }
        }

        const memberList = Array.isArray(getMemberData()) ? getMemberData() : [];
        if (pending !== revision) return false;
        const member = memberList.find(item => [
            item?.id,
            item?.userId,
            item?.ownerId,
            item?.memberId
        ].some(value => String(value || '') === normalizedMemberId));
        selectPhotoMember(member?.ownerName || member?.name || '', normalizedMemberId);
        return true;
    }

    async function fetchAllMemberPhotos() {
        const first = fetchMemberPhotos(false);
        const state = query;
        await first;
        while (state && query === state && state.more && !state.loading) {
            const previousPage = state.page;
            await fetchMemberPhotos(true);
            if (query !== state || !state.more || previousPage === state.page) break;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }

    async function fetchMemberPhotos(isLoadMore = false) {
        if (!container) return;
        const memberId = String(document.getElementById('photo-member-id')?.value || '').trim();
        const token = getAppToken ? getAppToken() : window.getAppToken?.();
        if (!isLoadMore) {
            resetPhotos();
            if (!token) return showToast('请先在“账号设置”中登录');
            if (!memberId) return showToast('请先搜索并选择成员');
            query = {
                memberId, token, page: 0, loading: false, more: true, seen: new Set(),
                memberName: document.getElementById('photo-member-input')?.value || '成员'
            };
            container.innerHTML = '<div class="empty-state">正在加载个人相册</div>';
            window.syncWebMemberPhotosRoute?.(memberId);
        }

        const state = query;
        if (!state?.more || state.loading || state.memberId !== memberId || state.token !== token) return;
        state.loading = true;
        try {
            const result = await ipcRenderer.invoke('fetch-member-photos', {
                token, pa: window.getPA?.() || null, memberId, page: state.page, size: pageSize
            });
            if (state !== query) return;
            if (!result?.success || !result.content) throw new Error(result?.msg || '相册加载失败');

            const list = normalizePhotoList(result.content);
            const keys = new Set();
            const items = list.filter(item => {
                if (!item) return false;
                const id = item.dataId || item.id;
                const key = id ? 'id:' + id : item.url;
                if (!key) return true;
                if (state.seen.has(key) || keys.has(key)) return false;
                keys.add(key);
                return true;
            });
            if (!state.page) {
                container.replaceChildren();
                if (!items.length) {
                    state.more = false;
                    container.innerHTML = '<div class="empty-state">该成员暂无相册内容</div>';
                    return;
                }
                container.className = 'photo-card-grid';
            }
            renderPhotoItems(items, container, state.memberName);
            keys.forEach(key => state.seen.add(key));
            state.page++;
            state.more = list.length >= pageSize && items.length > 0 && result.content.hasMore !== false;
            if (status) {
                const total = container.childElementCount;
                status.textContent = window.YayaRendererUtils.t(state.more
                    ? `已获取 ${total} 条` : `共获取 ${total} 条 (已到底部)`);
            }
        } catch (error) {
            if (state !== query) return;
            if (state.page) return showToast('加载失败，请重新选择成员');
            state.more = false;
            container.innerHTML = '<div class="empty-state"><p></p><button class="btn btn-secondary" type="button">重试</button></div>';
            container.querySelector('p').textContent = error.message;
            container.querySelector('button').onclick = () => fetchAllMemberPhotos();
        } finally {
            state.loading = false;
        }
    }

    function normalizePhotoList(content) {
        if (Array.isArray(content)) {
            return content;
        }

        if (!content || typeof content !== 'object') {
            return [];
        }

        let list = content.nftList || content.list || content.data || content.records || content.message || [];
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

    function renderPhotoItems(list, container, memberName) {
        const fragment = document.createDocumentFragment();
        list.forEach(item => {
            const card = document.createElement('div');
            card.className = 'photo-nft-card';

            const raw = String(item.url || '').trim();
            const safeUrl = normalizeUrl(raw, { baseUrl: 'https://source.48.cn/' });
            const isAudio = item.sourceType === 3 || /\.(aac|mp3)(?:[?#]|$)/i.test(safeUrl) || item.audioInfo;
            const isVideo = item.sourceType === 2 || /\.mp4(?:[?#]|$)/i.test(safeUrl) || item.videoInfo;
            const extMatch = safeUrl.match(/\.([a-zA-Z0-9]+)(?:[\?#]|$)/);
            const ext = extMatch ? extMatch[1] : (isAudio ? 'aac' : (isVideo ? 'mp4' : 'png'));
            const dlFilename = `【${memberName}】个人相册_${item.dataId || item.id || Date.now()}.${ext}`;

            let dateStr = '未知时间';
            if (item.createTime || item.ctime) {
                const date = new Date(Number(item.createTime || item.ctime));
                const pad = value => String(value).padStart(2, '0');
                dateStr = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
            }

            const costHtml = item.money
                ? `<span style="color: #fa8c16; font-weight: bold; font-size: 13px;">${escapeHtml(item.money)} 🍗</span>`
                : `<span style="color: #52c41a; font-weight: bold; font-size: 13px;">免费</span>`;

            const downloadIcon = `
        <svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" style="margin-right:4px;">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="7 10 12 15 17 10"></polyline>
            <line x1="12" y1="15" x2="12" y2="3"></line>
        </svg>保存
    `;

            const mediaContainer = document.createElement('div');
            mediaContainer.style.cssText = 'aspect-ratio: 1 / 1; width: 100%; display: flex; align-items: center; justify-content: center; background: var(--input-bg); border-bottom: 1px solid var(--border); overflow: hidden; position: relative;';

            if (!safeUrl) {
                mediaContainer.textContent = '暂无预览';
            } else if (isAudio) {
                renderAudioPhoto(mediaContainer, safeUrl);
            } else if (isVideo) {
                renderVideoPhoto(mediaContainer, safeUrl, item.picPath);
            } else {
                renderImagePhoto(mediaContainer, safeUrl);
            }

            const infoContainer = document.createElement('div');
            infoContainer.style.padding = '12px';
            infoContainer.innerHTML = `
        <div style="font-size: 12px; color: var(--text-sub); margin-bottom: 6px;">${dateStr}</div>
        <div style="display: flex; justify-content: space-between; align-items: center;">
            ${costHtml}
            <span style="font-size: 12px; color: var(--text-sub);">发行: ${escapeHtml(item.total || '不限')} | 已售: ${escapeHtml(item.sold || 0)}</span>
        </div>
        <div style="margin-top: 12px;">
            <button class="btn btn-secondary btn-full" style="height: 32px; font-size: 12px; border-radius: 16px;">
                ${downloadIcon}
            </button>
        </div>
    `;

            const save = infoContainer.querySelector('button');
            save.disabled = !safeUrl;
            save.onclick = () => window.downloadMediaFileIconMode(safeUrl, dlFilename, save, save.innerHTML);
            card.appendChild(mediaContainer);
            card.appendChild(infoContainer);
            fragment.appendChild(card);
        });
        container.appendChild(fragment);
    }

    function renderAudioPhoto(mediaContainer, safeUrl) {
        const audioPlayer = createCustomAudioPlayer(safeUrl);
        mediaContainer.style.flexDirection = 'column';
        mediaContainer.style.background = 'linear-gradient(145deg, var(--input-bg) 0%, rgba(var(--desktop-accent-rgb, 155, 106, 156), 0.06) 100%)';
        mediaContainer.appendChild(audioPlayer);
        mediaContainer.classList.add('album-audio-media');
        window.YayaRendererFeatures.voiceTranscription?.attachTo(audioPlayer);
    }

    function renderVideoPhoto(mediaContainer, safeUrl, picPath) {
        const coverUrl = picPath ? (picPath.startsWith('http') ? picPath : `https://source.48.cn${picPath}`) : '';
        mediaContainer.innerHTML = `
            <video data-src="${safeUrl}#t=0.1" preload="none" ${coverUrl ? `poster="${coverUrl}"` : ''}
                   style="width: 100%; height: 100%; object-fit: cover; background: #000; transition: transform 0.4s cubic-bezier(0.25, 0.46, 0.45, 0.94);"></video>

            <div class="album-video-overlay" style="position: absolute; top: 0; left: 0; width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,0.15); cursor: pointer; transition: opacity 0.3s;">
                <div style="position: absolute; top: 8px; right: 8px; background: rgba(0,0,0,0.62); color: white; font-size: 11px; padding: 2px 6px; border-radius: 4px;">视频</div>

                <div class="album-play-btn" style="width: 48px; height: 48px; border-radius: 50%; background: rgba(0,0,0,0.45); display: flex; align-items: center; justify-content: center; border: 1px solid rgba(255,255,255,0.6); box-shadow: 0 4px 12px rgba(0,0,0,0.15); transition: transform 0.2s ease, background-color 0.2s ease, border-color 0.2s ease;">
                    <svg viewBox="0 0 24 24" width="24" height="24" fill="white" style="margin-left: 4px;"><path d="M8 5v14l11-7z"/></svg>
                </div>
            </div>
        `;

        const overlay = mediaContainer.querySelector('.album-video-overlay');
        const playBtn = mediaContainer.querySelector('.album-play-btn');
        const videoEl = mediaContainer.querySelector('video');
        const observer = getAlbumVideoObserver ? getAlbumVideoObserver() : null;
        if (observer) {
            observer.observe(videoEl);
        }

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
            videoEl.play();
        };
    }

    function renderImagePhoto(mediaContainer, safeUrl) {
        const thumbUrl = typeof getOptimizedThumbUrl === 'function' ? getOptimizedThumbUrl(safeUrl) : safeUrl;
        mediaContainer.innerHTML = `<img src="${thumbUrl}" loading="lazy" decoding="async" onclick="openImageModal('${safeUrl}')" style="width:100%; height:100%; object-fit:cover; object-position:center; cursor:zoom-in; transition: transform 0.3s;">`;
        const imgEl = mediaContainer.querySelector('img');
        imgEl.ondragstart = event => dragOriginalImage(event, safeUrl);
        imgEl.onmouseenter = () => { imgEl.style.transform = 'scale(1.05)'; };
        imgEl.onmouseleave = () => { imgEl.style.transform = 'scale(1)'; };
    }

    window.openImageModal = window.openImageModal || openImageModal;

    return {
        fetchAllMemberPhotos,
        handlePhotoSearch,
        selectPhotoMember,
        openMemberPhotosById,
        fetchMemberPhotos
    };
}
