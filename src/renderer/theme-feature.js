(function () {
    window.YayaRendererFeatures = window.YayaRendererFeatures || {};

    window.YayaRendererFeatures.createThemeFeature = function createThemeFeature() {
        function readThemeSetting() {
            const sharedTheme = window.YayaWebTheme?.read();
            if (sharedTheme) return sharedTheme;
            if (typeof window.readStoredStringSetting === 'function') {
                return window.readStoredStringSetting('theme', window.YayaWebTheme?.system() || 'light');
            }
            const settingsApi = window.desktop && window.desktop.appSettings ? window.desktop.appSettings : null;
            if (settingsApi && typeof settingsApi.getSettingValueSync === 'function') {
                return String(settingsApi.getSettingValueSync('theme', 'light') || 'light');
            }
            return localStorage.getItem('theme') || 'light';
        }

        function writeThemeSetting(value) {
            if (typeof window.writeStoredStringSetting === 'function') {
                return window.writeStoredStringSetting('theme', value);
            }
            localStorage.setItem('theme', value);
            return value;
        }

        function applyCustomBackground(bgData) {
            if (typeof window.__applyYayaCustomBackground === 'function') {
                window.__applyYayaCustomBackground(bgData || '');
            }

            document.body.style.backgroundImage = '';
        }

        function applyTheme(theme) {
            document.documentElement.setAttribute('data-theme', theme);
            if (typeof window.__applyYayaThemeBootStyle === 'function') {
                window.__applyYayaThemeBootStyle(theme);
            }
            updateThemeBtn(theme);
        }

        function initTheme() {
            applyTheme(readThemeSetting());
            const settingsApi = window.desktop && window.desktop.appSettings ? window.desktop.appSettings : null;
            const savedBg = settingsApi && typeof settingsApi.getBackgroundUrlSync === 'function'
                ? settingsApi.getBackgroundUrlSync()
                : localStorage.getItem('custom_bg_data');
            applyCustomBackground(savedBg || '');
        }

        function toggleTheme() {
            const current = document.documentElement.getAttribute('data-theme');
            const next = current === 'dark' ? 'light' : 'dark';
            writeThemeSetting(next);
            window.YayaWebTheme?.write(next);
            applyTheme(next);
        }

        if (window.desktop && window.desktop.platform !== 'web') {
            window.desktop.ipcRenderer?.on('desktop-theme-changed', (_event, theme) => {
                if (theme === 'dark' || theme === 'light') applyTheme(theme);
            });
            if (window.desktop.isRoomWindow) applyTheme(readThemeSetting());
        }

        function updateThemeBtn(theme) {
            const compactLabel = theme === 'dark' ? '🌙 深色模式' : '🌞 浅色模式';
            const settingsLabel = theme === 'dark' ? '深色模式' : '浅色模式';
            document.querySelectorAll('[data-theme-toggle-label]').forEach(buttonEl => {
                const variant = buttonEl.getAttribute('data-theme-toggle-label');
                buttonEl.textContent = variant === 'settings' ? settingsLabel : compactLabel;
            });
        }

        return {
            applyCustomBackground,
            initTheme,
            toggleTheme,
            updateThemeBtn
        };
    };
})();
