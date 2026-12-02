const fs = require('fs');
const path = require('path');

function copyLinuxIcon(projectDir, appOutDir) {
    const sourcePath = path.join(projectDir, 'icon.png');
    const targetPath = path.join(appOutDir, 'icon.png');
    if (!fs.existsSync(sourcePath)) {
        throw new Error(`Linux icon not found: ${sourcePath}`);
    }
    fs.copyFileSync(sourcePath, targetPath);
    fs.chmodSync(targetPath, 0o644);
    console.log(`[afterPack] Copied Linux icon: ${targetPath}`);
}

const ARCH_NAMES = {
    0: 'ia32',
    1: 'x64',
    2: 'armv7l',
    3: 'arm64',
    4: 'universal'
};

function resolveTargetArch(rawArch) {
    if (typeof rawArch === 'string' && rawArch.trim()) return rawArch.trim().toLowerCase();
    if (Object.hasOwn(ARCH_NAMES, rawArch)) return ARCH_NAMES[rawArch];
    return process.arch;
}

function pruneZegoExpressBinaries(resourcesDir, platform, arch = process.arch) {
    const zegoDir = path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', 'zego-express-engine-electron');
    if (!fs.existsSync(zegoDir)) return { removed: [] };

    const removed = [];
    const removeDir = (relativePath) => {
        const target = path.join(zegoDir, relativePath);
        if (!fs.existsSync(target)) return;
        fs.rmSync(target, { recursive: true, force: true });
        removed.push(relativePath);
    };

    if (platform === 'win32') {
        removeDir('mac');
        if (arch === 'x64') removeDir(path.join('win', 'x86'));
        else if (arch === 'ia32') removeDir(path.join('win', 'x64'));
    } else if (platform === 'darwin') {
        removeDir('win');
    } else if (platform === 'linux') {
        removeDir('mac');
        removeDir('win');
    }

    if (removed.length) {
        console.log(`[afterPack] Pruned unused Zego binaries (${platform}/${arch}): ${removed.join(', ')}`);
    }
    return { removed };
}

exports.default = async function copyFfmpeg(context) {
    const platform = context.electronPlatformName || process.platform;
    const arch = resolveTargetArch(context.arch);
    const ffmpegName = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    const projectDir = context.appDir || context.packager?.projectDir || process.cwd();
    const sourcePath = path.join(projectDir, 'node_modules', 'ffmpeg-static', ffmpegName);

    if (!fs.existsSync(sourcePath)) {
        throw new Error(`FFmpeg binary not found for platform ${platform}: ${sourcePath}`);
    }

    let resourcesDir;

    if (platform === 'darwin') {
        const productFilename = context.packager?.appInfo?.productFilename;
        if (!productFilename) {
            throw new Error('Unable to determine the macOS app bundle name');
        }

        resourcesDir = path.join(
            context.appOutDir,
            `${productFilename}.app`,
            'Contents',
            'Resources'
        );
    } else {
        resourcesDir = path.join(context.appOutDir, 'resources');
    }

    if (!fs.existsSync(resourcesDir)) {
        throw new Error(`Application resources directory not found: ${resourcesDir}`);
    }

    const targetPath = path.join(resourcesDir, ffmpegName);
    fs.copyFileSync(sourcePath, targetPath);

    if (platform !== 'win32') {
        fs.chmodSync(targetPath, 0o755);
    }

    if (!fs.existsSync(targetPath)) {
        throw new Error(`Failed to copy FFmpeg to application resources: ${targetPath}`);
    }

    console.log(`[afterPack] Copied ffmpeg into application resources: ${targetPath}`);

    if (platform === 'linux') {
        copyLinuxIcon(projectDir, context.appOutDir);
    }

    pruneZegoExpressBinaries(resourcesDir, platform, arch);
};

exports.pruneZegoExpressBinaries = pruneZegoExpressBinaries;
exports.resolveTargetArch = resolveTargetArch;
