import pocketChannelConfig from './pocket-channel-config.js';
import errorUtils from './error-utils.js';
import { createNetfaceMethods } from './netface-api.mjs';
import { withPocketClient, applyPocketClientHeaders } from './pocket-client-context.mjs';
import { createPerformanceClassifier, createPerformanceTeamClassifier } from './performance-classification.mjs';
import pocketClientProfiles from './pocket-client-profile.js';
import pocketRegistration from './pocket-registration.js';
import pocketSocialLogin from './pocket-social-login.js';

const { POCKET_CHANNEL_METHODS } = pocketChannelConfig;
const { reportIgnoredError } = errorUtils;

const APP_VERSION = '7.0.41';
const APP_BUILD = '24011601';
const MEET48_APP_VERSION = '2.0.3';
const MEET48_APP_BUILD = '2602062';
const MEET48_BUNDLE_ID = 'com.dapp.meet48';
const MEET48_APP_ID = '2e63a31eac9d056755b0f83b89ef6674';
const INVOICE_UPSTREAM_TIMEOUT_MS = 15 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 25 * 1000;

async function withFetchTimeout(timeoutMs, executor, timeoutMessage = '网络请求超时，请稍后重试') {
    const limit = timeoutMs === undefined ? DEFAULT_FETCH_TIMEOUT_MS : Math.max(0, Number(timeoutMs) || 0);
    const controller = limit > 0 && typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), limit) : null;
    timeoutId?.unref?.();
    try {
        return await executor(controller ? controller.signal : undefined);
    } catch (error) {
        if (controller?.signal.aborted) {
            const timeoutError = new Error(timeoutMessage, { cause: error });
            timeoutError.isTimeout = true;
            throw timeoutError;
        }
        throw error;
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
    }
}

let deviceId = '';
const live48QrLoginSessions = new Map();
const runtimeHooks = {
    saveLive48Login: null,
    getLive48LoginStatus: null,
    netfaceDiagnostic: null
};

export function configurePocketRuntime(hooks = {}) {
    runtimeHooks.saveLive48Login = typeof hooks.saveLive48Login === 'function' ? hooks.saveLive48Login : null;
    runtimeHooks.getLive48LoginStatus = typeof hooks.getLive48LoginStatus === 'function' ? hooks.getLive48LoginStatus : null;
    runtimeHooks.netfaceDiagnostic = typeof hooks.netfaceDiagnostic === 'function' ? hooks.netfaceDiagnostic : null;
}

function createDeviceId() {
    if (globalThis.crypto?.randomUUID) {
        return globalThis.crypto.randomUUID().toUpperCase();
    }
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return `WEB-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

function getDeviceId() {
    if (!deviceId) {
        deviceId = createDeviceId();
    }
    return deviceId;
}

function createLive48BrowserId() {
    const chars = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz012345678_@';
    const randomBytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(randomBytes);
    let value = 'liveweb';
    for (let i = 0; i < 8; i += 1) {
        value += chars[randomBytes[i] % chars.length];
    }
    return value;
}

function getSetCookieList(headers) {
    if (typeof headers.getSetCookie === 'function') {
        return headers.getSetCookie();
    }
    const value = headers.get('set-cookie');
    return value ? [value] : [];
}

function mergeCookieHeader(currentCookie = '', setCookies = [], extraCookies = {}) {
    const cookieMap = new Map();
    String(currentCookie || '').split(';').forEach(part => {
        const trimmed = part.trim();
        if (!trimmed) return;
        const index = trimmed.indexOf('=');
        if (index <= 0) return;
        cookieMap.set(trimmed.slice(0, index), trimmed.slice(index + 1));
    });

    Object.entries(extraCookies || {}).forEach(([key, value]) => {
        if (key && value != null) cookieMap.set(key, String(value));
    });

    const list = Array.isArray(setCookies) ? setCookies : (setCookies ? [setCookies] : []);
    list.forEach(cookie => {
        const firstPart = String(cookie || '').split(';')[0].trim();
        const index = firstPart.indexOf('=');
        if (index <= 0) return;
        cookieMap.set(firstPart.slice(0, index), firstPart.slice(index + 1));
    });

    return Array.from(cookieMap.entries()).map(([key, value]) => `${key}=${value}`).join('; ');
}

function stripHtml(value = '') {
    return String(value || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

function decodeHtmlEntities(value = '') {
    return String(value || '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&#(\d+);/g, (match, code) => String.fromCharCode(Number(code) || 0))
        .trim();
}

function parseLive48AccountInfoFromHtml(html = '') {
    const text = String(html || '');
    const nickname = decodeHtmlEntities(stripHtml(text.match(/class=["']signin["'][^>]*>([\s\S]*?)<\/b>/i)?.[1] || ''));
    const avatarUrl = text.match(/class=["']headimg["'][\s\S]*?<img[^>]+src=["']([^"']+)/i)?.[1]
        || text.match(/https:\/\/uc\.48\.cn\/avatar\.php\?uid=\d+/i)?.[0]
        || '';
    const userId = avatarUrl.match(/[?&]uid=(\d+)/i)?.[1] || '';

    if (!nickname && !avatarUrl && !userId) return null;
    return {
        nickname: nickname || 'live.48.cn 用户',
        userId,
        avatarUrl
    };
}

async function fetchLive48AccountInfo(cookie) {
    if (!cookie) return null;
    return withFetchTimeout(DEFAULT_FETCH_TIMEOUT_MS, async (signal) => {
        const response = await fetch('https://live.48.cn/', {
            headers: {
                Cookie: cookie,
                Referer: 'https://live.48.cn/'
            },
            ...(signal ? { signal } : {})
        });
        if (!response.ok) return null;
        return parseLive48AccountInfoFromHtml(await response.text());
    });
}

function createHeaders(token, pa) {
    const headers = {
        'Content-Type': 'application/json;charset=utf-8',
        'User-Agent': `PocketFans201807/${APP_VERSION} (iPhone; iOS 16.3.1; Scale/2.00)`,
        'Accept-Language': 'zh-Hans-CN;q=1',
        appInfo: JSON.stringify({
            vendor: 'apple',
            deviceId: getDeviceId(),
            appVersion: APP_VERSION,
            appBuild: APP_BUILD,
            osVersion: '16.3.1',
            osType: 'ios',
            deviceName: 'iPhone XR',
            os: 'ios'
        })
    };
    if (token) headers.token = token;
    if (pa) headers.pa = pa;
    return headers;
}

function createModernHeaders(token, pa) {
    const headers = createHeaders(token, pa);
    headers.appInfo = JSON.stringify({
        vendor: 'apple',
        deviceId: '7B93DFD0-472F-4736-A628-E85FAE086486',
        appVersion: '7.1.35',
        appBuild: '25101021',
        osVersion: '16.3.0',
        osType: 'ios',
        deviceName: 'iPhone 14 Pro',
        os: 'ios'
    });
    headers['User-Agent'] = 'PocketFans201807/7.1.35 (iPhone; iOS 16.3; Scale/3.00)';
    return headers;
}

function createPocketAndroidHeaders(token, pa) {
    const deviceId = getDeviceId().replace(/[^a-f0-9]/gi, '').slice(0, 16).toLowerCase()
        || '0000000000000000';
    const headers = createHeaders(token, pa);
    headers.appInfo = JSON.stringify({
        IMEI: deviceId,
        appBuild: '26082801',
        appName: 'pocket48',
        appVersion: '7.1.43',
        deviceId,
        deviceName: 'SM-G9730',
        osType: 'android',
        osVersion: '12',
        phoneName: 'SM-G9730',
        phoneSystemVersion: '12',
        vendor: 'Samsung'
    });
    headers['User-Agent'] = 'PocketFans201807/7.1.43_26082801 (SM-G9730:Android 12;Samsung V417IR release-keys)';
    headers['Content-Type'] = 'application/json; charset=UTF-8';
    return headers;
}

function createSeineHeaders(token, pa) {
    const deviceId = getDeviceId().replace(/[^a-f0-9]/gi, '').slice(0, 16).toLowerCase()
        || '0000000000000000';
    const headers = createHeaders(token, pa);
    headers.appInfo = JSON.stringify({
        appVersion: '1.0.0',
        appBuild: 26061101,
        osType: 'android',
        appName: 'seine48',
        deviceId,
        deviceName: 'SM-G9730',
        osVersion: '12',
        vendor: 'Samsung',
        IMEI: deviceId,
        phoneName: 'SM-G9730',
        phoneSystemVersion: '12'
    });
    headers['X-Custom-Device-Type'] = 'ANDROID';
    headers['User-Agent'] = 'PocketFans201807/1.0.0_26061101 (SM-G9730:Android 12;Samsung V417IR release-keys)';
    headers['Content-Type'] = 'application/json; charset=UTF-8';
    return headers;
}

function createFriendshipHeaders(token, pa) {
    const headers = createHeaders(token, pa);
    headers.Accept = '*/*';
    headers.appInfo = JSON.stringify({
        vendor: 'apple',
        deviceId: getDeviceId(),
        appVersion: '7.1.43',
        appBuild: '26082801',
        osVersion: '27.0.0',
        osType: 'ios',
        deviceName: 'iPhone17,1',
        os: 'ios'
    });
    headers['User-Agent'] = 'PocketFans201807/7.1.43 (iPhone; iOS 27.0; Scale/3.00)';
    headers['P-Sign-Type'] = 'V0';
    return headers;
}

function createSeineIosHeaders(token, pa) {
    const headers = createHeaders(token, pa);
    headers.appInfo = JSON.stringify({
        deviceId: getDeviceId(),
        appVersion: '1.2.0',
        deviceName: 'iPhone 16 Pro',
        osType: 'ios',
        appBuild: '26072902',
        osVersion: '27.0',
        appName: 'seine48',
        vendor: 'apple'
    });
    headers['User-Agent'] = 'Seina/1.2.0 (com.seine48.app; build:26072902; iOS 27.0.0) Alamofire/5.8.0';
    return headers;
}

function createArea48Headers(token, pa) {
    const sourceDeviceId = `area48:${getDeviceId()}`;
    const deviceId = Array.from(sourceDeviceId).reduce((acc, char) => {
        const next = ((acc << 5) - acc + char.charCodeAt(0)) >>> 0;
        return next;
    }, 0).toString(16).padStart(16, '0').slice(0, 16);
    const headers = createHeaders(token, pa);
    headers.appInfo = JSON.stringify({
        IMEI: deviceId,
        appBuild: '201128',
        appVersion: '6.0.22',
        deviceId,
        deviceName: 'SM-G9730',
        osType: 'android',
        osVersion: '12',
        phoneName: 'SM-G9730',
        phoneSystemVersion: '12',
        vendor: 'Samsung'
    });
    headers['User-Agent'] = 'PocketFans201807/6.0.22_201128 (SM-G9730:Android 12;Samsung V417IR release-keys)';
    headers['Content-Type'] = 'application/json; charset=UTF-8';
    return headers;
}

function createCheckinHeaders(token, pa) {
    return { ...createModernHeaders(token, pa), 'P-Sign-Type': 'V0' };
}

function createWeiboHeaders(token, pa) {
    const headers = createModernHeaders(token, pa);
    headers.appInfo = JSON.stringify({
        vendor: 'apple',
        deviceId: '7B93DFD0-472F-4736-A628-E85FAE086487',
        appVersion: '7.1.38',
        appBuild: '26042402',
        osVersion: '26.5.0',
        osType: 'ios',
        deviceName: 'iPhone17,1',
        os: 'ios'
    });
    headers['User-Agent'] = 'PocketFans201807/7.1.38 (iPhone; iOS 26.5; Scale/3.00)';
    headers['P-Sign-Type'] = 'V0';
    return headers;
}

function createPfileHeaders(token, pa) {
    const headers = createModernHeaders(token, pa);
    delete headers['Content-Type'];
    delete headers.Host;
    return headers;
}

function createPfileImageHeaders(token, pa) {
    const headers = createArea48Headers(token, pa);
    delete headers['Content-Type'];
    delete headers.Host;
    return headers;
}

function createInvoiceHeaders(token, options = {}) {
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'application/json, text/plain, */*',
        Host: 'pocketapi.48.cn',
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
    };
    if (options.tokenHeader && token) {
        headers.token = token;
    }
    return headers;
}

function getElectionVoteToken(payload = {}) {
    return String(
        payload.voteToken
        || payload.electionToken
        || payload.authToken
        || payload.bearerToken
        || payload.authorization
        || payload.electionAuthorization
        || ''
    ).replace(/^Bearer\s+/i, '').trim();
}

function getElectionAppToken(payload = {}) {
    return String(payload.appToken || payload.pocketToken || payload.token || '').trim();
}

function createElectionVoteHeaders(payload = {}, options = {}) {
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'application/json, text/plain, */*',
        Origin: 'https://ceremony.ckg48.com',
        Referer: 'https://ceremony.ckg48.com/',
        Host: 'voteapi.48.cn',
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
    };
    if (options.appToken) {
        const appToken = getElectionAppToken(payload);
        if (appToken) headers['X-APP-TOKEN'] = appToken;
    }
    if (options.auth !== false) {
        const voteToken = getElectionVoteToken(payload);
        if (voteToken) headers.Authorization = `Bearer ${voteToken}`;
    }
    return headers;
}

function createPageantryHeaders(token, pa) {
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'application/json, text/plain, */*',
        Origin: 'http://h5.snh48.com',
        Referer: 'http://h5.snh48.com/',
        Host: 'pocketapi.48.cn',
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        appInfo: encodeURIComponent(JSON.stringify({
            build: '26042402',
            phoneSystemVersion: 'iOS',
            schema: 'com.DuYi.SNH48',
            appName: 'pocket48',
            IMEI: '7B93DFD0-472F-4736-A628-E85FAE086487',
            osType: 'ios',
            version: '7.1.38',
            phoneName: 'iPhone17,1'
        }))
    };
    if (token) headers.token = token;
    if (pa) headers.pa = pa;
    return headers;
}

function normalizeMeet48ClientAuth(auth) {
    if (!auth || typeof auth !== 'object' || Array.isArray(auth)) {
        return {};
    }

    return {
        token: String(auth.token || '').trim(),
        cookie: String(auth.cookie || '').trim(),
        deviceId: String(auth.deviceId || '').trim()
    };
}

function createMeet48Headers(env = {}, auth = {}) {
    const clientAuth = normalizeMeet48ClientAuth(auth);
    const meetDeviceId = clientAuth.deviceId || env.MEET48_DEVICE_ID || createDeviceId();
    const headers = {
        'content-type': 'application/json',
        accept: '*/*',
        'accept-language': 'zh_TW',
        'user-agent': `Meet48/${MEET48_APP_VERSION} (${MEET48_BUNDLE_ID}; build:${MEET48_APP_BUILD}; iOS 26.4.2) Alamofire/5.8.0`,
        'x-versioncode': MEET48_APP_VERSION,
        'x-app-id': MEET48_APP_ID,
        'x-device-info': JSON.stringify({
            appVersion: MEET48_APP_VERSION,
            deviceId: meetDeviceId,
            osType: 'ios',
            appName: 'Meet48',
            vendor: 'apple',
            osVersion: '26.4.2',
            appBuildId: MEET48_APP_BUILD,
            osLoginType: 'common',
            bundleId: MEET48_BUNDLE_ID,
            deviceName: 'iPhone17,1'
        }),
        'x-web-type': '1',
        'x-deviceid': meetDeviceId,
        'x-custom-device-type': 'IOS'
    };
    const token = clientAuth.token || env.MEET48_TOKEN || '';
    const cookie = clientAuth.cookie || env.MEET48_COOKIE || '';
    if (token) {
        headers.token = token;
    }
    if (cookie) {
        headers.cookie = cookie;
    }
    return headers;
}

function missingToken() {
    return { success: false, msg: '缺少 Token' };
}

function getApiMessage(data) {
    if (!data || typeof data !== 'object') return '';
    const message = data.message
        || data.msg
        || data.error
        || data.errMsg
        || data.errmsg
        || '';
    const normalized = String(message || '').trim();
    return normalized && normalized !== 'No message available' ? normalized : '';
}

function formatApiFailure(fallback, { apiStatus = '', httpStatus = '', message = '' } = {}) {
    if (message) return message;
    const status = httpStatus || apiStatus;
    if (Number(status) === 403) return `${fallback}：请求被口袋拒绝 (403)`;
    return status ? `${fallback} (${status})` : fallback;
}

function apiError(response, fallback = 'API 错误') {
    const data = response?.data;
    const apiStatus = data && typeof data === 'object' && (data.status || data.code || data.errCode);
    return {
        success: false,
        msg: formatApiFailure(fallback, {
            apiStatus,
            httpStatus: response?.status,
            message: getApiMessage(data)
        }),
        data
    };
}

async function postPocketContent(url, payload, options = {}) {
    const {
        token,
        pa,
        headersFactory = createHeaders,
        errorMessage = 'API 错误',
        largeNumbers = false
    } = options;
    const response = await postJson(
        url,
        payload || {},
        headersFactory(token, pa),
        { largeNumbers }
    );
    if (response.status === 200 && (response.data?.status === 200 || response.data?.success)) {
        return { success: true, content: response.data.content, data: response.data };
    }
    return apiError(response, errorMessage);
}

const BROWSER_FORBIDDEN_HEADER_NAMES = new Set([
    'host',
    'user-agent',
    'accept-language',
    'origin',
    'referer',
    'cookie'
]);

function isBrowserFetchRuntime() {
    return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function buildRuntimeFetchInit(headers, extra = {}) {
    if (!isBrowserFetchRuntime()) {
        return headers ? { headers, ...extra } : { ...extra };
    }
    const cleanHeaders = {};
    if (headers && typeof headers === 'object') {
        for (const [key, value] of Object.entries(headers)) {
            if (value == null || BROWSER_FORBIDDEN_HEADER_NAMES.has(key.toLowerCase())) continue;
            cleanHeaders[key] = value;
        }
    }
    return {
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        ...(Object.keys(cleanHeaders).length ? { headers: cleanHeaders } : {}),
        ...extra
    };
}

function parseJsonPreservingLargeNumbers(text) {
    const fixed = String(text || '').replace(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, value => (
        /^-?\d{15,}$/.test(value) ? JSON.stringify(value) : value
    ));
    return JSON.parse(fixed);
}

async function postJson(url, payload, headers, options = {}) {
    if (new URL(url).hostname === 'pocketapi.48.cn') headers = applyPocketClientHeaders(headers);
    const timeoutMs = options.timeoutMs === undefined
        ? DEFAULT_FETCH_TIMEOUT_MS
        : Math.max(0, Number(options.timeoutMs) || 0);
    const controller = timeoutMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    timeoutId?.unref?.();
    let response;
    let text;
    const rawNumericKeys = new Set(Array.isArray(options.rawNumericKeys) ? options.rawNumericKeys : []);
    const rawNumericMarkers = [];
    let requestBody = JSON.stringify(payload || {}, (key, value) => {
        if (!rawNumericKeys.has(key) || !/^\d+$/.test(String(value || ''))) return value;
        const marker = `__YAYA_RAW_JSON_INTEGER_${rawNumericMarkers.length}__`;
        rawNumericMarkers.push({ marker, value: String(value) });
        return marker;
    });
    rawNumericMarkers.forEach(({ marker, value }) => {
        requestBody = requestBody.replace(JSON.stringify(marker), value);
    });
    try {
        response = await fetch(url, buildRuntimeFetchInit(headers, {
            method: 'POST',
            body: requestBody,
            ...(controller ? { signal: controller.signal } : {})
        }));
        text = await response.text();
        if (typeof options.onResponse === 'function') {
            try { options.onResponse({ status: response.status, headers: response.headers?.entries
                ? Object.fromEntries(response.headers.entries()) : undefined, responseText: text }); } catch {}
        }
    } catch (error) {
        if (controller?.signal.aborted) {
            const timeoutError = new Error(options.timeoutMessage || '口袋 API 请求超时，请稍后重试', { cause: error });
            timeoutError.isTimeout = true;
            throw timeoutError;
        }
        throw error;
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
    }
    if (isBrowserFetchRuntime() && (response.status === 403 || response.status === 405 || response.status === 429 || response.status >= 500)) {
        const httpError = new Error(`口袋直连返回 HTTP ${response.status}`);
        httpError.httpStatus = response.status;
        throw httpError;
    }
    let data = null;
    if (text) {
        try {
            data = options.largeNumbers ? parseJsonPreservingLargeNumbers(text) : JSON.parse(text);
        } catch (error) {
            const isHtml = /^\s*</.test(text);
            const preview = text.replace(/\s+/g, ' ').slice(0, 160);
            throw new Error(isHtml
                ? `口袋 API 返回了 HTML 页面 (${response.status})，可能请求被拦截`
                : `口袋 API 返回内容不是 JSON (${response.status}): ${preview}`);
        }
    }
    return { status: response.status, data };
}

async function getText(url, headers, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
    if (new URL(url).hostname === 'pocketapi.48.cn') headers = applyPocketClientHeaders(headers);
    return withFetchTimeout(timeoutMs, async (signal) => {
        const init = buildRuntimeFetchInit(headers, signal ? { signal } : {});
        const response = await fetch(url, init);
        if (isBrowserFetchRuntime() && !response.ok) {
            const httpError = new Error(`HTTP ${response.status}`);
            httpError.httpStatus = response.status;
            throw httpError;
        }
        return response.text();
    });
}

function parseMaskWordsText(text) {
    return String(text || '')
        .replace(/^\uFEFF/, '')
        .split(/\r?\n/)
        .map(word => word.trim())
        .filter(Boolean);
}

async function fetchPocketMaskWords({ token, pa, clientTime = 0 } = {}) {
    const fallbackUrl = 'https://source.48.cn/app_mask_words/2023110101.utf8';
    if (!token) {
        const text = await getText(fallbackUrl);
        const words = parseMaskWordsText(text);
        return {
            success: true,
            content: {
                needUpdate: false,
                time: '',
                url: fallbackUrl,
                words,
                count: words.length
            }
        };
    }

    const url = new URL('https://pocketapi.48.cn/home/api/check/maskword');
    url.searchParams.set('clientTime', String(Number(clientTime) || 0));
    const { response, data } = await withFetchTimeout(DEFAULT_FETCH_TIMEOUT_MS, async (signal) => {
        const res = await fetch(url.toString(), {
            headers: applyPocketClientHeaders(createArea48Headers(token, pa)),
            ...(signal ? { signal } : {})
        });
        return { response: res, data: await res.json() };
    });
    if (!(response.status === 200 && (data?.status === 200 || data?.success))) {
        return apiError({ status: response.status, data }, '获取屏蔽词配置失败');
    }

    const content = data.content || {};
    const wordUrl = String(content.url || content.ordinaryUrl || content.starUrl || '').trim();
    if (!wordUrl) return { success: true, content: { ...content, words: [], count: 0 } };

    const text = await getText(wordUrl);
    const words = parseMaskWordsText(text);
    return {
        success: true,
        content: {
            ...content,
            url: wordUrl,
            words,
            count: words.length
        }
    };
}

async function resolveServerId(channelId, headers) {
    try {
        const response = await postJson(
            'https://pocketapi.48.cn/im/api/v1/im/team/room/info',
            { channelId: String(channelId) },
            headers
        );
        if (response.data?.success) return response.data.content.serverId;
    } catch (error) { reportIgnoredError(error, 'src/common/pocket-runtime.mjs'); }
    return null;
}

function getLoginRequestPa(pa) {
    const clientPa = String(pa || '').trim();
    if (clientPa) return clientPa;
    try {
        if (typeof globalThis.__yayaGeneratePa === 'function') {
            return String(globalThis.__yayaGeneratePa() || '').trim();
        }
    } catch (error) { reportIgnoredError(error, 'src/common/pocket-runtime.mjs'); }
    return '';
}

function createLoginHeaders(payload) {
    const deviceId = /^[a-f0-9]{16}$/i.test(payload.deviceId || '')
        ? payload.deviceId.toLowerCase()
        : getDeviceId().replace(/[^a-f0-9]/gi, '').slice(0, 16).toLowerCase();
    return pocketClientProfiles.createPocketClientHeaders({
        clientProfile: payload.clientProfile, deviceId, pa: getLoginRequestPa(payload.pa)
    });
}

async function loginSendSms({ mobile, area, answer, pa, intelligenceToken = '', clientProfile, deviceId }) {
    const payload = answer ? { mobile, area: area || '86', answer }
        : { mobile, area: area || '86', businessCode: 1, intelligenceToken };
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v2/sms/send_sms',
        payload,
        createLoginHeaders({ pa, clientProfile, deviceId })
    );
    if (response.status === 200 && response.data?.status === 200 && response.data?.success !== false) return { success: true };
    if (response.data?.status === 2001) {
        try {
            const verificationData = JSON.parse(response.data.message);
            return { success: false, needVerification: true, question: verificationData.question, options: verificationData.answer };
        } catch (error) {
            return { success: false, msg: `验证数据解析失败: ${response.data.message}` };
        }
    }
    return { success: false, msg: response.data?.message || '发送失败' };
}

async function loginByCode({ mobile, code, area = '86', pa, clientProfile, deviceId }) {
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v2/login/app/app_login',
        { mobileCodeLogin: { mobile, code, area }, loginType: 'MOBILE_SMS_CODE', deviceToken: '' },
        createLoginHeaders({ pa, clientProfile, deviceId })
    );
    const data = response.data || {};
    return { ...data, success: response.status === 200 && data.status === 200 && data.success !== false && Boolean(data.content?.token) };
}

async function registerByCode(payload = {}) {
    const { path, body } = pocketRegistration.apiRequest('register-by-code', payload);
    const response = await postJson('https://pocketapi.48.cn' + path, body, createLoginHeaders(payload), { timeoutMs: 12000 });
    return pocketRegistration.apiResult('register-by-code', response.data || {}, response.status);
}

async function loginByPassword(payload = {}) {
    const { path, body } = pocketRegistration.apiRequest('login-by-password', payload);
    const response = await postJson('https://pocketapi.48.cn' + path, body, createLoginHeaders(payload), { timeoutMs: 12000 });
    return pocketRegistration.apiResult('login-by-password', response.data || {}, response.status);
}

async function loginByThirdParty(payload = {}) {
    if (!['pocket48', 'seine48'].includes(payload.clientProfile)) throw new Error('请选择登录身份');
    const { path, body } = pocketSocialLogin.socialLoginRequest(payload.provider, payload.credentials);
    const response = await postJson('https://pocketapi.48.cn' + path, body, createLoginHeaders(payload), { timeoutMs: 15000 });
    return pocketSocialLogin.socialLoginResult(payload.provider, response.data || {}, response.status);
}

async function loginCheckToken({ token, pa }) {
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v1/user/info/reload',
        { from: 'appstart' },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.success) {
        const content = response.data.content;
        const finalInfo = content.userInfo || content;
        if (content.bigSmallInfo) finalInfo.bigSmallInfo = content.bigSmallInfo;
        return { success: true, userInfo: finalInfo };
    }
    return { success: false, msg: response.data?.message || 'Token 无效' };
}

async function loginCreateQr() {
    const browserId = createLive48BrowserId();
    const initialCookie = mergeCookieHeader('', [], { browser: browserId });
    const { response, data } = await withFetchTimeout(DEFAULT_FETCH_TIMEOUT_MS, async (signal) => {
        const res = await fetch('https://live.48.cn/Public/create_code/', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'X-Requested-With': 'XMLHttpRequest',
                Referer: 'https://live.48.cn/',
                Cookie: initialCookie
            },
            body: new URLSearchParams({
                data: browserId,
                timestamp: String(Date.now())
            }).toString(),
            ...(signal ? { signal } : {})
        });
        return { response: res, data: await res.json().catch(() => null) };
    });
    if (!response.ok || !data || data.status !== '00' || !data.code || !data.desc) {
        return {
            success: false,
            msg: stripHtml(data?.desc) || data?.message || `创建二维码失败: HTTP ${response.status}`
        };
    }

    const cookie = mergeCookieHeader(initialCookie, getSetCookieList(response.headers));
    const qrImage = String(data.desc || '').match(/src=["']([^"']+)["']/i)?.[1] || '';
    const code = String(data.code);
    live48QrLoginSessions.set(code, {
        code,
        browserId,
        cookie,
        createdAt: Date.now()
    });

    return {
        success: true,
        code,
        qrImage,
        expiresInSeconds: 300
    };
}

async function loginPollQr({ code } = {}) {
    const normalizedCode = String(code || '').trim();
    const session = live48QrLoginSessions.get(normalizedCode);
    if (!normalizedCode || !session) {
        return { success: false, loggedIn: false, expired: true, msg: '二维码已过期，请重新生成' };
    }

    const { response, data } = await withFetchTimeout(DEFAULT_FETCH_TIMEOUT_MS, async (signal) => {
        const res = await fetch('https://live.48.cn/Base/checklogin/', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                'X-Requested-With': 'XMLHttpRequest',
                Referer: 'https://live.48.cn/',
                Cookie: session.cookie
            },
            body: new URLSearchParams({ data: normalizedCode }).toString(),
            ...(signal ? { signal } : {})
        });
        return { response: res, data: await res.json().catch(() => null) };
    });
    session.cookie = mergeCookieHeader(session.cookie, getSetCookieList(response.headers));
    if (response.ok && data && data.status === '00') {
        const accountInfo = await fetchLive48AccountInfo(session.cookie)
            .catch(() => null)
            || parseLive48AccountInfoFromHtml(data.desc);
        const cookieSaved = runtimeHooks.saveLive48Login
            ? await runtimeHooks.saveLive48Login({
                cookie: session.cookie,
                accountInfo,
                loginAt: new Date().toISOString()
            }) !== false
            : false;
        live48QrLoginSessions.delete(normalizedCode);
        return {
            success: true,
            loggedIn: true,
            msg: stripHtml(data.desc) || '扫码登录成功',
            accountInfo,
            cookieSaved
        };
    }

    return {
        success: true,
        loggedIn: false,
        status: data?.status || String(response.status),
        msg: stripHtml(data?.desc) || data?.message || '等待 App 确认'
    };
}

async function loginCancelQr({ code } = {}) {
    const normalizedCode = String(code || '').trim();
    if (normalizedCode) live48QrLoginSessions.delete(normalizedCode);
    return { success: true };
}

async function loginQrStatus() {
    if (runtimeHooks.getLive48LoginStatus) {
        return runtimeHooks.getLive48LoginStatus({ fetchLive48AccountInfo });
    }
    return { success: true, loggedIn: false };
}

async function checkIn({ token, pa }) {
    if (!token) return missingToken();
    const response = await postJson('https://pocketapi.48.cn/user/api/v1/checkin', {}, createCheckinHeaders(token, pa));
    if (response.status === 200 && (response.data?.success || response.data?.status === 200)) {
        return { success: true, msg: response.data.message || '签到成功', content: response.data.content || null };
    }
    return { success: false, msg: response.data?.message || '签到失败', status: response.data?.status };
}

async function switchBigSmall({ token, pa, targetUserId }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v1/bigsmall/switch/user',
        { toUserId: targetUserId },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response);
}

async function fetchRoomMessages({ channelId, serverId, token, pa, nextTime = 0, fetchAll = false }) {
    if (!token) return missingToken();
    const headers = createHeaders(token, pa);
    let finalServerId = serverId;
    if (!finalServerId || finalServerId === 0) {
        finalServerId = await resolveServerId(channelId, headers);
    }
    const response = await postJson(
        fetchAll
            ? 'https://pocketapi.48.cn/im/api/v1/team/message/list/all'
            : 'https://pocketapi.48.cn/im/api/v1/team/message/list/homeowner',
        { channelId: parseInt(channelId, 10), serverId: parseInt(finalServerId, 10), nextTime, limit: 50 },
        headers,
        { largeNumbers: true }
    );
    if (response.status === 200 && response.data?.status === 200) {
        return { success: true, data: response.data, usedServerId: finalServerId };
    }
    return { ...apiError(response), httpStatus: response.status };
}

function requestRoomInfo(channelId, token, pa) {
    return postJson('https://pocketapi.48.cn/im/api/v1/im/team/room/info',
        { channelId }, createFriendshipHeaders(token, pa), { largeNumbers: true });
}

async function fetchRoomReadingAccess({ channelId, token, pa, expectedServerId }, { desktopRoomAccess } = {}) {
    if (!desktopRoomAccess) return { success: false, msg: '请在桌面版查看小房间权限' };
    if (!token) return missingToken();
    const id = String(channelId || '').trim();
    if (!/^[1-9]\d{0,31}$/.test(id)) return { success: false, msg: '缺少有效的小房间 ID' };
    const response = await requestRoomInfo(id, token, pa);
    const data = response.data;
    const status = Number(data?.status);
    if (response.status !== 200) return { success: false, msg: apiError(response, '无法核对小房间权限').msg };
    const channelInfo = data?.content?.channelInfo;
    const returnedChannelId = String(channelInfo?.channelId ?? channelInfo?.id ?? '');
    const sendText = data?.content?.userFunction?.sendText;
    const valid = status === 200 ? data?.success !== false && data?.content?.success !== false
        : status === 2001 || status === 2002;
    const posting = valid && returnedChannelId === id && typeof sendText === 'boolean' ? { sendText } : {};
    let access = data?.content?.channelAccess;
    if (status === 2001) {
        try { access = parseJsonPreservingLargeNumbers(getApiMessage(data)) || access; } catch {}
    }
    const tip = typeof access?.tip === 'string' ? access.tip.trim() : '';
    if (status === 2002 || tip) {
        const msg = tip || getApiMessage(data) || '需要满足小房间的进入条件';
        const mode = data?.content?.channelInfo?.pocketAccessMode ?? access?.pocketAccessMode;
        const reason = Number(mode) === 2 || msg.includes('鸡腿') ? 'gift' : undefined;
        return { success: true, access: 'restricted', msg, ...posting, ...(reason ? { reason } : {}) };
    }
    if (access || status === 2001) {
        const question = typeof access?.question === 'string' ? access.question.trim() : '';
        const questionId = String(access?.questionId ?? '').trim();
        if (question && questionId) return { success: true, access: 'question', question, questionId, ...posting };
        return { success: false, msg: '未能取得完整的入房问题，请重试' };
    }
    if (status === 200 && data?.success !== false && data?.content?.success !== false) {
        if (returnedChannelId === id && (!expectedServerId || String(channelInfo.serverId) === expectedServerId)) {
            return { success: true, access: 'allowed', ...posting, ...(expectedServerId ? { ownerId: String(channelInfo.ownerId || '') } : {}) };
        }
        return { success: false, msg: '口袋返回的频道信息与当前房间不一致，请重试' };
    }
    const { msg } = apiError(response, '无法核对小房间权限');
    return { success: false, msg: /^ok$/i.test(msg) ? '无法核对小房间权限，请重试' : msg };
}

async function verifyRoomReadingAnswer({ questionId, answer, token, pa }, { desktopRoomAccess } = {}) {
    if (!desktopRoomAccess) return { success: false, msg: '请在桌面版回答入房问题' };
    if (!token) return missingToken();
    const id = String(questionId ?? '').trim();
    const text = typeof answer === 'string' ? answer : '';
    if (!id || !text.trim()) return { success: false, msg: '请输入答案' };
    const response = await postJson('https://pocketapi.48.cn/im/api/v1/team/channel/question/answer/verify',
        { questionId: id, answer: text }, createFriendshipHeaders(token, pa));
    if (response.status === 200 && response.data?.status === 200 && response.data?.success !== false) {
        return { success: true };
    }
    return { success: false, msg: apiError(response, '答案未能通过验证').msg };
}

async function fetchPrivateMessageList({ token, pa, lastTime }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/message/api/v1/user/message/list',
        { lastTime: Number(lastTime) || Date.now() },
        createModernHeaders(token, pa),
        { largeNumbers: true }
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response, '获取私信列表失败');
}

async function fetchPrivateMessageInfo({ token, pa, targetUserId, lastTime = 0 }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/message/api/v1/user/message/info',
        { lastTime: Number(lastTime) || 0, targetUserId: String(targetUserId) },
        createModernHeaders(token, pa),
        { largeNumbers: true }
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response, '获取私信详情失败');
}

async function deletePrivateMessage({ token, pa, msgId }) {
    if (!token) return missingToken();
    if (typeof msgId === 'number' && !Number.isSafeInteger(msgId)) {
        return { success: false, msg: '消息 ID 精度异常，请重新打开会话后再删除' };
    }
    const normalizedMsgId = typeof msgId === 'string' || typeof msgId === 'number' ? String(msgId || '').trim() : '';
    if (!normalizedMsgId) return { success: false, msg: '缺少消息 ID' };

    try {
        const response = await postJson(
            'https://pocketapi.48.cn/message/api/v1/user/message/delete/msg',
            { msgId: normalizedMsgId },
            createPocketAndroidHeaders(token, pa)
        );
        if (response.status === 200 && response.data?.status === 200) {
            return { success: true, content: response.data.content, data: response.data };
        }
        if (response.status >= 500 || (response.status === 200 && response.data?.status == null)) {
            return { success: false, uncertain: true };
        }
        return apiError(response, '删除私信失败');
    } catch {
        return { success: false, uncertain: true };
    }
}

async function sendPrivateMessageReply({ token, pa, targetUserId, text, messageType = 'TEXT', image = null }) {
    if (!token) return missingToken();
    const type = String(messageType || 'TEXT').toUpperCase();
    const payload = type === 'IMAGE'
        ? {
            messageType: 'IMAGE',
            imgUrl: String(image?.imgUrl || image?.path || ''),
            imgWidth: Number(image?.imgWidth || image?.width || 0),
            imgHeight: Number(image?.imgHeight || image?.height || 0),
            imgSize: Number(image?.imgSize || image?.size || 0),
            targetUserId: String(targetUserId),
            text: String(text || '')
        }
        : {
            messageType: 'TEXT',
            text: String(text || ''),
            targetUserId: String(targetUserId)
        };
    if (type === 'IMAGE' && !payload.imgUrl) return { success: false, msg: '缺少图片地址' };

    const response = await postJson(
        'https://pocketapi.48.cn/message/api/v1/user/message/reply',
        payload,
        createModernHeaders(token, pa),
        { largeNumbers: true }
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response, '发送私信失败');
}

async function fetchFlipList({ token, pa, beginLimit = 0, limit = 20 }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/idolanswer/api/idolanswer/v1/user/question/list',
        { status: 0, beginLimit, limit, memberId: '' },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response);
}

async function fetchStarArchives({ token, pa, memberId }) {
    if (!token) return missingToken();
    if (!memberId || memberId === 'undefined') return { success: false, msg: '未获取到有效的成员ID，请重新搜索选择' };
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v1/user/star/archives',
        { memberId: Number(memberId) },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response);
}

async function fetchStarHistory({ token, pa, memberId }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v1/user/star/history',
        { memberId: Number(memberId), limit: 100, lastTime: 0 },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response);
}

async function fetchOpenLive({ token, pa, memberId, nextTime }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/im/api/v1/chatroom/msg/list/aim/type',
        { extMsgType: 'OPEN_LIVE', roomId: '', ownerId: String(memberId), nextTime: nextTime || 0 },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response);
}

async function fetchOpenLiveOne({ token, pa, liveId }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/live/api/v1/live/getOpenLiveOne',
        { liveId: String(liveId) },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response);
}

async function fetchOpenLivePublicList({ token, pa, groupId = 0, next = 0, record = false, debug = false }) {
    if (!token) return missingToken();

    const response = await postJson(
        'https://pocketapi.48.cn/live/api/v1/live/getOpenLiveList',
        { groupId, debug: !!debug, next, record: !!record },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response);
}

async function fetchRoomEssenceMessages({ channelId, serverId, token, pa, nextTime = 0, limit = 50 }) {
    if (!token) return missingToken();
    const headers = createHeaders(token, pa);
    let finalServerId = serverId;
    if (!finalServerId || finalServerId === 0) {
        finalServerId = await resolveServerId(channelId, headers);
    }
    const response = await postJson(
        'https://pocketapi.48.cn/im/api/v1/team/essence/message/list',
        {
            channelId: parseInt(channelId, 10),
            serverId: parseInt(finalServerId, 10),
            nextTime,
            limit: Math.max(1, Math.min(100, Number(limit) || 50))
        },
        headers,
        { largeNumbers: true }
    );
    if (response.status === 200 && response.data?.status === 200) {
        return { success: true, data: response.data, usedServerId: finalServerId };
    }
    return apiError(response);
}

export function deleteMemberRoomMessage(payload) {
    return withPocketClient(payload, () => deleteMemberRoomMessageRequest(payload));
}

async function deleteMemberRoomMessageRequest({ token, pa, accId, msgIdClient, channelId, msgTime }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/im/api/v1/team/msg/delete',
        {
            accId: String(accId || '').trim(),
            msgIdClient: String(msgIdClient || '').trim(),
            channelId: String(channelId || '').trim(),
            msgTime: Number(msgTime)
        },
        createFriendshipHeaders(token, pa)
    );
    if (response.status === 200 && (response.data?.success || response.data?.status === 200)) {
        return { success: true, msg: response.data?.message || '删除成功' };
    }
    return apiError(response, '删除成员房间消息失败');
}

async function fetchSeinePerformancePage({ token, pa, groupId = 0, next = 0 } = {}) {
    if (!token) return missingToken();

    return postPocketContent(
        'https://snhapi-v1.ckg48.cn/home/api/seine/home/interaction/list',
        {
            type: 2,
            groupId: String(groupId || 0),
            next: String(next || 0)
        },
        {
            token,
            pa,
            headersFactory: createSeineIosHeaders,
            errorMessage: '获取公演列表失败',
            largeNumbers: true
        }
    );
}

const classifyPerformancePage = createPerformanceClassifier(fetchSeinePerformancePage);
const classifyPerformanceTeams = createPerformanceTeamClassifier(fetchOpenLivePublicList, fetchOpenLiveOne);

async function fetchSeinePerformanceList(payload = {}) {
    let result = await fetchSeinePerformancePage(payload);
    if (payload.includeOfficialGroups) result = await classifyPerformancePage(result, payload);
    if (payload.includeOfficialTeams) result = await classifyPerformanceTeams(result, payload);
    return result;
}

async function fetchMeet48LiveList({ next = 0, record = false, meet48Auth = null } = {}, env = {}) {
    const response = await postJson(
        'https://meetapi-v2.meet48.xyz/meet48-api/live/api/v1/live/getLiveList',
        { title: null, next: next || 0, record: !!record },
        createMeet48Headers(env, meet48Auth)
    );
    if (response.status === 200 && (response.data?.status === 200 || response.data?.code === 0 || response.data?.success)) {
        return { success: true, content: response.data.content || response.data.data };
    }
    return apiError(response, 'Meet48 API 错误');
}

async function fetchMeet48LiveOne({ liveId, meet48Auth = null }, env = {}) {
    const response = await postJson(
        'https://meetapi-v2.meet48.xyz/meet48-api/live/api/v1/live/getLiveOne',
        { liveId: String(liveId || ''), streamProtocol: 'RTMP' },
        createMeet48Headers(env, meet48Auth)
    );
    if (response.status === 200 && (response.data?.status === 200 || response.data?.code === 0 || response.data?.success)) {
        return { success: true, content: response.data.content || response.data.data };
    }
    return apiError(response, 'Meet48 API 错误');
}

function extractInputValue(html, inputId) {
    const pattern = new RegExp(`<input[^>]+id=["']${inputId}["'][^>]+value=["']([^"']*)["']`, 'i');
    const match = String(html || '').match(pattern);
    return match ? String(match[1] || '').trim() : '';
}

function extractParticipantNames(html) {
    const names = [];
    const matches = String(html || '').matchAll(/<p class="listname">\s*([^<\r\n]+?)\s*(?:<em|<\/p>)/gi);
    for (const match of matches) {
        const name = String(match[1] || '').replace(/\s+/g, ' ').trim();
        if (name && !names.includes(name)) names.push(name);
    }
    return names;
}

async function fetchOpenLivePageHtml(url, headers) {
    return getText(url, headers);
}

function normalizeOpenLiveTitleForMatch(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/&nbsp;|&#160;/gi, '')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;|&#34;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/[《》“”"'‘’·•…\s\-_:：,.，。!！?？()（）[\]【】]/g, '')
        .trim();
}

function formatReplayDateHint(value) {
    if (!value && value !== 0) return '';
    const raw = String(value || '').trim();
    const explicitDate = raw.match(/(\d{4})[-/.年]?(\d{1,2})[-/.月]?(\d{1,2})(?:日)?/);
    if (explicitDate && (/[\-/.年月日]/.test(raw) || /^\d{8}$/.test(raw))) {
        return `${explicitDate[1]}.${String(explicitDate[2]).padStart(2, '0')}.${String(explicitDate[3]).padStart(2, '0')}`;
    }

    if (typeof value === 'number' || /^\d+$/.test(raw)) {
        let numeric = Number(value);
        if (Number.isFinite(numeric) && numeric > 0) {
            if (numeric < 1e12) numeric *= 1000;
            const date = new Date(numeric);
            if (!Number.isNaN(date.getTime())) {
                const parts = new Intl.DateTimeFormat('en-CA', {
                    timeZone: 'Asia/Shanghai',
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit'
                }).formatToParts(date);
                const part = type => parts.find(item => item.type === type)?.value || '';
                return `${part('year')}.${part('month')}.${part('day')}`;
            }
        }
    }
    return '';
}

function extractReplayCardsFromHtml(html) {
    return [...String(html || '').matchAll(/<li class="videos">([\s\S]*?)<\/li>/gi)].map(match => {
        const block = match[1] || '';
        const hrefMatch = block.match(/href="\/Index\/invideo\/club\/(\d+)\/id\/(\d+)"/i);
        const titleMatch = block.match(/<h4>([^<]+)<\/h4>/i);
        const dateMatch = block.match(/(\d{4}\.\d{2}\.\d{2})/);
        return {
            clubId: hrefMatch?.[1] || '',
            replayId: hrefMatch?.[2] || '',
            title: String(titleMatch?.[1] || '').trim(),
            date: dateMatch?.[1] || ''
        };
    }).filter(item => item.replayId && item.title);
}

const REPLAY_CLUB_IDS = Object.freeze(['1', '2', '3', '5', '6']);
const REPLAY_GROUP_CLUB_IDS = Object.freeze({
    snh: '1',
    snh48: '1',
    bej: '2',
    bej48: '2',
    gnz: '3',
    gnz48: '3',
    ckg: '5',
    ckg48: '5',
    cgt: '6',
    cgt48: '6'
});
const MAX_REPLAY_SEARCH_PAGE = 512;

function getReplayClubSearchOrder(groupHint, title) {
    const source = `${groupHint || ''} ${title || ''}`.toLowerCase();
    let preferred = '';
    for (const [group, clubId] of Object.entries(REPLAY_GROUP_CLUB_IDS)) {
        if (source.includes(group)) {
            preferred = clubId;
            break;
        }
    }
    const numericHint = String(groupHint || '').trim();
    if (!preferred && REPLAY_CLUB_IDS.includes(numericHint)) preferred = numericHint;
    return preferred
        ? [preferred, ...REPLAY_CLUB_IDS.filter(clubId => clubId !== preferred)]
        : REPLAY_CLUB_IDS.slice();
}

function replayDateKey(value) {
    const match = String(value || '').match(/(\d{4})\.(\d{2})\.(\d{2})/);
    return match ? Number(`${match[1]}${match[2]}${match[3]}`) : 0;
}

function getReplayPageDateBounds(cards) {
    const dates = cards.map(card => replayDateKey(card.date)).filter(Boolean);
    if (!dates.length) return null;
    return { newest: Math.max(...dates), oldest: Math.min(...dates) };
}

function getTitleBigrams(value) {
    const result = new Set();
    for (let index = 0; index < value.length - 1; index += 1) {
        result.add(value.slice(index, index + 2));
    }
    return result;
}

function scoreReplayTitleMatch(target, candidate) {
    if (!target || !candidate) return 0;
    if (target === candidate) return 1;
    const shorter = target.length <= candidate.length ? target : candidate;
    const longer = shorter === target ? candidate : target;
    if (shorter.length >= 4 && longer.includes(shorter)) {
        return 0.6 + (0.4 * shorter.length / longer.length);
    }

    let prefixLength = 0;
    while (prefixLength < shorter.length && target[prefixLength] === candidate[prefixLength]) {
        prefixLength += 1;
    }
    const targetBigrams = getTitleBigrams(target);
    const candidateBigrams = getTitleBigrams(candidate);
    let sharedBigrams = 0;
    targetBigrams.forEach(value => {
        if (candidateBigrams.has(value)) sharedBigrams += 1;
    });
    const dice = targetBigrams.size + candidateBigrams.size
        ? (2 * sharedBigrams) / (targetBigrams.size + candidateBigrams.size)
        : 0;
    return Math.max(dice, prefixLength / Math.max(shorter.length, 1));
}

function findBestReplayCard(cards, normalizedTargetTitle, normalizedTargetDate) {
    const candidates = cards
        .filter(card => card.date === normalizedTargetDate)
        .map(card => ({
            card,
            score: scoreReplayTitleMatch(
                normalizedTargetTitle,
                normalizeOpenLiveTitleForMatch(card.title)
            )
        }))
        .sort((left, right) => right.score - left.score);
    return candidates[0]?.score >= 0.38 ? candidates[0].card : null;
}

async function findReplayMatchInClub({ clubId, normalizedTargetTitle, normalizedTargetDate, headers }) {
    const targetDateKey = replayDateKey(normalizedTargetDate);
    const pageCache = new Map();
    const loadPage = async page => {
        if (!pageCache.has(page)) {
            const pageUrl = page === 1
                ? `https://live.48.cn/Index/main/club/${clubId}`
                : `https://live.48.cn/Index/main/club/${clubId}/p/${page}.html`;
            pageCache.set(page, fetchOpenLivePageHtml(pageUrl, headers)
                .then(extractReplayCardsFromHtml)
                .catch(() => []));
        }
        return pageCache.get(page);
    };
    const inspectPage = async page => {
        const cards = await loadPage(page);
        return {
            cards,
            match: findBestReplayCard(cards, normalizedTargetTitle, normalizedTargetDate),
            bounds: getReplayPageDateBounds(cards)
        };
    };

    const first = await inspectPage(1);
    if (first.match) return first.match;
    if (!first.cards.length || !first.bounds || targetDateKey > first.bounds.newest) return null;
    if (targetDateKey >= first.bounds.oldest) {
        const second = await inspectPage(2);
        return second.match;
    }

    let newerPage = 1;
    let olderPage = 2;
    while (olderPage <= MAX_REPLAY_SEARCH_PAGE) {
        const inspected = await inspectPage(olderPage);
        if (inspected.match) return inspected.match;
        if (!inspected.cards.length || !inspected.bounds || targetDateKey >= inspected.bounds.oldest) break;
        newerPage = olderPage;
        olderPage *= 2;
    }
    olderPage = Math.min(olderPage, MAX_REPLAY_SEARCH_PAGE);

    let low = newerPage + 1;
    let high = olderPage - 1;
    while (low <= high) {
        const page = Math.floor((low + high) / 2);
        const inspected = await inspectPage(page);
        if (inspected.match) return inspected.match;
        if (!inspected.cards.length || !inspected.bounds) {
            high = page - 1;
            continue;
        }
        if (targetDateKey < inspected.bounds.oldest) {
            low = page + 1;
        } else if (targetDateKey > inspected.bounds.newest) {
            high = page - 1;
        } else {
            for (const adjacentPage of [page - 1, page + 1]) {
                if (adjacentPage < 1) continue;
                const adjacent = await inspectPage(adjacentPage);
                if (adjacent.match) return adjacent.match;
            }
            return null;
        }
    }

    for (const boundaryPage of [low - 1, low, low + 1]) {
        if (boundaryPage < 1 || boundaryPage > MAX_REPLAY_SEARCH_PAGE) continue;
        const inspected = await inspectPage(boundaryPage);
        if (inspected.match) return inspected.match;
    }
    return null;
}

async function findReplayPageMatchByTitleDate({ title, dateHint, groupHint = '', headers }) {
    const normalizedTargetTitle = normalizeOpenLiveTitleForMatch(title);
    const normalizedTargetDate = formatReplayDateHint(dateHint);
    if (!normalizedTargetTitle || !normalizedTargetDate) return null;

    for (const clubId of getReplayClubSearchOrder(groupHint, title)) {
        const matched = await findReplayMatchInClub({
            clubId,
            normalizedTargetTitle,
            normalizedTargetDate,
            headers
        });
        if (matched) return matched;
    }
    return null;
}

function toParticipantList(names) {
    return names.map(name => ({ name, memberId: '', avatar: '', hot: '' }));
}

const openLiveParticipantsCache = new Map();
const openLiveParticipantsPending = new Map();
const OPEN_LIVE_PARTICIPANTS_CACHE_TTL = 30 * 60 * 1000;
const OPEN_LIVE_PARTICIPANTS_CACHE_LIMIT = 200;

function cacheOpenLiveParticipants(cacheKey, result) {
    openLiveParticipantsCache.delete(cacheKey);
    openLiveParticipantsCache.set(cacheKey, {
        expiresAt: Date.now() + OPEN_LIVE_PARTICIPANTS_CACHE_TTL,
        result
    });
    while (openLiveParticipantsCache.size > OPEN_LIVE_PARTICIPANTS_CACHE_LIMIT) {
        const oldestKey = openLiveParticipantsCache.keys().next().value;
        openLiveParticipantsCache.delete(oldestKey);
    }
}

async function fetchOpenLiveParticipantsUncached({ token, pa, liveId, pageId = '', title = '', dateHint = '', groupHint = '' }) {
    const normalizedLiveId = String(liveId || '').trim();
    if (!normalizedLiveId) return { success: false, msg: '缺少 liveId' };

    if (token) {
        try {
            const response = await postJson(
                'https://pocketapi.48.cn/live/api/v1/live/getOpenLiveMemberRank',
                { liveId: normalizedLiveId },
                createHeaders(token, pa),
                { largeNumbers: true, timeoutMs: 8000 }
            );
            const data = response.data;
            if (response.status === 200 && (data?.status === 200 || data?.success === true) && data?.success !== false) {
                const participants = (Array.isArray(data.content) ? data.content : [])
                    .map(item => ({
                        name: String(item?.user?.userName || item?.user?.nickName || '').trim(),
                        memberId: String(item?.user?.userId || '').trim(),
                        avatar: String(item?.user?.userAvatar || '').trim(),
                        teamName: String(item?.userTeam?.teamName || '').trim(),
                        teamColor: String(item?.userTeam?.teamColor || '').trim(),
                        teamLogo: String(item?.userTeam?.teamLogo || '').trim(),
                        teamId: String(item?.userTeam?.teamId || '').trim(),
                        groupId: String(item?.userTeam?.groupId || '').trim(),
                        hot: item?.melee ?? '',
                        rank: item?.rank ?? '',
                        position: item?.position ?? 0
                    }))
                    .filter(item => item.name && /^[1-9]\d{0,31}$/.test(item.memberId));
                if (participants.length) {
                    return { success: true, content: { participants, source: 'official-member-rank' } };
                }
            }
        } catch (_) {
        }
    }

    if (isBrowserFetchRuntime()) {
        return { success: false, directUnsupported: true, msg: '需要服务端获取参与成员' };
    }

    const normalizedPageId = String(pageId || normalizedLiveId).trim();
    const pageHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36',
        Referer: 'https://live.48.cn/'
    };

    try {
        const livePageUrl = `https://live.48.cn/Index/inlive/id/${encodeURIComponent(normalizedPageId)}`;
        try {
            const html = await fetchOpenLivePageHtml(livePageUrl, pageHeaders);
            const videoId = extractInputValue(html, 'vedio_id');
            const clubId = extractInputValue(html, 'club_id');
            const pageToken = extractInputValue(html, 'param');
            if (videoId && clubId && pageToken) {
                try {
                    const memberData = await withFetchTimeout(DEFAULT_FETCH_TIMEOUT_MS, async (signal) => {
                        const memberResponse = await fetch('https://live.48.cn/Index/ajax_getmemberhot/', {
                            method: 'POST',
                            headers: {
                                ...pageHeaders,
                                Origin: 'https://live.48.cn',
                                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                                'X-Requested-With': 'XMLHttpRequest'
                            },
                            body: new URLSearchParams({
                                act: 'default',
                                video_id: videoId,
                                token: pageToken,
                                club_id: clubId
                            }).toString(),
                            ...(signal ? { signal } : {})
                        });
                        return memberResponse.json().catch(() => null);
                    });
                    const participants = (Array.isArray(memberData?.desc) ? memberData.desc : [])
                        .map(item => ({
                            name: String(item?.memberName || '').trim(),
                            memberId: String(item?.memberId || '').trim(),
                            avatar: String(item?.avatar || '').trim(),
                            hot: item?.hot ?? ''
                        }))
                        .filter(item => item.name);
                    if (participants.length) {
                        return { success: true, content: { participants, source: 'memberhot' } };
                    }
                } catch (error) {
                }
            }

            const participants = toParticipantList(extractParticipantNames(html));
            if (participants.length) {
                return { success: true, content: { participants, source: 'html-live' } };
            }
        } catch (error) {
        }

        for (const clubId of getReplayClubSearchOrder(groupHint, title)) {
            try {
                const replayUrl = `https://live.48.cn/Index/invideo/club/${clubId}/id/${encodeURIComponent(normalizedPageId)}`;
                const participants = toParticipantList(extractParticipantNames(
                    await fetchOpenLivePageHtml(replayUrl, pageHeaders)
                ));
                if (participants.length) {
                    return { success: true, content: { participants, source: `html-replay-club-${clubId}` } };
                }
            } catch (error) {
            }
        }

        const matchedReplay = await findReplayPageMatchByTitleDate({
            title,
            dateHint,
            groupHint,
            headers: pageHeaders
        });
        if (matchedReplay?.replayId && matchedReplay?.clubId) {
            const replayUrl = `https://live.48.cn/Index/invideo/club/${matchedReplay.clubId}/id/${matchedReplay.replayId}`;
            const participants = toParticipantList(extractParticipantNames(
                await fetchOpenLivePageHtml(replayUrl, pageHeaders)
            ));
            if (participants.length) {
                return {
                    success: true,
                    content: {
                        participants,
                        source: `replay-match-club-${matchedReplay.clubId}`,
                        matchedReplayId: matchedReplay.replayId
                    }
                };
            }
        }

        return { success: false, msg: '未找到参与成员' };
    } catch (error) {
        return { success: false, msg: error?.message || '获取参与成员失败' };
    }
}

async function fetchOpenLiveParticipants({ token, pa, liveId, pageId = '', title = '', dateHint = '', groupHint = '', clientProfile = '' }) {
    const normalizedLiveId = String(liveId || '').trim();
    if (!normalizedLiveId) return { success: false, msg: '缺少 liveId' };

    const cacheKey = JSON.stringify([normalizedLiveId, pageId, token || '', clientProfile, title, dateHint, groupHint]);
    const cached = openLiveParticipantsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.result;
    }
    if (cached) openLiveParticipantsCache.delete(cacheKey);

    const pending = openLiveParticipantsPending.get(cacheKey);
    if (pending) return pending;

    const request = fetchOpenLiveParticipantsUncached({
        token,
        pa,
        liveId: normalizedLiveId,
        pageId,
        title,
        dateHint,
        groupHint
    }).then(result => {
        const participants = result?.content?.participants;
        if (result?.success && Array.isArray(participants) && participants.length > 0) {
            cacheOpenLiveParticipants(cacheKey, result);
        }
        return result;
    }).finally(() => {
        openLiveParticipantsPending.delete(cacheKey);
    });

    openLiveParticipantsPending.set(cacheKey, request);
    return request;
}

async function fetchFlipPrices({ token, pa, memberId }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/idolanswer/api/idolanswer/v2/custom/index',
        { memberId: String(memberId) },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response);
}

async function sendFlipQuestion({ token, pa, payload }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/idolanswer/api/idolanswer/v1/user/question',
        payload,
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, msg: '发送成功' };
    return { success: false, msg: response.data?.message || '发送失败' };
}

async function operateFlipQuestion({ token, pa, questionId, operateType }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/idolanswer/api/idolanswer/v1/user/question/operate',
        { questionId: String(questionId), operateType: operateType || 1 },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, msg: '操作成功' };
    return apiError(response);
}

async function fetchRoomFlipUser({ token, pa, questionId, answerId }) {
    if (!token) return missingToken();
    if (!/^[1-9]\d{0,31}$/.test(String(questionId || '')) || !/^[1-9]\d{0,31}$/.test(String(answerId || ''))) {
        return { success: false, msg: '缺少有效的翻牌问题或回答 ID' };
    }
    const response = await postJson(
        'https://pocketapi.48.cn/idolanswer/api/idolanswer/v1/question_answer/detail',
        { questionId: String(questionId), answerId: String(answerId) },
        createHeaders(token, pa),
        { largeNumbers: true, timeoutMs: 8000 }
    );
    if (response.status !== 200 || response.data?.status !== 200 || response.data?.success === false) return apiError(response);
    const detail = response.data.content || {};
    if (Number(detail.type) === 3) return { success: true, content: { visibility: 'anonymous' } };
    if (Number(detail.type) !== 1) return { success: true, content: { visibility: 'private' } };
    return { success: true, content: { visibility: 'public', user: {
        userId: String(detail.userId || ''),
        nickname: String(detail.userName || ''),
        avatar: String(detail.userHeadimgurl || detail.headimgurl || '')
    } } };
}

async function fetchMemberPhotos({ token, pa, memberId, page, size }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/idolanswer/api/idolanswer/v1/user/nft/user_nft_list',
        { starId: parseInt(memberId, 10), size: size || 20, page: page || 0 },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response);
}

async function fetchUserMoney({ token, pa }) {
    if (!token) return missingToken();
    const response = await postJson('https://pocketapi.48.cn/user/api/v1/user/money', { token }, createHeaders(token, pa));
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return { success: false, msg: response.data?.message || '接口返回错误' };
}

async function fetchCheckinToday({ token, pa }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v1/checkin/check/today',
        {},
        createModernHeaders(token, pa)
    );
    if (response.status === 200 && (response.data?.status === 200 || response.data?.success)) {
        return { success: true, content: response.data.content };
    }
    return apiError(response, '获取签到状态失败');
}

async function fetchUnreadMessageCount({ token, pa }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/message/api/v1/unread/message/num',
        {},
        createModernHeaders(token, pa)
    );
    if (response.status === 200 && (response.data?.status === 200 || response.data?.success)) {
        return { success: true, content: response.data.content };
    }
    return apiError(response, '获取未读消息数失败');
}

async function editUserInfo({ token, pa, key, value }) {
    if (!token) return missingToken();
    if (!key) return { success: false, msg: '缺少修改字段' };
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v1/user/info/edit',
        { key, value },
        createModernHeaders(token, pa)
    );
    if (response.status === 200 && (response.data?.status === 200 || response.data?.success)) {
        return { success: true, content: response.data.content, msg: response.data.message };
    }
    return apiError(response, '修改资料失败');
}

async function uploadPocketImage({ token, pa, fileName, mimeType, dataBase64, fromType = 'avatar', headersFactory = createPfileHeaders } = {}) {
    if (!token) return missingToken();
    const base64Body = String(dataBase64 || '').replace(/^data:[^;,]+;base64,/, '');
    if (!base64Body) return { success: false, msg: '缺少图片数据' };

    const binary = Uint8Array.from(atob(base64Body), char => char.charCodeAt(0));
    const finalMimeType = mimeType || 'image/jpeg';
    const finalFileName = fileName || `image-${Date.now()}.${finalMimeType.includes('png') ? 'png' : 'jpg'}`;
    const formData = new FormData();
    if (fromType) {
        formData.append('fromType', String(fromType));
    }
    formData.append('file', new Blob([binary], { type: finalMimeType }), finalFileName);

    const headers = new Headers(headersFactory(token, pa));
    headers.delete('Content-Type');
    headers.delete('Host');

    const { response, text } = await withFetchTimeout(60_000, async (signal) => {
        const res = await fetch('https://pfile.48.cn/filesystem/upload/image', {
            method: 'POST',
            headers,
            body: formData,
            ...(signal ? { signal } : {})
        });
        return { response: res, text: await res.text() };
    }, '图片上传超时，请稍后重试');
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        if (response.status === 413) return { success: false, msg: '上传服务拒绝了图片大小（HTTP 413），请换小一点的图片' };
        return { success: false, msg: `图片上传服务返回异常（HTTP ${response.status}），请稍后重试` };
    }
    if (response.ok && data?.status === 200) {
        const item = Array.isArray(data.content) ? data.content[0] : data.content;
        const path = typeof item?.path === 'string' ? item.path.trim() : '';
        if (!path) return { success: false, msg: '上传结果缺少图片地址' };
        return { success: true, content: { ...item, path }, path };
    }
    return { success: false, msg: data?.message || '上传图片失败' };
}

async function uploadUserAvatar(payload = {}) {
    return uploadPocketImage({ ...payload, fromType: payload.fromType || 'avatar' });
}

async function uploadPrivateMessageImage(payload = {}) {
    return uploadPocketImage({
        ...payload,
        fromType: payload.fromType || '',
        headersFactory: createPfileImageHeaders
    });
}

async function fetchUserRenameCount({ token, pa }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v1/user/rename/count',
        {},
        createModernHeaders(token, pa)
    );
    if (response.status === 200 && (response.data?.status === 200 || response.data?.success)) {
        return { success: true, content: response.data.content };
    }
    return apiError(response, '获取改名次数失败');
}

async function fetchUserPictureFrames({ token, pa }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v1/user/get/picture/frame',
        {},
        createModernHeaders(token, pa)
    );
    if (response.status === 200 && (response.data?.status === 200 || response.data?.success)) {
        return { success: true, content: response.data.content };
    }
    return apiError(response, '获取头像框失败');
}

async function fetchClientGroupTeamStarUpdate({ token, pa, payload }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v1/client/update/group_team_star',
        payload || {},
        createModernHeaders(token, pa)
    );
    if (response.status === 200 && (response.data?.status === 200 || response.data?.success)) {
        return { success: true, content: response.data.content };
    }
    return apiError(response, '获取成员基础数据更新失败');
}

async function fetchStarServerMap({ token, pa }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/im/api/v1/team/star/server/map/get',
        {},
        createModernHeaders(token, pa)
    );
    if (response.status === 200 && (response.data?.status === 200 || response.data?.success)) {
        return { success: true, content: response.data.content };
    }
    return apiError(response, '获取成员房间映射失败');
}

async function fetchMediaCollectionTotalCount({ token, pa }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/media/api/media/v1/getCollectionTotalCount',
        {},
        createModernHeaders(token, pa)
    );
    if (response.status === 200 && (response.data?.status === 200 || response.data?.success)) {
        return { success: true, content: response.data.content };
    }
    return apiError(response, '获取收藏统计失败');
}

async function sendLiveGift({ token, pa, giftId, liveId, acceptUserId, giftNum, crm, sendToRoomId, liveType, isPocketGift }, env = {}) {
    if (!token) return missingToken();
    const desktopLiveGift = env.desktopLiveGift === true;
    const roomRouting = {};
    if (desktopLiveGift) {
        if (![giftId, liveId, acceptUserId].every(value => /^\d{1,32}$/.test(String(value || '').trim()))
            || !Number.isInteger(Number(giftNum)) || Number(giftNum) < 1 || Number(giftNum) > 999) {
            return { success: false, msg: '礼物、直播、主播 ID 或礼物数量无效' };
        }
        const liveCrm = String(crm || '').trim();
        const roomId = String(sendToRoomId || '').trim();
        if (liveCrm) roomRouting.crm = liveCrm;
        else if (/^\d{1,32}$/.test(roomId)) roomRouting.sendToRoomId = roomId;
        else return { success: false, msg: '缺少直播聊天室信息，请重新打开直播后再送礼' };
    } else {
        roomRouting.crm = globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : String(Date.now());
    }
    const response = await postJson(
        'https://pocketapi.48.cn/gift/api/v1/gift/send',
        {
            giftId: String(giftId),
            businessId: String(liveId),
            acceptUserId: String(acceptUserId),
            giftNum: Number(giftNum) || 1,
            isPocketGift: desktopLiveGift && Number(isPocketGift) === 1 ? 1 : 0,
            businessCode: desktopLiveGift && Number(liveType) === 5 ? 7 : 0,
            zip: 0,
            isCombo: 0,
            ruleId: 0,
            giftType: 1,
            ...roomRouting
        },
        createModernHeaders(token, pa)
    );
    const diagnostic = {
        httpStatus: response.status,
        apiStatus: response.data?.status ?? null,
        apiSuccess: response.data?.success ?? null,
        route: desktopLiveGift ? 'live-room-api' : 'contribution-api',
        hasPa: Boolean(pa),
        contentKeys: response.data?.content && typeof response.data.content === 'object'
            ? Object.keys(response.data.content).sort()
            : [],
        content: response.data?.content && typeof response.data.content === 'object'
            ? {
                giftNum: Number(response.data.content.giftNum ?? 0),
                money: Number(response.data.content.money ?? 0),
                userId: String(response.data.content.userId ?? '')
            }
            : null
    };
    const returnedGiftNum = Number(response.data?.content?.giftNum);
    const explicitZeroGift = Number.isFinite(returnedGiftNum)
        && Object.prototype.hasOwnProperty.call(response.data?.content || {}, 'giftNum')
        && returnedGiftNum < 1;
    if (response.status === 200 && response.data?.status === 200 && response.data?.success !== false && !explicitZeroGift) {
        return { success: true, msg: response.data.message || '送礼成功', content: response.data.content, diagnostic };
    }
    return {
        success: false,
        msg: explicitZeroGift ? '官方接口未确认有效赠送，本次未扣款' : (response.data?.message || '送礼失败'),
        diagnostic
    };
}

function memberGiftId(value, label) {
    const id = String(value ?? '').trim();
    if (!/^[1-9]\d{0,31}$/.test(id)) throw new Error(`缺少有效的${label}`);
    return id;
}

async function memberGiftRead(path, body, token, pa) {
    const response = await postJson(`https://pocketapi.48.cn${path}`, body, createModernHeaders(token, pa), {
        largeNumbers: true, timeoutMs: 15000
    });
    if (response.status !== 200 || response.data?.status !== 200 || response.data?.success === false) {
        throw new Error(response.data?.message || '获取房间送礼信息失败');
    }
    return response.data.content;
}

export function fetchMemberRoomGiftContext(payload = {}) {
    return withPocketClient(payload, () => fetchMemberRoomGiftContextRequest(payload));
}

async function fetchMemberRoomGiftContextRequest({ token, pa, serverId, channelId } = {}) {
    if (!token) return missingToken();
    try {
        serverId = memberGiftId(serverId, '房间服务器 ID');
        channelId = memberGiftId(channelId, '房间频道 ID');
        const [room, account] = await Promise.all([
            memberGiftRead('/im/api/v1/im/team/room/info', { channelId }, token, pa),
            memberGiftRead('/user/api/v1/user/info/reload', { from: 'appstart' }, token, pa)
        ]);
        const info = room?.channelInfo;
        if (!info || String(info.serverId) !== serverId
            || (info.channelId != null && String(info.channelId) !== channelId)) {
            throw new Error('房间信息已变化，请重新打开房间');
        }
        if (Number(info.serverType) === 0) throw new Error('队伍房间暂不支持选择收礼成员，请进入成员房间送礼');
        if (room.userFunction?.sendGift === false) throw new Error('当前账号在此房间暂不能送礼');
        const memberId = memberGiftId(info.ownerId, '收礼成员 ID');
        const userRole = Number((account?.userInfo || account)?.userRole);
        const [categories, receive, money] = await Promise.all([
            memberGiftRead('/gift/api/v1/gift/list', { memberId, businessCode: 5 }, token, pa),
            memberGiftRead('/gift/api/v1/gift/get_receive_gift_state', {
                moduleType: 2, starIds: memberId, msgType: [2, 3, 4, 5].includes(userRole) ? 2 : 1
            }, token, pa),
            memberGiftRead('/user/api/v1/user/money', { token }, token, pa)
        ]);
        if (Number(receive?.receiveGiftStatus) !== 1) {
            throw new Error(receive?.receiveGiftTips || '该成员暂不能接收礼物');
        }
        const balance = Number(money?.moneyTotal);
        if (!Number.isFinite(balance) || balance < 0) throw new Error('暂时无法获取余额');
        const gifts = [];
        const seen = new Set();
        const groups = Array.isArray(categories) ? categories : [categories];
        for (const group of groups) {
            if (!group || Number(group.typeId) === 888) continue;
            for (const gift of group.giftList || []) {
                const giftId = String(gift.giftId ?? '');
                const price = Number(gift.money);
                const isPocketGift = Number(gift.isPocketGift || 0);
                const stock = Number(gift.giftTotal || 0);
                const key = `${giftId}:${isPocketGift}`;
                if (!/^[1-9]\d{0,31}$/.test(giftId) || seen.has(key)
                    || Number(gift.typeId) === 888 || gift.isVote === true || gift.isVote === 1
                    || !Number.isSafeInteger(price) || price < 0
                    || ![0, 1].includes(isPocketGift) || (isPocketGift === 1 && !(stock > 0))) continue;
                seen.add(key);
                gifts.push({ giftId, giftName: String(gift.giftName || '礼物'), money: price,
                    isPocketGift, stock, picPath: String(gift.picPath || '') });
            }
        }
        return { success: true, content: { target: { serverId, channelId, memberId,
            memberName: String(info.ownerName || room.ownerInfo?.nickname || room.ownerInfo?.nickName || '') }, gifts, balance } };
    } catch (error) {
        return { success: false, msg: error.message || '获取房间礼物失败' };
    }
}

export function sendMemberRoomGift(payload = {}) {
    return withPocketClient(payload, () => sendMemberRoomGiftRequest(payload));
}

async function sendMemberRoomGiftRequest(payload = {}) {
    const { token, pa } = payload;
    if (!token) return missingToken();
    let context;
    let gift;
    const giftNum = Number(payload.giftNum);
    try {
        const giftId = memberGiftId(payload.giftId, '礼物 ID');
        const memberId = memberGiftId(payload.acceptUserId, '收礼成员 ID');
        if (!Number.isInteger(giftNum) || giftNum < 1 || giftNum > 999) throw new Error('礼物数量须为 1–999 的整数');
        const result = await fetchMemberRoomGiftContext(payload);
        if (!result.success) return result;
        context = result.content;
        if (memberId !== context.target.memberId) throw new Error('收礼成员已变化，请重新选择礼物');
        gift = context.gifts.find(item => item.giftId === giftId && item.isPocketGift === Number(payload.isPocketGift));
        if (!gift) throw new Error('该礼物已不可用，请重新打开礼物面板');
        if (gift.money !== Number(payload.unitPrice)) throw new Error('礼物价格已变化，请重新选择');
        if (gift.isPocketGift === 1 ? giftNum > gift.stock : gift.money * giftNum > context.balance) {
            throw new Error(gift.isPocketGift === 1 ? '背包礼物数量不足' : '鸡腿余额不足');
        }
    } catch (error) {
        return { success: false, msg: error.message || '无法发送礼物' };
    }
    try {
        const response = await postJson('https://pocketapi.48.cn/gift/api/v1/gift/send', {
            acceptUserId: context.target.memberId, giftId: gift.giftId, giftNum, businessCode: 5,
            businessId: context.target.serverId, sendToRoomId: context.target.channelId, isPocketGift: gift.isPocketGift
        }, createModernHeaders(token, pa), {
            largeNumbers: true, rawNumericKeys: ['acceptUserId', 'giftId'], timeoutMs: 20000
        });
        const content = response.data?.content;
        const explicitEmpty = content?.giftNum != null && !(Number(content.giftNum) > 0);
        if (response.status === 200 && response.data?.status === 200 && response.data?.success !== false && !explicitEmpty) {
            return { success: true, content: { balance: content?.money != null && Number.isFinite(Number(content.money))
                ? Number(content.money) : null }, target: context.target };
        }
        return { success: false, msg: explicitEmpty ? '官方未确认有效赠送，请检查余额和房间记录'
            : (response.data?.message || '送礼未成功，请检查余额和房间记录') };
    } catch (error) {
        return { success: false, uncertain: true, msg: '送礼结果暂未确认，请先检查余额和房间礼物记录，勿重复发送' };
    }
}

export function fetchOfficialGiftCatalog(payload) {
    const { token, pa, memberId, businessCode } = payload;
    if (!token || !/^[1-9]\d{0,31}$/.test(String(memberId)) || ![0, 5].includes(businessCode)) {
        throw new Error('缺少礼物目录参数');
    }
    return withPocketClient(payload, () => memberGiftRead('/gift/api/v1/gift/list', { memberId: String(memberId), businessCode }, token, pa));
}

async function fetchGiftList({ token, pa, liveId, memberId, liveType }) {
    if (!token) return missingToken();
    let receiverId = String(memberId || '').trim();
    let scene = liveType;
    if (!receiverId) {
        if (!/^[1-9]\d{0,31}$/.test(String(liveId || ''))) return { success: false, msg: '缺少直播或收礼成员信息' };
        const detail = await fetchLiveOne({ token, pa, liveId });
        if (!detail?.success || !detail.content) return { success: false, msg: detail?.msg || '获取直播收礼成员失败' };
        const user = detail.content.user || detail.content.userInfo || {};
        receiverId = String(user.userId || user.id || detail.content.userId || detail.content.ownerId || '').trim();
        scene ??= detail.content.liveType;
    }
    if (!/^[1-9]\d{0,31}$/.test(receiverId)) return { success: false, msg: '缺少有效的收礼成员信息' };
    const response = await postJson(
        'https://pocketapi.48.cn/gift/api/v1/gift/list',
        { memberId: receiverId, businessCode: Number(scene) === 5 ? 7 : 0 },
        createModernHeaders(token, pa),
        { largeNumbers: true }
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return { success: false, msg: response.data?.message || '获取礼物列表失败' };
}

async function getNimLoginInfo({ token, pa }) {
    if (!token) return { success: false, msg: '未登录' };
    const headers = createModernHeaders(token, pa);
    headers['P-Sign-Type'] = 'V0';
    const response = await postJson(
        'https://pocketapi.48.cn/im/api/v1/im/userinfo',
        {},
        headers
    );
    const content = response.data?.content || {};
    const accid = String(content.accid || content.accId || content.imUserId || '').trim();
    const nimToken = String(content.pwd || content.token || content.imPwd || '').trim();
    if (response.status === 200
        && (response.data?.success || response.data?.status === 200)
        && accid
        && nimToken) {
        return {
            success: true,
            accid,
            account: accid,
            token: nimToken,
            userId: String(content.userId || '').trim()
        };
    }
    return {
        success: false,
        msg: response.data?.message || '口袋48没有返回完整的云信账号凭证'
    };
}

async function fetchRoomAlbum({ token, pa, channelId, nextTime }) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/im/api/v1/team/msg/list/img',
        { channelId: String(channelId), nextTime: nextTime || 0 },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return apiError(response);
}

async function fetchRoomRadio({ token, pa, channelId, serverId }) {
    if (!token) return missingToken();
    const headers = createHeaders(token, pa);
    let finalServerId = serverId;
    if (!finalServerId || finalServerId === 0) {
        finalServerId = await resolveServerId(channelId, headers);
    }
    const response = await postJson(
        'https://pocketapi.48.cn/im/api/v1/team/voice/operate',
        { channelId: parseInt(channelId, 10), serverId: parseInt(finalServerId, 10), operateCode: 2 },
        headers,
        { timeoutMs: 12000 }
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return { success: false, status: response.status, code: response.data?.status,
        msg: response.data?.message || '获取房间语聊状态失败' };
}

async function fetchSeineServerDetail({ token, pa, serverId }) {
    if (!token) return missingToken();
    if (!serverId) return { success: false, msg: '缺少 Server ID' };
    return postPocketContent(
        'https://pocketapi.48.cn/im/api/seine/server/detail',
        { serverId: Number(serverId) },
        { token, pa, headersFactory: createSeineHeaders, errorMessage: '获取频道详情失败' }
    );
}

async function fetchLiveRank({ token, pa, liveId, rankSource, type }) {
    if (!token) return missingToken();
    if (rankSource === 'performance') {
        if (!liveId) return { success: false, msg: '缺少公演 ID' };
        if (type == null) {
            const detail = await fetchOpenLiveOne({ token, pa, liveId });
            if (!detail.success) return detail;
            type = detail.content?.type;
        }
        if (type == null || !Number.isFinite(Number(type))) {
            return { success: false, msg: '未获取到公演榜单类型' };
        }
        const result = await postPocketContent(
            'https://pocketapi.48.cn/live/api/v1/seine/live/rank/list',
            { liveId: String(liveId), type: Number(type) },
            { token, pa, headersFactory: createSeineHeaders, errorMessage: '获取公演贡献榜失败', largeNumbers: true }
        );
        if (!result.success) return result;
        if (!Array.isArray(result.content?.list)) return { success: false, msg: '公演贡献榜数据格式异常' };
        return { success: true, content: { ...result.content, data: result.content.list } };
    }
    const response = await postJson(
        'https://pocketapi.48.cn/live/api/v2/live/getLiveRank',
        { type: 1, liveId: String(liveId) },
        createHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200) return { success: true, content: response.data.content };
    return { success: false, msg: response.data?.message || '获取榜单失败' };
}

async function fetchFriendsIds({ token, pa }) {
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v1/friendships/friends/id',
        {},
        createFriendshipHeaders(token, pa)
    );
    return response.data;
}

async function fetchTeamFollowState({ token, pa, teamId, starId, channelId }) {
    const normalizedTeamId = parseInt(teamId, 10);
    let normalizedStarId = parseInt(starId, 10);
    const normalizedChannelId = parseInt(channelId, 10);
    if (!normalizedTeamId) {
        return { success: false, msg: '缺少队伍 ID' };
    }

    if (!normalizedStarId && normalizedChannelId) {
        const roomResponse = await postJson(
            'https://pocketapi.48.cn/im/api/v1/im/team/room/info',
            { channelId: String(normalizedChannelId) },
            createFriendshipHeaders(token, pa)
        );
        if (roomResponse.status !== 200 || roomResponse.data?.status !== 200 || roomResponse.data?.success !== true) {
            return apiError(roomResponse);
        }
        normalizedStarId = parseInt(roomResponse.data?.content?.channelInfo?.ownerId, 10);
    }

    if (!normalizedStarId) {
        return { success: false, msg: '缺少队伍服务器所有者 ID' };
    }

    const response = await postJson(
        'https://pocketapi.48.cn/im/api/v1/im/server/jump',
        { starId: normalizedStarId, tabId: normalizedTeamId, targetType: 2 },
        createFriendshipHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200 && response.data?.success === true) {
        return {
            success: true,
            content: {
                ...(response.data.content || {}),
                serverOwner: normalizedStarId
            }
        };
    }
    return apiError(response);
}

async function fetchLastMessages({ token, pa, serverIdList }) {
    const response = await postJson(
        'https://pocketapi.48.cn/im/api/v1/team/classic/last/message/get',
        { serverIdList: Array.isArray(serverIdList) ? serverIdList.map(Number) : [Number(serverIdList)] },
        createHeaders(token, pa)
    );
    return response.data;
}

function normalizeFollowSourceId({ memberId, sourceId, toSourceId }) {
    const value = toSourceId ?? sourceId ?? memberId;
    const normalized = parseInt(value, 10);
    return Number.isFinite(normalized) ? normalized : 0;
}

function normalizeFollowSourceType(toType) {
    return Number(toType) === 0 ? 0 : 1;
}

async function followMember({ token, pa, memberId, sourceId, toSourceId, toType = 1 }) {
    const normalizedSourceId = normalizeFollowSourceId({ memberId, sourceId, toSourceId });
    if (!normalizedSourceId) return { success: false, msg: '缺少关注目标 ID' };
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v2/friendships/friends/add',
        { toSourceId: normalizedSourceId, toType: normalizeFollowSourceType(toType) },
        createFriendshipHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200 && response.data?.success === true) {
        return { success: true, content: response.data.content || null };
    }
    return apiError(response);
}

async function unfollowMember({ token, pa, memberId, sourceId, toSourceId, toType = 1 }) {
    const normalizedSourceId = normalizeFollowSourceId({ memberId, sourceId, toSourceId });
    if (!normalizedSourceId) return { success: false, msg: '缺少取关目标 ID' };
    const response = await postJson(
        'https://pocketapi.48.cn/user/api/v2/friendships/friends/remove',
        { toSourceId: normalizedSourceId, toType: normalizeFollowSourceType(toType) },
        createFriendshipHeaders(token, pa)
    );
    if (response.status === 200 && response.data?.status === 200 && response.data?.success === true) {
        return { success: true, content: response.data.content || null };
    }
    return apiError(response);
}

async function fetchLiveList({ token, pa, groupId = 0, userId = '', next = 0, record = false, debug = false }) {
    const payload = {
        debug: !!debug,
        next: Number(next) || 0,
        record: !!record
    };
    if (userId !== undefined && userId !== null && userId !== '') {
        payload.userId = Number(userId) || String(userId);
    } else {
        payload.groupId = Number(groupId) || 0;
    }

    return postPocketContent(
        'https://pocketapi.48.cn/live/api/v1/live/getLiveList',
        payload,
        { token, pa, headersFactory: createModernHeaders, errorMessage: '获取直播列表失败', largeNumbers: true }
    );
}

async function fetchLiveOne({ token, pa, liveId }) {
    return postPocketContent(
        'https://pocketapi.48.cn/live/api/v1/live/getLiveOne',
        { liveId: String(liveId || '') },
        { token, pa, errorMessage: '获取直播详情失败' }
    );
}

async function fetchLiveResult({ token, pa, liveId }) {
    return postPocketContent(
        'https://pocketapi.48.cn/live/api/v1/live/result',
        { liveId: String(liveId || '') },
        { token, pa, errorMessage: '获取直播结果失败' }
    );
}

async function fetchTripList({ token, pa, groupId = 0, memberId = '', userId = '', lastTime = '0', isMore = false }) {
    const payload = {
        lastTime: String(lastTime || '0'),
        groupId: Number(groupId) || 0,
        isMore: !!isMore
    };
    if (memberId !== undefined && memberId !== null && memberId !== '') payload.memberId = String(memberId);
    if (userId !== undefined && userId !== null && userId !== '') payload.userId = String(userId);

    return postPocketContent(
        'https://pocketapi.48.cn/trip/api/trip/v1/list',
        payload,
        { token, pa, errorMessage: '获取行程失败' }
    );
}

async function fetchAlbumList({ token, pa, ctime = 0, groupId = 0, limit = 20 }) {
    return postPocketContent(
        'https://pocketapi.48.cn/media/api/media/v1/album/list',
        { ctime: Number(ctime) || 0, groupId: Number(groupId) || 0, limit: Number(limit) || 20 },
        { token, pa, errorMessage: '获取专辑列表失败' }
    );
}

async function fetchMeleeWeekRank({ token, pa, rankId, nextId }) {
    const payload = { rankId: Number(rankId) || 0 };
    if (nextId !== undefined && nextId !== null && nextId !== '') payload.nextId = nextId;
    return postPocketContent(
        'https://pocketapi.48.cn/gift/api/v1/melee/rank/getMeleeWeekRank',
        payload,
        { token, pa, errorMessage: '获取乱斗周榜失败', largeNumbers: true }
    );
}

async function fetchMeleeRankPage({ token, pa, rankId, nextId }) {
    const payload = { rankid: Number(rankId) || 0 };
    if (nextId !== undefined && nextId !== null && nextId !== '') payload.nextId = nextId;
    return postPocketContent(
        'https://pocketapi.48.cn/gift/api/v1/melee/rank/getMeleeRankPage',
        payload,
        { token, pa, errorMessage: '获取乱斗榜单失败', largeNumbers: true }
    );
}

async function fetchMeleeYearRankPage({ token, pa, rankId, nextId }) {
    const payload = {};
    if (rankId !== undefined && rankId !== null && rankId !== '') payload.rankid = Number(rankId) || 0;
    if (nextId !== undefined && nextId !== null && nextId !== '') payload.nextId = nextId;
    return postPocketContent(
        'https://pocketapi.48.cn/gift/api/v1/melee/rank/getMeleeYearRankPage',
        payload,
        { token, pa, errorMessage: '获取乱斗年榜失败', largeNumbers: true }
    );
}

async function fetchPersonMeleeRankPage({ token, pa, resId }) {
    return postPocketContent(
        'https://pocketapi.48.cn/gift/api/v1/melee/rank/getPersonMeleeRankPage',
        { resId: Number(resId) || 0 },
        { token, pa, errorMessage: '获取成员鸡腿贡献榜失败', largeNumbers: true }
    );
}

async function fetchPostImageList({ token, pa, userId, nextId = 0, nextTime = 0, limit = 20 }) {
    return postPocketContent(
        'https://pocketapi.48.cn/posts/api/v1/posts/img/list',
        {
            nextId: Number(nextId || nextTime) || 0,
            limit: Number(limit) || 20,
            userId: Number(userId) || 0
        },
        { token, pa, headersFactory: createPocketAndroidHeaders, errorMessage: '获取主页相册失败', largeNumbers: true }
    );
}

async function fetchPostVideoList({ token, pa, userId, nextId = 0, limit = 20 }) {
    return postPocketContent(
        'https://pocketapi.48.cn/posts/api/v2/posts/video/list',
        {
            nextId: Number(nextId) || 0,
            limit: Number(limit) || 20,
            userId: Number(userId) || 0
        },
        { token, pa, headersFactory: createPocketAndroidHeaders, errorMessage: '获取主页视频失败', largeNumbers: true }
    );
}

async function fetchPostTimelineHome({ token, pa, userId, nextId = 0, limit = 20 }) {
    return postPocketContent(
        'https://pocketapi.48.cn/posts/api/v1/posts/timeline/home',
        {
            nextId: Number(nextId) || 0,
            limit: Number(limit) || 20,
            userId: Number(userId) || 0
        },
        { token, pa, headersFactory: createPocketAndroidHeaders, errorMessage: '获取主页动态失败', largeNumbers: true }
    );
}

async function fetchPostTimelineHomeNew({ token, pa, userId, nextId = 0 }) {
    return postPocketContent(
        'https://pocketapi.48.cn/posts/api/v1/posts/timeline/home/new',
        {
            nextId: String(nextId || 0),
            userId: Number(userId) || String(userId || '')
        },
        { token, pa, headersFactory: createModernHeaders, errorMessage: '获取成员动态失败', largeNumbers: true }
    );
}

async function fetchChatroomHomeownerMessages({ token, pa, roomId, ownerId, nextTime = 0, needTop1Msg = false }) {
    return postPocketContent(
        'https://pocketapi.48.cn/im/api/v1/chatroom/msg/list/homeowner',
        {
            needTop1Msg: String(!!needTop1Msg),
            roomId: String(roomId || ''),
            ownerId: String(ownerId || ''),
            nextTime: String(nextTime || 0)
        },
        { token, pa, errorMessage: '获取成员房间消息失败', largeNumbers: true }
    );
}

async function fetchMemberWeiboMessages({ token, pa, ownerId, nextTime = 0, roomId = '' }) {
    return postPocketContent(
        'https://pocketapi.48.cn/im/api/v1/chatroom/msg/list/aim/type',
        {
            extMsgType: 'WEI_BO',
            roomId: String(roomId || ''),
            ownerId: String(ownerId || ''),
            nextTime: Number(nextTime) || 0
        },
        { token, pa, headersFactory: createWeiboHeaders, errorMessage: '获取成员微博失败' }
    );
}

async function fetchMemberDynamicMessages({ token, pa, ownerId, nextTime = 0, roomId = '' }) {
    return postPocketContent(
        'https://pocketapi.48.cn/im/api/v1/chatroom/msg/list/aim/type',
        {
            extMsgType: 'POST_INFO',
            roomId: String(roomId || ''),
            ownerId: String(ownerId || ''),
            nextTime: Number(nextTime) || 0
        },
        { token, pa, headersFactory: createWeiboHeaders, errorMessage: '获取成员动态失败' }
    );
}

async function fetchConversationPage({ token, pa, nextTime = 0, limit = 20 }) {
    if (!token) return missingToken();
    return postPocketContent(
        'https://pocketapi.48.cn/im/api/v1/conversation/page',
        { nextTime: Number(nextTime) || 0, limit: Number(limit) || 20 },
        { token, pa, headersFactory: createModernHeaders, errorMessage: '获取会话列表失败' }
    );
}

async function fetchUserHomeInfo({ token, pa, userId }) {
    const payload = {};
    if (userId !== undefined && userId !== null && userId !== '') payload.userId = String(userId);
    return postPocketContent(
        'https://pocketapi.48.cn/user/api/v1/user/info/home',
        payload,
        { token, pa, headersFactory: createModernHeaders, errorMessage: '获取用户主页信息失败' }
    );
}

async function fetchFlipCustomIndexV1({ token, pa, memberId }) {
    return postPocketContent(
        'https://pocketapi.48.cn/idolanswer/api/idolanswer/v1/custom/index',
        { memberId: String(memberId || '') },
        { token, pa, errorMessage: '获取翻牌配置失败' }
    );
}

async function fetchInvoiceTips({ token } = {}) {
    if (!token) return missingToken();
    const { response, text } = await withFetchTimeout(INVOICE_UPSTREAM_TIMEOUT_MS, async (signal) => {
        const res = await fetch(
            'https://pocketapi.48.cn/invoice/api/v1/invoice/tips',
            buildRuntimeFetchInit(applyPocketClientHeaders(createInvoiceHeaders()), signal ? { signal } : {})
        );
        if (isBrowserFetchRuntime() && !res.ok) {
            const httpError = new Error(`HTTP ${res.status}`);
            httpError.httpStatus = res.status;
            throw httpError;
        }
        return { response: res, text: await res.text() };
    }, '获取开票提示超时，请稍后重试');
    const data = text ? JSON.parse(text) : null;
    if (response.status === 200 && data?.status === 200) {
        return { success: true, content: data.content };
    }
    return { success: false, msg: data?.message || '获取开票提示失败' };
}

async function fetchInvoiceConfig({ token } = {}) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/invoice/api/v1/invoice/config',
        {},
        createInvoiceHeaders(token, { tokenHeader: true }),
        {
            timeoutMs: INVOICE_UPSTREAM_TIMEOUT_MS,
            timeoutMessage: '获取开票配置超时，请稍后重试'
        }
    );
    if (response.status === 200 && response.data?.status === 200) {
        return { success: true, content: response.data.content };
    }
    return apiError(response, '获取开票配置失败');
}

async function fetchInvoiceOrderList({ token, nextTime = '', yearMonth = '' } = {}) {
    if (!token) return missingToken();
    const response = await postJson(
        'https://pocketapi.48.cn/invoice/api/v1/order/list',
        {
            nextTime: String(nextTime || '0'),
            token,
            yearMonth: String(yearMonth || '')
        },
        createInvoiceHeaders(),
        {
            timeoutMs: INVOICE_UPSTREAM_TIMEOUT_MS,
            timeoutMessage: '获取可开票订单超时，请稍后重试'
        }
    );
    if (response.status === 200 && response.data?.status === 200) {
        return { success: true, content: response.data.content };
    }
    return apiError(response, '获取可开票订单失败');
}

async function applyElectronicInvoice({
    token,
    buyerType = 0,
    buyerName = '',
    buyerTaxNo = '',
    buyerAddress = '',
    buyerPhone = '',
    buyerBankName = '',
    buyerBankAccount = '',
    notifyEmail = '',
    notifyMobile = '',
    orderDataId = []
} = {}) {
    if (!token) return missingToken();

    const ids = Array.isArray(orderDataId)
        ? orderDataId.map(item => String(item || '').trim()).filter(Boolean)
        : [];
    if (!ids.length) return { success: false, msg: '请选择要开票的订单' };
    if (!String(buyerName || '').trim()) return { success: false, msg: '请填写发票抬头' };
    if (!String(notifyEmail || '').trim()) return { success: false, msg: '请填写接收邮箱' };
    if (!String(notifyMobile || '').trim()) return { success: false, msg: '请填写手机号' };

    const normalizedBuyerType = Number(buyerType) === 1 ? 1 : 0;
    if (normalizedBuyerType === 1) {
        const taxNo = String(buyerTaxNo || '').trim();
        if (!/^[A-Z0-9]{6,20}$/.test(taxNo)) {
            return { success: false, msg: '请填写正确的纳税人识别号' };
        }
        if (
            !String(buyerAddress || '').trim()
            || !String(buyerPhone || '').trim()
            || !String(buyerBankName || '').trim()
            || !String(buyerBankAccount || '').trim()
        ) {
            return { success: false, msg: '请填写完整的企业开票信息' };
        }
    }

    const requestPayload = {
        buyerType: normalizedBuyerType,
        buyerName: String(buyerName || '').trim(),
        notifyEmail: String(notifyEmail || '').trim(),
        notifyMobile: String(notifyMobile || '').trim(),
        orderDataId: ids,
        token
    };
    if (normalizedBuyerType === 1) {
        Object.assign(requestPayload, {
            buyerAddress: String(buyerAddress || '').trim(),
            buyerBankAccount: String(buyerBankAccount || '').trim(),
            buyerBankName: String(buyerBankName || '').trim(),
            buyerPhone: String(buyerPhone || '').trim(),
            buyerTaxNo: String(buyerTaxNo || '').trim()
        });
    }

    const response = await postJson(
        'https://pocketapi.48.cn/invoice/api/v1/invoice/apply/electronic',
        requestPayload,
        createInvoiceHeaders()
    );
    if (response.status === 200 && response.data?.status === 200) {
        return {
            success: true,
            content: response.data.content,
            msg: response.data.message || '提交成功'
        };
    }
    return apiError(response, '提交开票申请失败');
}

async function requestElectionVoteApi(method, path, payload = {}, body = {}, options = {}) {
    const { response, text } = await withFetchTimeout(DEFAULT_FETCH_TIMEOUT_MS, async (signal) => {
        const res = await fetch(`https://voteapi.48.cn/election-vote/api/v1${path}`, {
            method,
            headers: createElectionVoteHeaders(payload, options),
            body: method === 'GET' ? undefined : JSON.stringify(body || {}),
            ...(signal ? { signal } : {})
        });
        return { response: res, text: await res.text() };
    });
    let data = null;
    if (text) {
        try {
            data = JSON.parse(text);
        } catch (_) {
            return { success: false, msg: `计分 API 返回内容不是 JSON: ${text.replace(/\s+/g, ' ').slice(0, 120)}` };
        }
    }
    if (response.status === 200 && (data?.status === 200 || data?.success)) {
        return { success: true, content: data.content, data };
    }
    return { success: false, msg: data?.message || '计分 API 错误', data };
}

async function loginElectionVote(payload = {}) {
    const appToken = getElectionAppToken(payload);
    if (!appToken) return missingToken();
    return requestElectionVoteApi('POST', '/login/app', payload, {
        appToken,
        nickName: String(payload.nickName || payload.nickname || ''),
        avatar: String(payload.avatar || ''),
        device: String(payload.device || 'iOS;iPhone17,1;7.1.38;26042402'),
        platform: String(payload.platform || 'IOS')
    }, { auth: false, appToken: true });
}

async function fetchElectionVoteStatus(payload = {}) {
    return requestElectionVoteApi('GET', '/vote/status', payload, null, { auth: false });
}

async function fetchElectionActStatus(payload = {}) {
    return requestElectionVoteApi('GET', '/act/status', payload, null, { auth: false });
}

async function fetchElectionUserInfo(payload = {}) {
    if (!getElectionVoteToken(payload)) return missingToken();
    return requestElectionVoteApi('POST', '/userinfo/get', payload, {}, { auth: true });
}

async function fetchElectionVoteHistory(payload = {}) {
    if (!getElectionVoteToken(payload)) return missingToken();
    return requestElectionVoteApi('POST', '/vote/history/list', payload, {
        limit: Number(payload.limit) || 10,
        lastTime: Number(payload.lastTime) || 0
    }, { auth: true });
}

async function fetchElectionCodeActHistory(payload = {}) {
    if (!getElectionVoteToken(payload)) return missingToken();
    return requestElectionVoteApi('POST', '/code/act/history/list', payload, {
        limit: Number(payload.limit) || 10,
        lastTime: Number(payload.lastTime) || 0
    }, { auth: true });
}

async function fetchElectionSgBindStatus(payload = {}) {
    if (!getElectionVoteToken(payload)) return missingToken();
    return requestElectionVoteApi('POST', '/userinfo/check/bind/sg', payload, {}, { auth: true });
}

async function bindElectionSg(payload = {}) {
    if (!getElectionVoteToken(payload)) return missingToken();
    return requestElectionVoteApi('POST', '/bind/sg', payload, {
        clientId: String(payload.clientId || '20260518001'),
        platform: String(payload.platform || 'IOS'),
        code: String(payload.code || ''),
        device: String(payload.device || 'iOS;iPhone17,1;7.1.38;26042402')
    }, { auth: true, appToken: true });
}

async function fetchPageantryRareTreasures({ token, pa } = {}) {
    if (!token) return missingToken();
    return postPocketContent(
        'https://pocketapi.48.cn/ai-fairyland/api/pageantry/2026/v1/rare_treasure/list',
        {},
        { token, pa, headersFactory: createPageantryHeaders, errorMessage: '获取稀有宝物列表失败' }
    );
}

async function fetchPageantryBuyStarList({ token, pa, starId = '', starName = '' } = {}) {
    if (!token) return missingToken();
    return postPocketContent(
        'https://pocketapi.48.cn/ai-fairyland/api/pageantry/2026/v1/get/buy_star/list',
        { starId: String(starId || ''), starName: String(starName || '') },
        { token, pa, headersFactory: createPageantryHeaders, errorMessage: '获取计分成员列表失败' }
    );
}

async function fetchPageantryHonorCardInfo({ token, pa, userId, sortType = 0 } = {}) {
    if (!token) return missingToken();
    if (!userId) return { success: false, msg: '缺少用户 ID' };
    return postPocketContent(
        'https://pocketapi.48.cn/ai-fairyland/api/pageantry/2026/v1/user/honor/card/info',
        {
            sortType: Number(sortType) || 0,
            userId: String(userId)
        },
        { token, pa, headersFactory: createPocketAndroidHeaders, errorMessage: '获取荣耀卡失败', largeNumbers: true }
    );
}

async function fetchArea48Newest({ token, pa, nextId = 0 } = {}) {
    if (!token) return missingToken();
    return postPocketContent(
        'https://pocketapi.48.cn/posts/api/v1/area48/data/newest/new',
        { nextId: Number(nextId) || 0 },
        {
            token,
            pa,
            headersFactory: createArea48Headers,
            errorMessage: '获取社区动态失败',
            largeNumbers: true
        }
    );
}

async function fetchArea48Recommend({ token, pa, nextId = 0 } = {}) {
    if (!token) return missingToken();
    return postPocketContent(
        'https://pocketapi.48.cn/posts/api/v1/area48/data/recommend/new',
        { nextId: Number(nextId) || 0 },
        {
            token,
            pa,
            headersFactory: createArea48Headers,
            errorMessage: '获取社区推荐失败',
            largeNumbers: true
        }
    );
}

async function fetchArea48TopicInfo({ token, pa, topicId } = {}) {
    if (!token) return missingToken();
    if (!topicId) return { success: false, msg: '缺少话题 ID' };
    return postPocketContent(
        'https://pocketapi.48.cn/posts/api/topic/info',
        { topicId: String(topicId) },
        {
            token,
            pa,
            headersFactory: createArea48Headers,
            errorMessage: '获取话题信息失败',
            largeNumbers: true
        }
    );
}

async function fetchArea48TopicHotPosts({ token, pa, topicId } = {}) {
    if (!token) return missingToken();
    if (!topicId) return { success: false, msg: '缺少话题 ID' };
    return postPocketContent(
        'https://pocketapi.48.cn/posts/api/topic/posts/list/hot',
        { topicId: String(topicId) },
        {
            token,
            pa,
            headersFactory: createArea48Headers,
            errorMessage: '获取话题热门失败',
            largeNumbers: true
        }
    );
}

async function fetchArea48TopicNewestPosts({ token, pa, topicId, nextId = 0, limit = 20 } = {}) {
    if (!token) return missingToken();
    if (!topicId) return { success: false, msg: '缺少话题 ID' };
    return postPocketContent(
        'https://pocketapi.48.cn/posts/api/topic/posts/list/newest',
        {
            nextId: String(nextId || 0),
            topicId: String(topicId),
            limit: Number(limit) || 20
        },
        {
            token,
            pa,
            headersFactory: createArea48Headers,
            errorMessage: '获取话题最新失败',
            largeNumbers: true
        }
    );
}

async function fetchArea48Comments({ token, pa, resourceId, next = 0 } = {}) {
    if (!token) return missingToken();
    if (!resourceId) return { success: false, msg: '缺少帖子 ID' };
    return postPocketContent(
        'https://pocketapi.48.cn/comment/api/v1/comment/level1/getCommentList',
        {
            next: next ? String(next) : 0,
            resourceId: String(resourceId),
            resourceMd: 'md',
            resourceType: 1002
        },
        {
            token,
            pa,
            headersFactory: createArea48Headers,
            errorMessage: '获取评论失败',
            largeNumbers: true
        }
    );
}

async function fetchArea48PostDetails({ token, pa, postId } = {}) {
    if (!token) return missingToken();
    if (!postId) return { success: false, msg: '缺少帖子 ID' };
    return postPocketContent(
        'https://pocketapi.48.cn/posts/api/v1/posts/details',
        {
            needViewer: true,
            needComment: true,
            postId: String(postId)
        },
        {
            token,
            pa,
            headersFactory: createArea48Headers,
            errorMessage: '获取帖子详情失败',
            largeNumbers: true
        }
    );
}

async function addArea48Comment({ token, pa, resourceId, commentMsg, commentUrl = '' } = {}) {
    if (!token) return missingToken();
    if (!resourceId) return { success: false, msg: '缺少帖子 ID' };
    const normalizedMsg = String(commentMsg || '').trim();
    if (!normalizedMsg) return { success: false, msg: '请输入评论内容' };
    return postPocketContent(
        'https://pocketapi.48.cn/comment/api/v1/comment/addComment',
        {
            resourceId: String(resourceId),
            commentMsg: normalizedMsg,
            commentUrl: String(commentUrl || ''),
            resourceMd: 'md',
            resourceType: 1002
        },
        {
            token,
            pa,
            headersFactory: createArea48Headers,
            errorMessage: '发送评论失败',
            largeNumbers: true
        }
    );
}

async function deleteArea48Comment({ token, pa, resourceId } = {}) {
    if (!token) return missingToken();
    if (!resourceId) return { success: false, msg: '缺少评论 ID' };
    return postPocketContent(
        'https://pocketapi.48.cn/comment/api/v1/comment/delComment',
        {
            resourceId: String(resourceId),
            resourceMd: '',
            resourceType: 1003
        },
        {
            token,
            pa,
            headersFactory: createArea48Headers,
            errorMessage: '删除评论失败',
            largeNumbers: true
        }
    );
}

async function createArea48Post({ token, pa, title = '', content = '', topicArray = '', extInfo = '' } = {}) {
    if (!token) return missingToken();
    const normalizedContent = String(content || '').trim();
    if (!normalizedContent) return { success: false, msg: '请输入正文' };
    return postPocketContent(
        'https://pocketapi.48.cn/posts/api/v1/posts/create',
        {
            topicArray: String(topicArray || ''),
            postSource: '1',
            title: String(title || '').trim(),
            content: normalizedContent,
            extInfo: String(extInfo || '')
        },
        {
            token,
            pa,
            headersFactory: createArea48Headers,
            errorMessage: '发布动态失败',
            largeNumbers: true
        }
    );
}

async function fetchScoreOfficialBundle(payload = {}) {
    const actions = [
        ['voteStatus', () => fetchElectionVoteStatus(payload)],
        ['actStatus', () => fetchElectionActStatus(payload)],
        ['rareTreasures', () => fetchPageantryRareTreasures(payload)],
        ['buyStarList', () => fetchPageantryBuyStarList(payload)]
    ];
    if (getElectionVoteToken(payload)) {
        actions.push(
            ['userInfo', () => fetchElectionUserInfo(payload)],
            ['sgBindStatus', () => fetchElectionSgBindStatus(payload)],
            ['voteHistory', () => fetchElectionVoteHistory(payload)],
            ['codeActHistory', () => fetchElectionCodeActHistory(payload)]
        );
    }
    const content = {};
    await Promise.all(actions.map(async ([key, fn]) => {
        try {
            content[key] = await fn();
        } catch (error) {
            content[key] = { success: false, msg: error.message || '计分 API 错误' };
        }
    }));
    return { success: true, content };
}

async function runScoreOfficialAction(payload = {}) {
    const action = String(payload.action || payload.type || '').trim();
    const actionPayload = payload.payload && typeof payload.payload === 'object'
        ? { ...payload, ...payload.payload }
        : payload;
    const handlers = {
        'vote-login': loginElectionVote,
        'vote-status': fetchElectionVoteStatus,
        'act-status': fetchElectionActStatus,
        userinfo: fetchElectionUserInfo,
        'vote-history': fetchElectionVoteHistory,
        'code-act-history': fetchElectionCodeActHistory,
        'check-sg-bind': fetchElectionSgBindStatus,
        'bind-sg': bindElectionSg,
        'rare-treasure-list': fetchPageantryRareTreasures,
        'buy-star-list': fetchPageantryBuyStarList,
        bundle: fetchScoreOfficialBundle
    };
    const handler = handlers[action];
    if (!handler) return { success: false, msg: `未知计分动作: ${action || '-'}` };
    return handler(actionPayload);
}

const pocketMethods = Object.freeze({
    ...createNetfaceMethods({ postJson, createHeaders: (token, pa) => applyPocketClientHeaders(createPocketAndroidHeaders(token, pa)), apiError, onDiagnostic: details => runtimeHooks.netfaceDiagnostic?.(details) }),
    loginSendSms,
    loginByCode,
    registerByCode,
    loginByPassword,
    loginByThirdParty,
    loginCheckToken,
    loginCreateQr,
    loginPollQr,
    loginCancelQr,
    loginQrStatus,
    checkIn,
    switchBigSmall,
    fetchRoomMessages,
    fetchRoomReadingAccess,
    verifyRoomReadingAnswer,
    fetchRoomEssenceMessages,
    fetchPrivateMessageList,
    fetchPrivateMessageInfo,
    deletePrivateMessage,
    sendPrivateMessageReply,
    fetchFlipList,
    fetchRoomFlipUser,
    fetchStarArchives,
    fetchStarHistory,
    fetchOpenLive,
    fetchOpenLiveOne,
    fetchOpenLivePublicList,
    fetchSeinePerformanceList,
    fetchMeet48LiveList,
    fetchMeet48LiveOne,
    fetchOpenLiveParticipants,
    fetchFlipPrices,
    sendFlipQuestion,
    operateFlipQuestion,
    fetchMemberPhotos,
    fetchUserMoney,
    fetchInvoiceTips,
    fetchInvoiceConfig,
    fetchInvoiceOrderList,
    applyElectronicInvoice,
    fetchCheckinToday,
    fetchUnreadMessageCount,
    editUserInfo,
    uploadUserAvatar,
    uploadPrivateMessageImage,
    fetchUserRenameCount,
    fetchUserPictureFrames,
    fetchClientGroupTeamStarUpdate,
    fetchStarServerMap,
    fetchMediaCollectionTotalCount,
    sendLiveGift,
    fetchGiftList,
    getNimLoginInfo,
    fetchRoomAlbum,
    fetchRoomRadio,
    fetchSeineServerDetail,
    fetchLiveRank,
    fetchFriendsIds,
    fetchTeamFollowState,
    fetchLastMessages,
    followMember,
    unfollowMember,
    fetchLiveList,
    fetchLiveOne,
    fetchLiveResult,
    fetchTripList,
    fetchAlbumList,
    fetchMeleeWeekRank,
    fetchMeleeRankPage,
    fetchMeleeYearRankPage,
    fetchPersonMeleeRankPage,
    fetchPostImageList,
    fetchPostVideoList,
    fetchPostTimelineHome,
    fetchPostTimelineHomeNew,
    fetchChatroomHomeownerMessages,
    fetchMemberWeiboMessages,
    fetchMemberDynamicMessages,
    fetchConversationPage,
    fetchUserHomeInfo,
    fetchFlipCustomIndexV1,
    fetchArea48Newest,
    fetchArea48Recommend,
    fetchArea48TopicInfo,
    fetchArea48TopicHotPosts,
    fetchArea48TopicNewestPosts,
    fetchArea48Comments,
    fetchArea48PostDetails,
    addArea48Comment,
    deleteArea48Comment,
    createArea48Post,
    fetchPocketMaskWords,
    loginElectionVote,
    fetchElectionVoteStatus,
    fetchElectionActStatus,
    fetchElectionUserInfo,
    fetchElectionVoteHistory,
    fetchElectionCodeActHistory,
    fetchElectionSgBindStatus,
    bindElectionSg,
    fetchPageantryRareTreasures,
    fetchPageantryBuyStarList,
    fetchPageantryHonorCardInfo,
    fetchScoreOfficialBundle,
    runScoreOfficialAction
});

export const pocketChannelMethods = POCKET_CHANNEL_METHODS;

export const pocketChannels = Object.freeze(Object.fromEntries(
    Object.entries(pocketChannelMethods).map(([channel, method]) => [channel, pocketMethods[method]])
));

export function hasPocketChannel(channel) {
    return Object.prototype.hasOwnProperty.call(pocketChannels, channel);
}

export async function invokePocketChannel(channel, payload = {}, env = {}) {
    const handler = pocketChannels[channel];
    if (!handler) {
        throw new Error(`不支持的 Pocket 通道: ${channel || '-'}`);
    }
    return withPocketClient(payload, () => handler(payload || {}, env || {}));
}
