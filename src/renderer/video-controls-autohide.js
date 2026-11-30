(function () {
    const HIDE_DELAY = 2000;
    const nativeTimers = new WeakMap();
    let pressedVideo = null;
    let keyboardActivity = false;

    window.YayaRendererFeatures ||= {};
    window.YayaRendererFeatures.installArtPlayerControlAutoHide = function (art) {
        const { $player, $bottom } = art.template;
        let timer;
        const canHide = () => art.isReady && !art.setting.show;
        const scheduleHide = () => {
            clearTimeout(timer);
            if (!art.controls.show || !canHide()) return;
            timer = setTimeout(() => {
                if (canHide() && !$bottom.querySelector(':focus-visible, input:focus, .art-progress:active, .art-volume-slider:active')) {
                    art.controls.show = false;
                }
            }, HIDE_DELAY);
        };
        $player.classList.add('desktop-artplayer-auto-hide');
        art.on('control', scheduleHide);
        art.on('setting', scheduleHide);
        art.on('ready', scheduleHide);
        art.on('video:playing', scheduleHide);
        art.on('document:mouseup', scheduleHide);
        art.on('hover', hovered => {
            if (hovered && !art.controls.show) art.controls.show = true;
        });
        art.proxy($bottom, 'focusin', event => {
            if (event.target.matches(':focus-visible, input')) art.controls.show = true;
        });
        art.proxy($bottom, 'focusout', scheduleHide);
        art.once('destroy', () => clearTimeout(timer));
        scheduleHide();
    };

    function showNativeControls(video) {
        clearTimeout(nativeTimers.get(video));
        video.classList.remove('desktop-native-controls-hidden');
        if (!video.controls || !video.readyState) return;
        nativeTimers.set(video, setTimeout(() => {
            if (video.isConnected && video.controls && video !== pressedVideo
                && !(keyboardActivity && document.activeElement === video)) {
                video.classList.add('desktop-native-controls-hidden');
            }
        }, HIDE_DELAY));
    }

    function onNativeVideoActivity(event) {
        if (event.type === 'pointerdown') keyboardActivity = false;
        if (event.type === 'keydown') keyboardActivity = true;
        const video = event.target;
        if (!(video instanceof HTMLVideoElement) || !video.controls) return;
        if (event.type === 'focusout' && video.classList.contains('desktop-native-controls-hidden')) return;
        if (event.type === 'pointerdown') pressedVideo = video;
        showNativeControls(video);
    }

    for (const type of ['loadstart', 'loadedmetadata', 'play', 'pause', 'ended', 'pointermove',
        'pointerdown', 'keydown', 'focusin', 'focusout', 'fullscreenchange']) {
        document.addEventListener(type, onNativeVideoActivity, { capture: true, passive: true });
    }

    function releaseNativeVideo() {
        if (!pressedVideo) return;
        const video = pressedVideo;
        pressedVideo = null;
        showNativeControls(video);
    }

    for (const type of ['pointerup', 'pointercancel']) {
        document.addEventListener(type, releaseNativeVideo, { capture: true, passive: true });
    }
    window.addEventListener('blur', releaseNativeVideo);
})();
