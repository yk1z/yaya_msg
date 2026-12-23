'use strict';
const { handleDesktop } = require('./desktop-sender');

const { ipcMain } = require('electron');
const memberRoomService = require('../services/member-room-service');
const memberRoomGiftService = require('../services/member-room-gift-service');
const roomNotificationService = require('../services/room-notification-service');
const accountImService = require('../services/account-im-service');
const roomVoiceService = require('../services/room-voice-service');
const liveStartService = require('../services/live-start-service');

function registerMemberRoomIpc() {
    accountImService.initialize();
    handleDesktop(ipcMain, 'connect-account-im', event => accountImService.connect(event.sender));
    handleDesktop(ipcMain, 'configure-live-start', (event, payload) => liveStartService.configure(event.sender, payload));
    handleDesktop(ipcMain, 'disconnect-live-start', (event, payload = {}) => ({
        success: true, disconnected: liveStartService.stop(event.sender.id, payload.requestId)
    }));
    handleDesktop(ipcMain, 'configure-room-voice', (event, payload) => roomVoiceService.configure(event.sender, payload));
    handleDesktop(ipcMain, 'disconnect-room-voice', (event, payload = {}) => ({
        success: true, disconnected: roomVoiceService.stop(event.sender.id, payload.requestId)
    }));
    handleDesktop(ipcMain, 'configure-room-notifications', (event, payload) => roomNotificationService.configure(event.sender, payload));
    handleDesktop(ipcMain, 'disconnect-room-notifications', (event, payload = {}) => ({
        success: true, disconnected: roomNotificationService.stop(event.sender.id, payload.requestId)
    }));
    handleDesktop(ipcMain, 'fetch-member-room-gifts', (_event, payload) => memberRoomGiftService.fetchMemberRoomGifts(payload));
    handleDesktop(ipcMain, 'send-member-room-gift', (event, payload) => memberRoomGiftService.sendMemberRoomGift(event.sender.id, payload));
    handleDesktop(ipcMain, 'connect-member-room', (event, payload) => (
        memberRoomService.connectMemberRoom(event.sender, payload)
    ));
    handleDesktop(ipcMain, 'fetch-room-history-fallback', (event, payload) => (
        memberRoomService.fetchRoomHistoryFallback(event.sender, payload)
    ));
    handleDesktop(ipcMain, 'read-member-room-history', (event, payload) => (
        memberRoomService.readMemberRoomHistory(event.sender, payload)
    ));
    handleDesktop(ipcMain, 'disconnect-member-room', (event, payload = {}) => ({
        success: true,
        disconnected: memberRoomService.disconnectMemberRoom(event.sender.id, payload.connectionId)
    }));
    handleDesktop(ipcMain, 'send-member-room-message', async (event, payload) => {
        try {
            return await memberRoomService.sendMemberRoomMessage(event.sender.id, payload);
        } catch (error) {
            if (!Number.isInteger(error?.code)) throw error;
            return { success: false, code: error.code, msg: error.message };
        }
    });
    handleDesktop(ipcMain, 'delete-member-room-message', (event, payload) => (
        memberRoomService.deleteMemberRoomMessage(event.sender.id, payload)
    ));
}

module.exports = {
    registerMemberRoomIpc
};
