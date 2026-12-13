import { createGalleryThumbnails, dragOriginalImage, EMPTY_IMAGE_SRC } from './gallery-thumbnails.mjs';

export function createMemberWeiboFeature(deps) {
    const statusDots = window.desktop?.platform === 'web' ? '...' : '';
    const { escapeHtml, escapeJsString, normalize48Url } = window.YayaRendererUtils;
    const {
        getAppToken,
        getMemberData,
        getMemberDataLoaded,
        loadMemberData,
        getPinyinInitials,
        memberSortLogic,
        getTeamStyle,
        getOptimizedThumbUrl,
        ipcRenderer,
        showToast,
        openExternal,
        openImageModal
    } = deps;

    let weiboQuery = null;
    let openRevision = 0;
    let memberSearchValue = '';
    let weiboRenderToken = 0;
    let weiboAppendFrame = 0;
    const thumbnails = createGalleryThumbnails(ipcRenderer, getWeiboScrollRoot);

    function normalizeWeiboJumpUrl(ext) {
        const candidates = [
            ext?.jumpPath,
            ext?.url,
            ext?.schemeUrl,
            ext?.weiboUrl,
            ext?.shareUrl
        ].map(value => String(value || '').trim()).filter(Boolean);

        for (const value of candidates) {
            if (/^https?:\/\//i.test(value)) return value;
            if (/^(?:m\.)?weibo\.cn\//i.test(value)) return `https://${value}`;
            if (/^\/(?:status|detail)\//i.test(value)) return `https://m.weibo.cn${value}`;
            const statusMatch = value.match(/(?:status|detail)[/?#:]?([A-Za-z0-9]+)/i);
            if (statusMatch && statusMatch[1]) return `https://m.weibo.cn/status/${statusMatch[1]}`;
        }

        const id = String(ext?.id || '').trim();
        if (/^\d{6,}$/.test(id)) return `https://m.weibo.cn/status/${id}`;

        return '';
    }

    function getResultBox() {
        return document.getElementById('member-weibo-search-results');
    }

    function getMemberId() {
        return String(document.getElementById('member-weibo-member-id')?.value || '').trim();
    }

    function getMemberName() {
        return String(document.getElementById('member-weibo-member-input')?.value || '').trim();
    }

    function bindMemberWeiboSearchDismiss() {
        document.addEventListener('click', (event) => {
            const resultBox = getResultBox();
            if (!resultBox || window.getComputedStyle(resultBox).display === 'none') return;

            const input = document.getElementById('member-weibo-member-input');
            if ((input && input.contains(event.target)) || resultBox.contains(event.target)) return;

            resultBox.style.display = 'none';
        });
    }

    function formatTime(value) {
        const date = new Date(Number(value) || value || Date.now());
        if (Number.isNaN(date.getTime())) return '';
        const pad = num => String(num).padStart(2, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    function parseExtInfo(item) {
        if (!item || !item.extInfo) return {};
        try {
            const text = typeof item.extInfo === 'string'
                ? item.extInfo.replace(/:\s*([0-9]{16,})/g, ':"$1"')
                : item.extInfo;
            return typeof text === 'string' ? JSON.parse(text) : text;
        } catch (error) {
            return {};
        }
    }

    function normalizeWeiboList(content) {
        if (!content || typeof content !== 'object') return [];
        if (Array.isArray(content)) return content;
        return content.message || content.messageList || content.data || [];
    }

    function resetWeiboRenderState(container) {
        if (weiboAppendFrame) {
            cancelAnimationFrame(weiboAppendFrame);
        }

        weiboAppendFrame = 0;
        thumbnails.reset();

        if (container) {
            container.style.height = '';
            container.style.position = '';
        }
    }

    function getWeiboScrollRoot() {
        return document.getElementById('view-member-weibo') || null;
    }

    function openWeiboUrl(url) {
        const target = String(url || '').trim();
        if (!target) return;
        if (!/^https?:\/\//i.test(target)) {
            showToast('这条微博没有可打开的原文链接');
            return;
        }
        try {
            if (typeof openExternal === 'function') {
                openExternal(target);
            } else {
                window.open(target, '_blank');
            }
        } catch (error) {
            window.open(target, '_blank');
        }
    }

    function waitForPaReady(timeoutMs = 5000) {
        if (typeof window.getPA !== 'function') {
            return Promise.resolve(null);
        }

        const firstPa = window.getPA();
        if (firstPa) {
            return Promise.resolve(firstPa);
        }

        return new Promise(resolve => {
            const startedAt = Date.now();
            const timer = setInterval(() => {
                const pa = typeof window.getPA === 'function' ? window.getPA() : null;
                if (pa || Date.now() - startedAt >= timeoutMs) {
                    clearInterval(timer);
                    resolve(pa || null);
                }
            }, 100);
        });
    }

    function getResultMessage(result) {
        if (!result) return '未知错误';
        return result.msg
            || result.message
            || result.data?.message
            || result.data?.msg
            || result.data?.error
            || '未知错误';
    }

    function handleMemberWeiboSearch(keyword) {
        if (keyword !== memberSearchValue) {
            memberSearchValue = String(keyword || '');
            const idInput = document.getElementById('member-weibo-member-id');
            if (idInput) idInput.value = '';
            clearWeiboQuery();
        }
        const resultBox = getResultBox();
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
            const name = String(member.ownerName || member.name || '').trim();
            const pinyin = String(member.pinyin || '');
            const initials = typeof getPinyinInitials === 'function' ? getPinyinInitials(pinyin) : '';
            return name.includes(keyword)
                || pinyin.toLowerCase().includes(lowerKeyword)
                || String(initials).toLowerCase().includes(lowerKeyword);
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
            const memberId = member.id || member.userId || member.ownerId || member.memberId || '';
            const displayName = member.ownerName || member.name || '';

            return `<div class="suggestion-item"
                        onclick="selectMemberWeiboMember('${escapeJsString(displayName)}', '${escapeJsString(memberId)}')"
                        style="display: flex; justify-content: space-between; align-items: center;">
                        <span style="font-weight:bold; ${baseStyle}">${escapeHtml(displayName)}</span>
                        <span class="team-tag" style="${baseStyle} ${colorStyle}">${escapeHtml(member.team || member.groupName || '')}</span>
                    </div>`;
        }).join('');
        resultBox.style.display = 'block';
    }

    function selectMemberWeiboMember(name, memberId) {
        const input = document.getElementById('member-weibo-member-input');
        const idInput = document.getElementById('member-weibo-member-id');
        const resultBox = getResultBox();
        memberSearchValue = name || '';
        if (input) input.value = memberSearchValue;
        if (idInput) idInput.value = memberId || '';
        if (resultBox) resultBox.style.display = 'none';
        return fetchMemberWeibo();
    }

    async function openMemberWeiboById(memberId) {
        const normalizedMemberId = String(memberId || '').trim();
        if (!/^\d{1,32}$/.test(normalizedMemberId)) return false;
        const revision = ++openRevision;
        const token = getAppToken?.();
        const generation = window.getPocketAccountSessionGeneration?.();

        if (!getMemberDataLoaded() && typeof loadMemberData === 'function') {
            try {
                await loadMemberData();
            } catch (error) {
                console.warn('按成员 ID 打开微博时加载成员资料失败:', error);
            }
        }

        const memberList = Array.isArray(getMemberData()) ? getMemberData() : [];
        if (revision !== openRevision || token !== getAppToken?.()
            || generation !== window.getPocketAccountSessionGeneration?.()) return false;
        const member = memberList.find(item => [
            item?.id,
            item?.userId,
            item?.ownerId,
            item?.memberId
        ].some(value => String(value || '') === normalizedMemberId));
        const displayName = String(member?.ownerName || member?.name || '').trim();
        selectMemberWeiboMember(displayName, normalizedMemberId);
        return true;
    }

    function clearWeiboQuery() {
        openRevision += 1;
        weiboRenderToken += 1;
        const state = weiboQuery;
        weiboQuery = null;
        if (!state) return;
        state.observer?.disconnect();
        resetWeiboRenderState(state.container);
        state.container.replaceChildren();
        state.container.className = '';
    }

    function currentWeiboQuery(state) {
        return state === weiboQuery && state.token === getAppToken?.()
            && state.generation === window.getPocketAccountSessionGeneration?.();
    }

    function observeWeiboPage(state) {
        if (!currentWeiboQuery(state) || !state.nextTime) return;
        const marker = document.createElement('div');
        marker.className = 'page-status';
        marker.style.minHeight = '1px';
        marker.setAttribute('role', 'status');
        state.container.appendChild(marker);
        state.observer = new IntersectionObserver(entries => {
            if (!entries.at(-1)?.isIntersecting || !currentWeiboQuery(state) || !marker.isConnected) return;
            state.observer.disconnect();
            marker.remove();
            void loadWeiboPage(state);
        }, { root: getWeiboScrollRoot(), rootMargin: '0px 0px 240px 0px' });
        state.observer.observe(marker);
    }

    function fetchMemberWeibo() {
        const container = document.getElementById('member-weibo-result-container');
        const ownerId = getMemberId();
        const token = getAppToken?.();
        if (!token) return showToast('请先在“账号设置”中登录');
        if (!ownerId) return showToast('请先搜索并选择成员');
        if (!container || (weiboQuery?.loading && weiboQuery.ownerId === ownerId && currentWeiboQuery(weiboQuery))) return;
        clearWeiboQuery();
        window.syncWebMemberWeiboRoute?.(ownerId);
        const state = {
            container, token, ownerId, generation: window.getPocketAccountSessionGeneration?.(),
            nextTime: 0, cursors: new Set(), ids: new Set(), loading: false, observer: null
        };
        weiboQuery = state;
        const root = getWeiboScrollRoot();
        if (root) root.scrollTop = 0;
        return loadWeiboPage(state);
    }

    async function loadWeiboPage(state) {
        if (!currentWeiboQuery(state) || state.loading) return;
        const { container, token, ownerId, nextTime } = state;
        state.loading = true;
        const status = document.createElement('div');
        status.className = nextTime ? 'page-status' : 'empty-state';
        status.textContent = nextTime ? `加载中${statusDots}` : `正在读取成员微博${statusDots}`;
        container.appendChild(status);
        try {
            const pa = await waitForPaReady();
            if (!currentWeiboQuery(state)) return;
            if (!pa) throw new Error('SDK 还没加载完成，请稍后再试');
            const result = await ipcRenderer.invoke('fetch-member-weibo', { token, pa, ownerId, nextTime });
            if (!currentWeiboQuery(state)) return;
            if (!result?.success || !result.content) throw new Error(getResultMessage(result));
            const list = normalizeWeiboList(result.content);
            if (!Array.isArray(list)) throw new Error('微博数据格式无效');
            const items = list.filter(item => {
                const id = String(item.msgIdClient || item.msgidClient || item.msgIdServer || item.msgId || parseExtInfo(item).id || '');
                if (!id) return true;
                if (state.ids.has(id)) return false;
                state.ids.add(id);
                return true;
            });
            state.cursors.add(nextTime);
            const next = Number(result.content.nextTime);
            state.nextTime = Number.isFinite(next) && next > 0 && !state.cursors.has(next) ? next : 0;
            if (!items.length) {
                if (!nextTime) container.innerHTML = '<div class="empty-state">该成员暂无微博动态</div>';
                return;
            }
            renderWeiboItems(items, container, weiboRenderToken, () => observeWeiboPage(state));
        } catch (error) {
            if (!currentWeiboQuery(state)) return;
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'btn btn-secondary';
            retry.textContent = '加载失败，点击重试';
            retry.title = error.message || '加载失败';
            retry.onclick = () => {
                retry.remove();
                void loadWeiboPage(state);
            };
            container.appendChild(retry);
        } finally {
            status.remove();
            state.loading = false;
        }
    }

    function setupWeiboEventDelegation(container) {
        if (container.dataset.weiboDelegationReady) return;
        container.dataset.weiboDelegationReady = '1';

        container.addEventListener('dragstart', event => {
            dragOriginalImage(event, event.target.closest('.member-weibo-image-btn')?.dataset.url);
        });

        container.addEventListener('click', function (event) {
            const imageBtn = event.target.closest('.member-weibo-image-btn');
            if (imageBtn) {
                event.stopPropagation();
                const url = imageBtn.getAttribute('data-url');
                if (url && typeof openImageModal === 'function') openImageModal(url);
                return;
            }

            const openBtn = event.target.closest('.member-weibo-open-btn');
            if (openBtn) {
                event.stopPropagation();
                const url = openBtn.getAttribute('data-jump-path');
                if (url) openWeiboUrl(url);
            }
        });
    }

    function renderWeiboItems(list, container, renderToken, onComplete) {
        if (renderToken !== weiboRenderToken) return;
        setupWeiboEventDelegation(container);
        container.className = 'member-weibo-list';

        appendWeiboItemsBatched(list, container, renderToken, onComplete);
    }

    function appendWeiboItemsBatched(list, container, renderToken, onComplete) {
        const BATCH_SIZE = 3;
        let index = 0;

        function appendNextBatch() {
            weiboAppendFrame = 0;
            if (renderToken !== weiboRenderToken) return;

            const fragment = document.createDocumentFragment();
            const cards = [];
            const end = Math.min(index + BATCH_SIZE, list.length);
            for (; index < end; index += 1) {
                const card = buildWeiboCard(list[index]);
                cards.push(card);
                fragment.appendChild(card);
            }
            container.appendChild(fragment);
            cards.forEach(card => thumbnails.observe(card));

            if (index < list.length) {
                weiboAppendFrame = requestAnimationFrame(appendNextBatch);
            } else onComplete();
        }

        weiboAppendFrame = requestAnimationFrame(appendNextBatch);
    }

    function buildWeiboCard(item) {
        const ext = parseExtInfo(item);
        const images = Array.isArray(ext.coverUrlList)
            ? ext.coverUrlList
            : (ext.coverUrl ? [ext.coverUrl] : []);
        const jumpPath = normalizeWeiboJumpUrl(ext);
        const content = ext.content || item.bodys || '';
        const displayName = ext.user?.nickname || getMemberName() || '成员';
        const avatar = normalize48Url(ext.user?.avatar || '');
        const dateText = formatTime(item.msgTime);

        const card = document.createElement('article');
        card.className = 'member-weibo-card';
        card.innerHTML = `
            <div class="member-weibo-head">
                <img class="member-weibo-avatar" src="${escapeHtml(avatar || './icon.png')}" loading="lazy" decoding="async" onerror="this.src='./icon.png'" alt="${escapeHtml(displayName)}">
                <div class="member-weibo-meta">
                    <div class="member-weibo-name">${escapeHtml(displayName)}</div>
                    <div class="member-weibo-time">${escapeHtml(dateText)}</div>
                </div>
                ${jumpPath ? `<button class="btn btn-secondary member-weibo-open-btn" data-jump-path="${escapeHtml(jumpPath)}">微博原文</button>` : ''}
            </div>
            <div class="member-weibo-text">${escapeHtml(content || '微博')}</div>
            ${images.length ? `
                <div class="member-weibo-images member-weibo-images-${Math.min(images.length, 4)}">
                    ${images.slice(0, 9).map((url, index) => {
                        const fullUrl = normalize48Url(url);
                        const width = images.length === 1 ? 520 : 360;
                        const thumbUrl = typeof getOptimizedThumbUrl === 'function' ? getOptimizedThumbUrl(fullUrl, width) : fullUrl;
                        return `<button class="member-weibo-image-btn" draggable="true" data-url="${escapeHtml(fullUrl)}" aria-label="查看微博图片 ${index + 1}">
                            <img class="member-weibo-thumb" src="${EMPTY_IMAGE_SRC}" data-full-url="${escapeHtml(fullUrl)}" draggable="false" data-width="${width}" data-thumb-url="${escapeHtml(thumbUrl)}" data-loading="1" decoding="async" alt="">
                        </button>`;
                    }).join('')}
                </div>
            ` : ''}
        `;
        return card;
    }

    bindMemberWeiboSearchDismiss();
    window.addEventListener?.('yaya:account-state-changed', () => {
        if (weiboQuery && !currentWeiboQuery(weiboQuery)) clearWeiboQuery();
    });

    return {
        handleMemberWeiboSearch,
        selectMemberWeiboMember,
        openMemberWeiboById,
        fetchMemberWeibo
    };
}
