function safeFileName(value, fallback = '未命名成员') {
    return String(value || fallback).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
        .trim().replace(/[. ]+$/, '') || fallback;
}

module.exports = { safeFileName };
