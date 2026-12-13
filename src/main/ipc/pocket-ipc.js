const { ipcMain, BrowserWindow, app } = require('electron');
const { handleDesktop } = require('./desktop-sender');
const pocketService = require('../services/pocket-service');
const memberRoomService = require('../services/member-room-service');
const settingsService = require('../services/settings-service');
const { runLiveReadRequest } = require('../services/live-read-request');
const { withDesktopLiveRoom } = require('../services/live-room-routing');
const { POCKET_CHANNEL_METHODS } = require('../../common/pocket-channel-config');
const { createPocketSocialLoginService } = require('../services/pocket-social-login-service');
const { getMainWindow } = require('../window');
const { traceNetfaceRequest } = require('../services/netface-log');

const YAYA_API_PROXY_SETTING_KEY = 'useYayaApiProxy';
const DEFAULT_YAYA_API_BASE = 'https://api.gnz.hk';
const YAYA_API_RETRY_DELAYS_MS = [350, 900];
const YAYA_API_PROXY_TIMEOUT_MS = 25_000;
const MEET48_CHANNELS = new Set([
    'fetch-meet48-live-list',
    'fetch-meet48-live-one'
]);
const NON_IDEMPOTENT_PROXY_CHANNELS = new Set([
    'delete-private-message',
    'send-private-message-reply',
    'send-live-gift',
    'send-flip-question',
    'operate-flip-question',
    'reserve-netface',
    'cancel-netface',
    'join-netface',
    'quit-netface',
    'activate-netface-key',
    'add-area48-comment',
    'delete-area48-comment',
    'create-area48-post',
    'apply-electronic-invoice',
    'pocket-checkin',
    'edit-user-info',
    'upload-user-avatar',
    'upload-private-message-image',
    'follow-member',
    'unfollow-member',
    'login-send-sms',
    'register-by-code',
    'score-bind-sg',
    'score-official-action'
]);

function readYayaApiProxySettings(settings) {
    return {
        enabled: settings[YAYA_API_PROXY_SETTING_KEY] === true,
        baseUrl: String(settings.yayaApiProxyBaseUrl || DEFAULT_YAYA_API_BASE).trim() || DEFAULT_YAYA_API_BASE
    };
}

function withLocalMeet48Auth(channel, payload, settings) {
    if (!MEET48_CHANNELS.has(channel) || !payload || typeof payload !== 'object' || Array.isArray(payload) || payload.meet48Auth) {
        return payload;
    }

    const meet48Auth = settings.meet48Auth || {};
    const hasAuth = meet48Auth.token || meet48Auth.cookie || meet48Auth.deviceId;
    if (!hasAuth) return payload;

    return {
        ...payload,
        meet48Auth: {
            token: String(meet48Auth.token || ''),
            cookie: String(meet48Auth.cookie || ''),
            deviceId: String(meet48Auth.deviceId || '')
        }
    };
}

function getYayaApiProxyUrl(baseUrl) {
    return new URL('/api/ipc', baseUrl).toString();
}

function getYayaPocketApiProxyUrl(baseUrl) {
    return new URL('/api/pocket', baseUrl).toString();
}

function waitForRetry(delayMs) {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function isTransientYayaApiFailure(response, text, data, parseFailed) {
    const message = String(data?.msg || data?.message || '');
    const combined = `${String(text || '')}\n${message}`;
    return parseFailed
        || /^\s*</.test(text || '')
        || /<!doctype|unexpected token\s+['"]?<|not valid json|cloudflare|浏览器校验|返回了?网页内容/i.test(combined)
        || response.status === 429
        || response.status >= 500;
}

async function fetchYayaApiJson(url, options, retryDelays = YAYA_API_RETRY_DELAYS_MS) {
    let lastNetworkError = null;

    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
        let response;
        let text;
        const controller = !options?.signal && typeof AbortController === 'function' ? new AbortController() : null;
        const timeoutId = controller && typeof setTimeout === 'function'
            ? setTimeout(() => controller.abort(), YAYA_API_PROXY_TIMEOUT_MS)
            : null;
        timeoutId?.unref?.();
        try {
            response = await fetch(url, controller ? { ...options, signal: controller.signal } : options);
        } catch (error) {
            if (timeoutId && typeof clearTimeout === 'function') clearTimeout(timeoutId);
            const requestError = controller?.signal?.aborted
                ? new Error('Yaya API 代理请求超时，请稍后重试', { cause: error })
                : error;
            lastNetworkError = requestError;
            if (attempt < retryDelays.length) {
                await waitForRetry(retryDelays[attempt]);
                continue;
            }
            throw requestError;
        }
        try {
            text = await response.text();
        } catch (error) {
            throw controller?.signal?.aborted
                ? new Error('Yaya API 代理请求超时，请稍后重试', { cause: error })
                : error;
        } finally {
            if (timeoutId && typeof clearTimeout === 'function') clearTimeout(timeoutId);
        }

        let data = null;
        let parseFailed = false;
        try {
            data = text ? JSON.parse(text) : null;
        } catch (error) {
            parseFailed = true;
        }

        const transientFailure = isTransientYayaApiFailure(response, text, data, parseFailed);
        if (transientFailure && attempt < retryDelays.length) {
            await waitForRetry(retryDelays[attempt]);
            continue;
        }

        return { response, text, data, parseFailed, transientFailure };
    }

    throw lastNetworkError || new Error('Yaya API 代理请求失败');
}

async function invokeYayaApiProxy(channel, payload, baseUrl, settings) {
    const deletingPrivateMessage = channel === 'delete-private-message';
    const requestPayload = withLocalMeet48Auth(channel, payload, settings);
    const result = await fetchYayaApiJson(getYayaApiProxyUrl(baseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel, payload: requestPayload || {} })
    }, NON_IDEMPOTENT_PROXY_CHANNELS.has(channel) ? [] : YAYA_API_RETRY_DELAYS_MS);
    const { response, text, data, parseFailed, transientFailure } = result;

    if (deletingPrivateMessage) {
        if (transientFailure || typeof data?.success !== 'boolean'
            || (data.success && (!response.ok || data.data?.status == null))) {
            return { success: false, uncertain: true };
        }
        if (data.success && data.data.status !== 200) {
            return { success: false, msg: data.data.message || '删除私信失败' };
        }
    }

    if (parseFailed) {
        return {
            success: false,
            msg: /^\s*</.test(text || '')
                ? 'Yaya API 代理返回了网页内容，请稍后重试。'
                : 'Yaya API 代理返回内容不是 JSON'
        };
    }

    if (transientFailure) {
        return { success: false, msg: 'Yaya API 代理暂时不可用，请稍后重试。' };
    }

    if (!response.ok) {
        return data || { success: false, msg: `Yaya API 代理请求失败: ${response.status}` };
    }

    return data || { success: false, msg: 'Yaya API 代理返回为空' };
}

async function invokeYayaPocketApiProxy(payload, baseUrl) {
    const result = await fetchYayaApiJson(getYayaPocketApiProxyUrl(baseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            path: payload?.path,
            postData: payload?.postData || {},
            clientProfile: payload?.clientProfile,
            deviceId: payload?.deviceId
        })
    });
    const { response, text, data, parseFailed, transientFailure } = result;

    if (parseFailed) {
        return {
            status: 500,
            content: {},
            message: /^\s*</.test(text || '')
                ? 'Yaya API 代理返回了网页内容，请稍后重试。'
                : 'Yaya API 代理返回内容不是 JSON'
        };
    }

    if (transientFailure) {
        return {
            status: 503,
            content: {},
            message: 'Yaya API 代理暂时不可用，请稍后重试。'
        };
    }

    if (!response.ok) {
        return data || {
            status: response.status,
            content: {},
            message: `Yaya API 代理请求失败: ${response.status}`
        };
    }

    return data || { status: 500, content: {}, message: 'Yaya API 代理返回为空' };
}

async function handlePocketRequest(channel, payload, settings) {
    const invokeLocal = () => pocketService.invoke(channel, payload, settings);
    if (channel === 'fetch-room-reading-access' || channel === 'verify-room-reading-answer') return invokeLocal();
    if (channel === 'send-live-gift' || channel === 'register-by-code' || channel === 'login-by-password' || channel === 'login-by-thirdparty' || channel.includes('netface')) return invokeLocal();
    const proxySettings = readYayaApiProxySettings(settings);
    if (proxySettings.enabled) {
        try {
            const proxyResult = await invokeYayaApiProxy(channel, payload, proxySettings.baseUrl, settings);
            const proxyMessage = String(proxyResult?.msg || proxyResult?.message || '');
            if (!proxyResult?.success && proxyMessage.includes(`网页版暂不支持: ${channel}`)) {
                return invokeLocal();
            }
            return proxyResult;
        } catch (error) {
            if (channel === 'delete-private-message') return { success: false, uncertain: true };
            return {
                success: false,
                msg: `Yaya API 代理请求失败：${error.message || error}`
            };
        }
    }

    return invokeLocal();
}

async function handlePocketApiPathRequest(payload, settings) {
    const proxySettings = readYayaApiProxySettings(settings);
    if (proxySettings.enabled) {
        try {
            return await runLiveReadRequest(payload?.path, payload?.postData, () => invokeYayaPocketApiProxy(payload, proxySettings.baseUrl));
        } catch (error) {
            return {
                status: 500,
                content: {},
                message: `Yaya API 代理请求失败：${error.message || error}`
            };
        }
    }

    return pocketService.fetchPocketApiPath(payload);
}

function withDefaultClientIdentity(payload, settings) {
    const nextPayload = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? { ...payload }
        : {};
    if (nextPayload.clientProfile == null) nextPayload.clientProfile = settings.p48ClientProfile ?? '';
    const existingDeviceId = nextPayload.deviceId ?? settings.p48ClientDeviceId;
    if (typeof existingDeviceId === 'string' && /^[a-f0-9]{16}$/.test(existingDeviceId)) {
        nextPayload.deviceId = existingDeviceId;
    } else if (typeof settingsService.getOrCreateClientDeviceId === 'function') {
        nextPayload.deviceId = settingsService.getOrCreateClientDeviceId(settings);
    }
    return nextPayload;
}

function registerPocketIpc() {
    const socialLogin = createPocketSocialLoginService({ BrowserWindow, invokePocket: (channel, payload) => pocketService.invoke(channel, payload) });
    const isMainPage = event => event.sender === getMainWindow()?.webContents;
    handleDesktop(ipcMain, 'pocket-social-login-start', (event, payload) => isMainPage(event)
        ? socialLogin.start(event.sender, withDefaultClientIdentity(payload, settingsService.readSettings?.() || {}))
        : { success: false, msg: '请从账号设置发起登录' });
    handleDesktop(ipcMain, 'pocket-social-login-cancel', (event, payload) => isMainPage(event)
        ? socialLogin.cancel(event.sender, payload?.attemptId) : { success: false });
    app.on('before-quit', socialLogin.closeAll);
    let schedule;
    handleDesktop(ipcMain, 'room-schedule', async (event, payload) => {
        if (!isMainPage(event)) return { error: '请在主窗口设置定时发送' };
        try {
            schedule ??= require('../services/room-schedule').desktopRoomSchedule({
                settings: settingsService, room: memberRoomService, directory: app.getPath('userData'),
                changed() {
                    const main = getMainWindow();
                    if (main && !main.isDestroyed()) main.webContents.send('room-schedule-changed');
                }
            });
            return await schedule.command(payload);
        } catch (error) {
            return { error: error?.code || error instanceof SyntaxError ? '无法读写本地任务' : error.message };
        }
    });
    app.on('before-quit', () => schedule?.close());
    const handle = (channel) => {
        handleDesktop(ipcMain, channel, async (event, payload) => {
            const settings = settingsService.readSettings?.() || {};
            const requestPayload = withDefaultClientIdentity(payload, settings);
            const action = () => handlePocketRequest(channel, requestPayload, settings);
            if (channel === 'fetch-room-reading-access') {
                return memberRoomService.observeRoomInfo(event.sender, requestPayload, action);
            }
            if (schedule && channel === 'unfollow-member' && Number(requestPayload.toType ?? 1) === 1) {
                const member = requestPayload.toSourceId ?? requestPayload.sourceId ?? requestPayload.memberId;
                return schedule.unfollow(requestPayload.token, String(member), action);
            }
            const result = channel.includes('netface') ? await traceNetfaceRequest(channel, requestPayload, action, {
                boundary: 'ipc', ticketId: requestPayload?.ticketId, eventId: requestPayload?.eventId, senderId: event.sender?.id,
                route: 'direct'
            }) : await action();
            if (schedule && channel === 'fetch-friends-ids' && result?.status === 200 && result.success !== false
                && Array.isArray(result.content?.data)) {
                schedule.reconcile(requestPayload.token, new Set(result.content.data.map(String)));
            }
            return channel === 'fetch-live-one' ? withDesktopLiveRoom(result) : result;
        });
    };

    handleDesktop(ipcMain, 'fetch-pocket-api', (_event, payload) => {
        const settings = settingsService.readSettings?.() || {};
        return handlePocketApiPathRequest(withDefaultClientIdentity(payload, settings), settings);
    });
    Object.keys(POCKET_CHANNEL_METHODS).forEach(handle);
}

module.exports = {
    registerPocketIpc
};
