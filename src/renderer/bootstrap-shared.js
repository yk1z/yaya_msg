        let memberData = [];
        let isMemberDataLoaded = false;
        let memberDataLoadPromise = null;
        const MEMBER_DATA_URL = 'https://data.gnz.hk/members.json';
        const MEMBER_DATA_CACHE_KEY = 'yaya_member_data_cache_v1';
        const desktopMemberDirectory = window.desktop?.memberDirectory;

        function showShield(status = '正在处理', detail = '') {
            const shield = document.getElementById('loading-shield');
            const statusEl = document.getElementById('shield-status');
            const detailEl = document.getElementById('shield-detail');

            if (shield) {
                window.__shieldVisible = true;
                shield.style.display = 'flex';
                shield.style.opacity = '1';
            }
            if (statusEl) statusEl.textContent = status;
            if (detailEl) detailEl.textContent = detail;
        }

        function hideShield() {
            const shield = document.getElementById('loading-shield');
            if (shield) {
                shield.style.opacity = '0';
                setTimeout(() => {
                    shield.style.display = 'none';
                    window.__shieldVisible = false;
                    window.dispatchEvent(new Event('app-shield-hidden'));
                }, 300);
            }
        }

        window.__shieldVisible = false;
        window.__appStartupComplete = false;
        window.__appStartupFailed = false;

        function isNonFatalStartupMessage(detail) {
            const text = String(detail || '');
            return /ResizeObserver loop|Script error\.?$/i.test(text)
                || (window.desktop && window.desktop.platform === 'web' && /switchView is not defined/i.test(text));
        }

        function isExternalScriptError(event) {
            const filename = String(event?.filename || '');
            if (!filename) return !event?.error && /^Script error\.?$/i.test(String(event?.message || ''));
            if (/^(?:chrome|moz|safari|edge|ms-browser)-extension:/i.test(filename)) return true;
            if (window.location?.origin && /^https?:/i.test(filename) && !filename.startsWith(window.location.origin)) return true;
            return false;
        }

        function ensureShieldReloadButton() {
            const shield = document.getElementById('loading-shield');
            if (!shield || document.getElementById('shield-reload-btn')) return;
            const btn = document.createElement('button');
            btn.id = 'shield-reload-btn';
            btn.type = 'button';
            btn.className = 'btn btn-primary';
            btn.textContent = '刷新重试';
            btn.style.marginTop = '14px';
            btn.addEventListener('click', () => window.location.reload());
            const anchor = document.getElementById('shield-detail') || document.getElementById('shield-status');
            (anchor?.parentElement || shield).appendChild(btn);
        }

        function reportFatalInitError(error, fallbackDetail = '请重启软件后重试') {
            if (window.__appStartupComplete || window.__appStartupFailed) return;

            const detail = typeof error === 'string'
                ? error
                : (error && error.message) || fallbackDetail;

            if (isNonFatalStartupMessage(detail)) {
                console.warn('忽略启动期非致命异常:', detail);
                return;
            }

            window.__appStartupFailed = true;
            console.error('启动阶段发生异常:', error);
            showShield('初始化失败', detail);
            ensureShieldReloadButton();
        }

        window.addEventListener('error', (event) => {
            if (isExternalScriptError(event)) {
                console.warn('忽略外部脚本异常:', event.filename || event.message);
                return;
            }
            reportFatalInitError(event.error || event.message, '页面脚本加载失败');
        });

        window.addEventListener('unhandledrejection', (event) => {
            if (window.__appStartupComplete) return;
            console.warn('忽略启动期未捕获异步异常:', event.reason);
        });

        function getRuntimeCacheApi() {
            return window.desktop && window.desktop.appCache ? window.desktop.appCache : null;
        }

        function readRuntimeCacheValue(key, fallbackValue) {
            const cacheApi = getRuntimeCacheApi();
            if (cacheApi && typeof cacheApi.getCacheValueSync === 'function') {
                const storedValue = cacheApi.getCacheValueSync(key, undefined);
                if (storedValue !== undefined) return storedValue;
            }

            const raw = localStorage.getItem(key);
            if (raw !== null) {
                try {
                    const parsed = JSON.parse(raw);
                    if (cacheApi && typeof cacheApi.setCacheValueSync === 'function') {
                        cacheApi.setCacheValueSync(key, parsed);
                        localStorage.removeItem(key);
                    }
                    return parsed;
                } catch (error) {
                    console.warn('成员列表缓存解析失败:', error);
                }
            }

            return fallbackValue;
        }

        function writeRuntimeCacheValue(key, value) {
            const cacheApi = getRuntimeCacheApi();
            if (cacheApi && typeof cacheApi.setCacheValueSync === 'function') {
                cacheApi.setCacheValueSync(key, value);
                localStorage.removeItem(key);
                return value;
            }

            localStorage.setItem(key, JSON.stringify(value));
            return value;
        }

        function normalizeMemberDataPayload(data) {
            const allMembers = [];
            if (Array.isArray(data)) allMembers.push(...data);
            if (data && Array.isArray(data.roomId)) allMembers.push(...data.roomId);
            if (data && Array.isArray(data.members)) allMembers.push(...data.members);
            if (data && Array.isArray(data.retired)) allMembers.push(...data.retired);
            return allMembers.filter(Boolean);
        }

        function applyMemberDataList(list) {
            const normalized = Array.isArray(list) ? list.filter(Boolean) : [];
            if (!normalized.length) return false;
            if (isMemberDataLoaded && JSON.stringify(normalized) === JSON.stringify(memberData)) return true;

            if (!window.desktop?.memberDirectory) rememberMessageRoomMembers(normalized);

            memberData = normalized;
            window.memberData = normalized;
            isMemberDataLoaded = true;
            window.isMemberDataLoaded = true;
            window.dispatchEvent(new CustomEvent('member-data-loaded', {
                detail: { count: normalized.length }
            }));
            return true;
        }

        function readCachedMemberDataList() {
            const cached = readRuntimeCacheValue(MEMBER_DATA_CACHE_KEY, null);
            if (!cached) return [];
            const payload = cached.data || cached;
            return normalizeMemberDataPayload(payload);
        }

        function writeCachedMemberDataPayload(data) {
            const members = normalizeMemberDataPayload(data);
            if (!members.length) return;
            rememberMessageRoomMembers(members);
            writeRuntimeCacheValue(MEMBER_DATA_CACHE_KEY, {
                updatedAt: Date.now(),
                data
            });
        }

        function rememberMessageRoomMembers(members) {
            const rooms = window.YayaMessageRoomFilter;
            if (!rooms) return;
            const key = 'yaya_message_room_history_v1';
            const previous = readRuntimeCacheValue(key, {}) || {};
            const history = rooms.mergeMessageRoomHistory(previous, [
                ...readCachedMemberDataList(), ...memberData, ...(Array.isArray(members) ? members : [])
            ]);
            if (JSON.stringify(previous) !== JSON.stringify(history)) writeRuntimeCacheValue(key, history);
        }

        async function fetchMemberDataPayload(force = false) {
            if (desktopMemberDirectory) return desktopMemberDirectory.load(force);
            if (window.YayaDataSync) {
                return window.YayaDataSync.read(MEMBER_DATA_URL, {
                    force: true, validate: data => normalizeMemberDataPayload(data).length > 0
                });
            }
            const res = await fetch(`${MEMBER_DATA_URL}?t=${Date.now()}`, { cache: 'no-store' });
            if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
            const data = await res.json();
            if (!normalizeMemberDataPayload(data).length) {
                throw new Error('JSON 数据格式不正确');
            }
            return data;
        }

        async function loadMemberData(options = {}) {
            const forceRefresh = !!options.forceRefresh;
            if (isMemberDataLoaded && !forceRefresh) return memberData;
            if (memberDataLoadPromise) return memberDataLoadPromise;

            const statusSpan = document.getElementById('sdk-status');
            if (statusSpan) statusSpan.innerText = window.YayaRendererUtils.t(`正在更新成员列表${window.desktop?.platform === 'web' ? '...' : ''}`);

            const loadTask = (async () => {
                const cachedMembers = readCachedMemberDataList();
                if (cachedMembers.length && !isMemberDataLoaded) {
                    applyMemberDataList(cachedMembers);
                    if (statusSpan) statusSpan.innerText = window.YayaRendererUtils.t(`成员列表缓存已载入 (${cachedMembers.length}人)`);
                }

                try {
                    const data = await fetchMemberDataPayload(forceRefresh);
                    if (!desktopMemberDirectory) writeCachedMemberDataPayload(data);
                    const allMembers = normalizeMemberDataPayload(data);
                    applyMemberDataList(allMembers);
                    if (statusSpan) statusSpan.innerText = window.YayaRendererUtils.t(`成员列表已更新 (${memberData.length}人)`);
                    return memberData;
                } catch (e) {
                    if (cachedMembers.length) {
                        applyMemberDataList(cachedMembers);
                        if (statusSpan) statusSpan.innerText = window.YayaRendererUtils.t(`成员列表更新失败，已使用缓存 (${cachedMembers.length}人)`);
                        console.warn('成员列表在线加载失败，已使用缓存:', e);
                        return memberData;
                    }

                    if (statusSpan) statusSpan.innerText = window.YayaRendererUtils.t('成员列表加载失败');
                    throw e;
                } finally {
                    if (memberDataLoadPromise === loadTask) {
                        memberDataLoadPromise = null;
                    }
                }
            })();

            memberDataLoadPromise = loadTask;
            return loadTask;
        }

        window.YayaMemberDataStore = {
            loadMemberData,
            fetchMemberDataPayload,
            normalizeMemberDataPayload,
            applyMemberDataList,
            readCachedMemberDataList,
            writeCachedMemberDataPayload
        };

        function bindMemberDataSync() {
            window.YayaDataSync.subscribe(MEMBER_DATA_URL, data => {
                writeCachedMemberDataPayload(data);
                applyMemberDataList(normalizeMemberDataPayload(data));
            }, { validate: data => normalizeMemberDataPayload(data).length > 0 });
        }
        if (desktopMemberDirectory) {
            window.desktop.ipcRenderer.on('member-directory-updated', (_event, data) => {
                applyMemberDataList(normalizeMemberDataPayload(data));
            });
            const checkMemberDirectory = () => {
                if (document.visibilityState === 'hidden' || navigator.onLine === false) return;
                void desktopMemberDirectory.check().catch(() => {});
            };
            for (const name of ['focus', 'online', 'pageshow', 'yaya:view-changed']) {
                window.addEventListener(name, checkMemberDirectory);
            }
            document.addEventListener('visibilitychange', checkMemberDirectory);
            setInterval(checkMemberDirectory, 180000);
        } else if (window.YayaDataSync) bindMemberDataSync();
        else window.addEventListener('yaya:data-sync-ready', bindMemberDataSync, { once: true });

        const TEAM_COLORS = {
            'SII': '#A1D5ED', 'TEAM SII': '#A1D5ED',
            'NII': '#BE98C7', 'TEAM NII': '#BE98C7',
            'HII': '#F8941D', 'TEAM HII': '#F8941D',
            'X': '#B1D61B', 'TEAM X': '#B1D61B',
            'B': '#FF4083', 'TEAM B': '#FF4083',
            'E': '#0CC8C3', 'TEAM E': '#0CC8C3',
            'G': '#9FBF40', 'TEAM G': '#9FBF40',
            'NIII': '#FFE249', 'TEAM NIII': '#FFE249',
            'Z': '#EA617B', 'TEAM Z': '#EA617B',
            'C': '#FEB90D', 'TEAM C': '#FEB90D',
            'K': '#FF5043', 'TEAM K': '#FF5043',
            'CII': '#D21217', 'TEAM CII': '#D21217',
            'GII': '#0061C0', 'TEAM GII': '#0061C0',
            'IDFT': '#900058',
            '预备生': '#7B8493'
        };

        var POCKET_GIFT_DATA = [];

        window.YayaGiftPricing.mergeSnapshot(POCKET_GIFT_DATA, window.YayaGiftPriceSnapshot);
        window.resolvePocketGiftPrice = (gift, options = {}) => window.YayaGiftPricing.resolveGiftPrice(gift, {
            prices: POCKET_GIFT_DATA, rules: window.YayaGiftPriceSnapshot.rules, ...options
        });

        function updateLocalGiftDatabase() {
            try {
                const cacheApi = window.desktop && window.desktop.appCache ? window.desktop.appCache : null;
                const confirmedRaw = cacheApi?.getCacheValueSync
                    ? cacheApi.getCacheValueSync('YAYA_GIFT_PRICE_SNAPSHOT', null) : localStorage.getItem('YAYA_GIFT_PRICE_SNAPSHOT');
                if (confirmedRaw) {
                    try {
                        const confirmed = typeof confirmedRaw === 'string' ? JSON.parse(confirmedRaw) : confirmedRaw;
                        if (Date.parse(confirmed.updatedAt) >= Date.parse(window.YayaGiftPriceSnapshot.updatedAt)) {
                            window.YayaGiftPriceSnapshot = window.YayaGiftPricing.mergeSnapshot(POCKET_GIFT_DATA, confirmed);
                        }
                    } catch (_) {                                         }
                }
                const cachedData = cacheApi && typeof cacheApi.getCacheValueSync === 'function'
                    ? cacheApi.getCacheValueSync('POCKET_GIFT_DATA_CACHE', null)
                    : localStorage.getItem('POCKET_GIFT_DATA_CACHE');
                if (cachedData) {
                    const parsed = typeof cachedData === 'string' ? JSON.parse(cachedData) : cachedData;
                    if (Array.isArray(parsed) && parsed.length > 0) {
                        parsed.forEach(g => {
                            const id = String(g.id || g.giftId || '').trim();
                            const name = String(g.name || g.giftName || '').trim();
                            const cost = Number(g.cost || g.money || 0);
                            if ((!id && !name) || !cost) return;

                            const existing = window.YayaGiftPricing.findIdentity(POCKET_GIFT_DATA, { giftId: id, giftName: name });
                            if (!existing && id && name) POCKET_GIFT_DATA.push({ id, name, cost, source: 'legacy-cache' });
                            if (existing && g.requiresDateReview) existing.requiresDateReview = true;
                        });
                    }
                    if (cacheApi && typeof cacheApi.removeCacheValueSync === 'function') {
                        localStorage.removeItem('POCKET_GIFT_DATA_CACHE');
                    }
                }
            } catch (e) {
                console.warn('读取礼物缓存失败:', e);
            }
        }

        window.addEventListener('DOMContentLoaded', updateLocalGiftDatabase);

        function hexToRgb(hex) {
            if (!hex) return '0, 0, 0';
            let c = hex.substring(1).split('');
            if (c.length === 3) c = [c[0], c[0], c[1], c[1], c[2], c[2]];
            c = '0x' + c.join('');
            return [(c >> 16) & 255, (c >> 8) & 255, c & 255].join(', ');
        }

        (function injectTeamCss() {
            const oldStyle = document.getElementById('team-dynamic-css');
            if (oldStyle) oldStyle.remove();

            const style = document.createElement('style');
            style.id = 'team-dynamic-css';
            style.innerHTML = `

        .team-tag[style*="--team-rgb"] {
            background-color: rgba(var(--team-rgb), 0.15) !important;
            color: rgb(var(--team-rgb)) !important;
            border: 1px solid rgba(var(--team-rgb), 0.5) !important;
            text-shadow: none !important;
            font-weight: 700 !important; 
        }


        html[data-theme="light"] .team-tag[style*="--team-rgb"] {
             filter: brightness(0.9);
        }


        html[data-theme="dark"] .team-tag[style*="--team-rgb"] {
            background-color: rgba(var(--team-rgb), 0.2) !important;
            box-shadow: 0 0 8px rgba(var(--team-rgb), 0.2);
        }
    `;
            document.head.appendChild(style);
        })();

        function getTeamStyle(teamName, isInactive) {
            if (!teamName || isInactive) return '';

            const upperName = teamName.toUpperCase();
            const color = TEAM_COLORS[upperName] || TEAM_COLORS[upperName.replace('TEAM ', '')];

            if (color) {
                const rgb = hexToRgb(color);
                return `--team-rgb: ${rgb};`;
            }
            return '';
        }
