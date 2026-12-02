const path = require('path');
const { pathToFileURL } = require('url');
const settingsService = require('./settings-service');
const { generatePa } = require('../../common/pocket-pa-node.mjs');
const { runLiveReadRequest } = require('./live-read-request');
const { withDesktopLiveRoom } = require('./live-room-routing');
const { writeNetfaceLog } = require('./netface-log');
const { normalizePocketClientProfile, createPocketClientHeaders } = require('../../common/pocket-client-profile');

const LIVE48_LOGIN_COOKIE_KEY = 'live48LoginCookie';
const LIVE48_LOGIN_AT_KEY = 'live48LoginAt';
const LIVE48_USER_INFO_KEY = 'live48UserInfo';
const NIM_LOGIN_INFO_TTL_MS = 10 * 60 * 1000;
const LOGIN_CHECK_TTL_MS = 5 * 60 * 1000;
const AUTH_RESULT_CACHE_MAX = 16;
const MEET48_CHANNELS = new Set([
    'fetch-meet48-live-list',
    'fetch-meet48-live-one'
]);

let pocketRuntimePromise = null;
const nimLoginInfoCache = new Map();
const nimLoginInfoInFlight = new Map();
const loginCheckCache = new Map();
const loginCheckInFlight = new Map();

function clearNimLoginInfoCache() {
    nimLoginInfoCache.clear();
    nimLoginInfoInFlight.clear();
    loginCheckCache.clear();
    loginCheckInFlight.clear();
}

function invalidateNimLoginInfoCache(payload) {
    const token = String(payload?.token || '').trim();
    if (!token) {
        nimLoginInfoCache.clear();
        nimLoginInfoInFlight.clear();
        return;
    }
    for (const cacheKey of [...nimLoginInfoCache.keys()]) {
        try {
            if (JSON.parse(cacheKey)[0] === token) nimLoginInfoCache.delete(cacheKey);
        } catch {
        }
    }
    for (const cacheKey of [...nimLoginInfoInFlight.keys()]) {
        try {
            if (JSON.parse(cacheKey)[0] === token) nimLoginInfoInFlight.delete(cacheKey);
        } catch {
        }
    }
}

if (typeof settingsService?.onAuthChange === 'function') {
    settingsService.onAuthChange(clearNimLoginInfoCache);
}

function nimLoginCacheKey(preparedPayload) {
    const token = String(preparedPayload?.token || '').trim();
    if (!token) return '';
    return JSON.stringify([
        token,
        String(preparedPayload?.clientProfile || ''),
        String(preparedPayload?.deviceId || '')
    ]);
}

function cloneAuthResult(result) {
    if (!result || typeof result !== 'object') return result;
    const cloned = { ...result };
    if (cloned.userInfo && typeof cloned.userInfo === 'object') {
        cloned.userInfo = { ...cloned.userInfo };
    }
    return cloned;
}

async function invokeCachedAuthChannel(channel, preparedPayload, {
    cache,
    inFlight,
    ttlMs,
    isCacheable
}) {
    const cacheKey = nimLoginCacheKey(preparedPayload);
    const forceRefresh = preparedPayload?.forceRefresh === true;
    const forwardPayload = { ...preparedPayload };
    delete forwardPayload.allowCache;
    delete forwardPayload.forceRefresh;

    if (cacheKey && forceRefresh) {
        cache.delete(cacheKey);
    }

    if (cacheKey && !forceRefresh) {
        const cached = cache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
            return cloneAuthResult(cached.value);
        }
        if (cached) cache.delete(cacheKey);
        const pending = inFlight.get(cacheKey);
        if (pending) {
            return cloneAuthResult(await pending);
        }
    }

    const requestPromise = (async () => {
        const runtime = await loadPocketRuntime();
        const result = await runtime.invokePocketChannel(channel, forwardPayload, {
            desktopLiveGift: false
        });
        if (cacheKey && inFlight.get(cacheKey) === requestPromise && isCacheable(result)) {
            if (cache.size >= AUTH_RESULT_CACHE_MAX && !cache.has(cacheKey)) {
                const oldestKey = cache.keys().next().value;
                cache.delete(oldestKey);
            }
            cache.set(cacheKey, {
                value: cloneAuthResult(result),
                expiresAt: Date.now() + ttlMs
            });
        }
        return cloneAuthResult(result);
    })();

    if (!cacheKey) return requestPromise;
    inFlight.set(cacheKey, requestPromise);
    try {
        return cloneAuthResult(await requestPromise);
    } finally {
        if (inFlight.get(cacheKey) === requestPromise) {
            inFlight.delete(cacheKey);
        }
    }
}

async function invokeNimLoginInfo(preparedPayload) {
    return invokeCachedAuthChannel('get-nim-login-info', preparedPayload, {
        cache: nimLoginInfoCache,
        inFlight: nimLoginInfoInFlight,
        ttlMs: NIM_LOGIN_INFO_TTL_MS,
        isCacheable: result => Boolean(result?.success && result.token && (result.account || result.accid))
    });
}

async function invokeCachedLoginCheckToken(preparedPayload) {
    return invokeCachedAuthChannel('login-check-token', preparedPayload, {
        cache: loginCheckCache,
        inFlight: loginCheckInFlight,
        ttlMs: LOGIN_CHECK_TTL_MS,
        isCacheable: result => Boolean(result?.success && result.userInfo && typeof result.userInfo === 'object')
    });
}

function readMeet48Auth(settings) {
    const storedAuth = settings.meet48Auth || {};
    if (storedAuth.disabled === true) return {};
    return {
        token: String(storedAuth.token || process.env.MEET48_TOKEN || ''),
        cookie: String(storedAuth.cookie || process.env.MEET48_COOKIE || ''),
        deviceId: String(storedAuth.deviceId || process.env.MEET48_DEVICE_ID || '')
    };
}

async function getLive48LoginStatus({ fetchLive48AccountInfo }) {
    const settings = settingsService.readSettings();
    const cookie = String(settings[LIVE48_LOGIN_COOKIE_KEY] || '').trim();
    const savedInfo = settings[LIVE48_USER_INFO_KEY] || null;
    if (!cookie) return { success: true, loggedIn: false };

    const accountInfo = await fetchLive48AccountInfo(cookie).catch(() => null);
    if (!accountInfo) {
        return {
            success: true,
            loggedIn: false,
            accountInfo: savedInfo,
            msg: 'live.48.cn 登录状态可能已失效'
        };
    }

    settingsService.setSettingValue(LIVE48_USER_INFO_KEY, accountInfo);
    return {
        success: true,
        loggedIn: true,
        accountInfo,
        loginAt: settings[LIVE48_LOGIN_AT_KEY] || ''
    };
}

function saveLive48Login({ cookie, accountInfo, loginAt }) {
    settingsService.setSettingValue(LIVE48_LOGIN_COOKIE_KEY, cookie);
    settingsService.setSettingValue(LIVE48_LOGIN_AT_KEY, loginAt);
    if (accountInfo) settingsService.setSettingValue(LIVE48_USER_INFO_KEY, accountInfo);
    return true;
}

async function loadPocketRuntime() {
    if (!pocketRuntimePromise) {
        const runtimeUrl = pathToFileURL(path.join(__dirname, '..', '..', 'common', 'pocket-runtime.mjs')).href;
        pocketRuntimePromise = import(runtimeUrl).then((runtime) => {
            runtime.configurePocketRuntime({
                saveLive48Login,
                getLive48LoginStatus,
                netfaceDiagnostic: details => writeNetfaceLog({ ...details, source: 'main' })
            });
            return runtime;
        });
    }
    return pocketRuntimePromise;
}

function preparePayload(channel, payload, settingsSnapshot) {
    const prepared = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? { ...payload }
        : {};
    const needsIdentity = prepared.clientProfile == null && prepared.token;
    const needsMeet48Auth = MEET48_CHANNELS.has(channel) && !prepared.meet48Auth;
    if (needsIdentity || needsMeet48Auth) {
        const settings = settingsSnapshot ?? settingsService.readSettings?.() ?? {};
        if (needsIdentity && prepared.token === settings.p48Token) {
            prepared.clientProfile = settings.p48ClientProfile || '';
            prepared.deviceId = prepared.deviceId || settings.p48ClientDeviceId || '';
        }
        if (needsMeet48Auth) {
            const meet48Auth = readMeet48Auth(settings);
            if (meet48Auth.token || meet48Auth.cookie || meet48Auth.deviceId) {
                prepared.meet48Auth = meet48Auth;
            }
        }
    }

    if ((channel === 'login-send-sms' || channel === 'login-by-code' || channel === 'register-by-code' || channel === 'login-by-password' || channel === 'login-by-thirdparty' || channel === 'send-live-gift') && !prepared.pa) {
        prepared.pa = generatePa() || '';
    }

    return prepared;
}

async function invoke(channel, payload = {}, settingsSnapshot) {
    try {
        const preparedPayload = preparePayload(channel, payload, settingsSnapshot);
        if (channel === 'get-nim-login-info') {
            return await invokeNimLoginInfo(preparedPayload);
        }
        if (channel === 'login-check-token' && preparedPayload.allowCache === true) {
            return await invokeCachedLoginCheckToken(preparedPayload);
        }
        const runtime = await loadPocketRuntime();
        if (channel === 'fetch-live-one') {
            return withDesktopLiveRoom(await runLiveReadRequest('/live/api/v1/live/getLiveOne', preparedPayload, async attempt => {
                const requestPayload = { ...preparedPayload };
                if (attempt > 0) {
                    requestPayload.pa = generatePa() || requestPayload.pa;
                }
                return runtime.invokePocketChannel(channel, requestPayload);
            }));
        }
        return await runtime.invokePocketChannel(channel, preparedPayload, {
            desktopLiveGift: channel === 'send-live-gift',
            desktopRoomAccess: channel === 'fetch-room-reading-access' || channel === 'verify-room-reading-answer'
        });
    } catch (error) {
        return {
            success: false,
            msg: error?.message || 'Pocket API 请求失败'
        };
    }
}

async function deleteMemberRoomMessage(payload = {}) {
    try {
        const runtime = await loadPocketRuntime();
        return await runtime.deleteMemberRoomMessage(payload);
    } catch (error) {
        return {
            success: false,
            msg: error?.message || '删除成员房间消息失败'
        };
    }
}

function normalizePocketApiPath(value) {
    const apiPath = String(value || '').trim();
    if (!apiPath.startsWith('/') || apiPath.includes('://') || apiPath.includes('..')) {
        throw new Error('无效的 Pocket API 路径');
    }
    return apiPath;
}

function normalizePocketApiPostData(value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    try {
        const parsed = JSON.parse(String(value || '{}'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
        return {};
    }
}

async function fetchPocketApiPath({ path: apiPath, postData, clientProfile, deviceId } = {}) {
    try {
        const normalizedPath = normalizePocketApiPath(apiPath);
        const requestPayload = normalizePocketApiPostData(postData);
        return await runLiveReadRequest(normalizedPath, requestPayload, async () => {
            const controller = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = controller && typeof setTimeout === 'function'
                ? setTimeout(() => controller.abort(), 20000)
                : null;
            timer?.unref?.();
            try {
                const response = await fetch(`https://pocketapi.48.cn${normalizedPath}`, {
                    method: 'POST',
                    ...(controller ? { signal: controller.signal } : {}),
                    headers: {
                        'Content-Type': 'application/json;charset=utf-8',
                        'User-Agent': 'PocketFans201807/7.1.35 (iPhone; iOS 16.3; Scale/3.00)',
                        'Accept-Language': 'zh-Hans-CN;q=1',
                        appInfo: JSON.stringify({
                            vendor: 'apple',
                            deviceId: '7B93DFD0-472F-4736-A628-E85FAE086486',
                            appVersion: '7.1.35',
                            appBuild: '25101021',
                            osVersion: '16.3.0',
                            osType: 'ios',
                            deviceName: 'iPhone 14 Pro',
                            os: 'ios'
                        }),
                        ...(normalizePocketClientProfile(clientProfile)
                            ? createPocketClientHeaders({ clientProfile, deviceId: deviceId || '' }) : {})
                    },
                    body: JSON.stringify(requestPayload)
                });
                const text = await response.text();
                if (!text) return { status: response.status || 500, content: {}, message: 'Pocket API 返回为空' };
                return JSON.parse(text);
            } finally {
                if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
            }
        });
    } catch (error) {
        return {
            status: 500,
            content: {},
            message: error?.message || 'Pocket API 请求失败'
        };
    }
}

module.exports = {
    invoke,
    deleteMemberRoomMessage,
    fetchPocketApiPath,
    clearNimLoginInfoCache,
    invalidateNimLoginInfoCache
};
