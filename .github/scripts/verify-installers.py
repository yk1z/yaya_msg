"""Check native release artifacts before uploading them; never install or launch the app."""

import argparse
import configparser
import json
import os
import plistlib
import shlex
import subprocess
import tempfile
from pathlib import Path


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def only(paths, description):
    paths = list(paths)
    require(len(paths) == 1, f"Expected one {description}, found: {paths}")
    return paths[0]


def executable(path):
    require(path.is_file() and path.stat().st_size > 0, f"Missing binary: {path}")
    require(path.stat().st_mode & 0o111, f"Binary is not executable: {path}")


def check_worker(application, resources):
    environment = dict(os.environ, ELECTRON_RUN_AS_NODE="1")
    completed = subprocess.run([
        str(application.resolve()), str(Path(__file__).with_name("verify-message-worker.cjs").resolve()),
        str((resources / "app.asar").resolve())
    ], env=environment, capture_output=True, text=True, encoding="utf-8", timeout=45)
    require(completed.returncode == 0, f"Packaged worker failed: {completed.stderr or completed.stdout}")
    require("Verified packaged background worker:" in completed.stdout, "Packaged worker did not complete its checks")
    print(completed.stdout.strip())


def check_windows(dist, package):
    installer = only(dist.glob("*-win.exe"), "Windows installer")
    for binary in (installer, dist / "win-unpacked/resources/ffmpeg.exe"):
        with binary.open("rb") as handle:
            require(handle.read(2) == b"MZ", f"Not a Windows executable: {binary}")
    print(f"Verified Windows installer and bundled FFmpeg: {installer.name}")
    check_worker(dist / "win-unpacked" / (package["build"]["executableName"] + ".exe"), dist / "win-unpacked/resources")


def check_macos(dist, arch):
    artifact_arch = {"x64": "amd64", "arm64": "arm64"}[arch]
    installer = only(dist.glob(f"yaya_msg-v*-mac-{artifact_arch}.dmg"), "macOS installer")
    with tempfile.TemporaryDirectory(prefix="yaya-dmg-") as temporary:
        mount = Path(temporary) / "mounted"
        mount.mkdir()
        subprocess.run([
            "hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", str(mount), str(installer.resolve())
        ], check=True)
        try:
            app = only(mount.glob("*.app"), "application in DMG")
            with (app / "Contents/Info.plist").open("rb") as handle:
                info = plistlib.load(handle)
            schemes = {
                scheme for item in info.get("CFBundleURLTypes", [])
                for scheme in item.get("CFBundleURLSchemes", [])
            }
            require("yayamsg" in schemes, "Missing macOS yayamsg protocol declaration")
            ffmpeg = app / "Contents/Resources/ffmpeg"
            executable(ffmpeg)
            executable_file = app / "Contents/MacOS" / info["CFBundleExecutable"]
            rtc = app / "Contents/Resources/app.asar.unpacked/node_modules/zego-express-engine-electron/mac"
            for binary in (ffmpeg, executable_file, rtc / "ZegoExpressNodeNative.node", rtc / "libZegoExpressEngine.dylib"):
                subprocess.run([
                    "lipo", str(binary), "-verify_arch", "x86_64" if arch == "x64" else "arm64"
                ], check=True)
            print(f"Verified DMG, application/FFmpeg architecture and yayamsg protocol: {installer.name}")
            check_worker(executable_file, app / "Contents/Resources")
        finally:
            subprocess.run(["hdiutil", "detach", str(mount)], check=True)


def check_elf(path, arch):
    executable(path)
    with path.open("rb") as handle:
        header = handle.read(20)
    require(len(header) == 20 and header[:4] == b"\x7fELF", f"Not an ELF binary: {path}")
    byteorder = "little" if header[5] == 1 else "big"
    machine = int.from_bytes(header[18:20], byteorder)
    require(machine == {"x64": 62, "arm64": 183}[arch], f"Incorrect binary architecture: {path}")


def check_linux_desktop(desktop, package):
    entry = configparser.ConfigParser(interpolation=None)
    require(entry.read(desktop, encoding="utf-8"), f"Missing Linux desktop entry: {desktop}")
    entry = entry["Desktop Entry"]
    require("x-scheme-handler/yayamsg" in entry.get("MimeType", "").split(";"), "Missing Linux yayamsg handler")
    require(entry.get("StartupWMClass") == package["desktopName"].removesuffix(".desktop"), "Desktop identity mismatch")
    command = shlex.split(entry["Exec"])
    require("%U" in command, "Desktop launcher does not forward deep links")
    return command[0], entry["Icon"]


def check_linux_installed_layout(root, arch, package):
    desktop = root / "usr/share/applications" / package["desktopName"]
    launcher, icon_name = check_linux_desktop(desktop, package)
    binary = root / launcher.lstrip("/")
    resources = binary.parent / "resources"
    check_elf(binary, arch)
    check_elf(resources / "ffmpeg", arch)
    require(any(root.glob(f"usr/share/icons/hicolor/*/apps/{icon_name}.png")), "Missing installed Linux icon")
    return binary, resources


def check_linux_deb(dist, arch, package):
    installer = only(dist.glob("*.deb"), "Linux DEB installer")
    actual_arch = subprocess.check_output([
        "dpkg-deb", "--field", str(installer), "Architecture"
    ], text=True).strip()
    require(actual_arch == {"x64": "amd64", "arm64": "arm64"}[arch], "Incorrect DEB architecture")
    with tempfile.TemporaryDirectory(prefix="yaya-deb-") as temporary:
        root = Path(temporary)
        subprocess.run(["dpkg-deb", "--extract", str(installer), str(root)], check=True)
        check_worker(*check_linux_installed_layout(root, arch, package))
        print(f"Verified DEB, FFmpeg, desktop launcher, icon and yayamsg protocol: {installer.name}")


def check_linux_rpm(dist, arch, package):
    installer = only(dist.glob("*.rpm"), "Linux RPM installer")
    actual_arch = subprocess.check_output(["rpm", "-qp", "--qf", "%{ARCH}", str(installer)], text=True).strip()
    require(actual_arch == {"x64": "x86_64", "arm64": "aarch64"}[arch], "Incorrect RPM architecture")
    with tempfile.TemporaryDirectory(prefix="yaya-rpm-") as temporary:
        with subprocess.Popen(["rpm2cpio", str(installer.resolve())], stdout=subprocess.PIPE) as archive:
            try:
                subprocess.run(["cpio", "--extract", "--make-directories", "--quiet", "--no-absolute-filenames"],
                               stdin=archive.stdout, cwd=temporary, check=True)
            finally:
                archive.stdout.close()
            require(archive.wait() == 0, "Could not extract RPM archive")
        check_linux_installed_layout(Path(temporary), arch, package)
    print(f"Verified RPM architecture, FFmpeg and desktop integration: {installer.name}")


def check_linux_appimage(dist, arch, package):
    installer = only(dist.glob("*.AppImage"), "Linux AppImage")
    check_elf(installer, arch)
    with tempfile.TemporaryDirectory(prefix="yaya-appimage-") as temporary:
        subprocess.run([str(installer.resolve()), "--appimage-extract"], cwd=temporary, check=True, stdout=subprocess.DEVNULL)
        root = Path(temporary) / "squashfs-root"
        check_linux_desktop(only(root.glob("*.desktop"), "AppImage desktop entry"), package)
        executable(root / "AppRun")
        check_elf(root / package["build"]["linux"]["executableName"], arch)
        check_elf(root / "resources/ffmpeg", arch)
    print(f"Verified AppImage architecture, FFmpeg and desktop entry: {installer.name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=("windows", "macos", "linux"))
    parser.add_argument("--arch", choices=("x64", "arm64"), required=True)
    parser.add_argument("--dist", type=Path, default=Path("dist"))
    args = parser.parse_args()
    with (Path(__file__).resolve().parents[2] / "package.json").open(encoding="utf-8") as handle:
        package = json.load(handle)
    if args.platform == "windows":
        check_windows(args.dist, package)
    elif args.platform == "macos":
        check_macos(args.dist, args.arch)
    else:
        check_linux_deb(args.dist, args.arch, package)
        check_linux_rpm(args.dist, args.arch, package)
        check_linux_appimage(args.dist, args.arch, package)


if __name__ == "__main__":
    main()
