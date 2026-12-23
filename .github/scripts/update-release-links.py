import json
import re
import sys
from pathlib import Path

SUFFIXES = {
    'win.exe', 'mac-arm64.dmg', 'mac-amd64.dmg',
    'linux.AppImage', 'linux.deb', 'linux.rpm',
}
TAG = r'v\d+\.\d+(?:\.\d+)?'


def update(readme, release, tag, repo):
    if not re.fullmatch(TAG, tag):
        raise ValueError('Invalid release tag')
    if release['tag_name'] != tag or release['draft'] or release['prerelease']:
        print('Not the latest stable release, keeping current links')
        return readme

    uploaded = {
        asset['name'] for asset in release['assets']
        if asset['state'] == 'uploaded' and asset['size'] > 0
    }
    expected = {f'yaya_msg-{tag}-{suffix}' for suffix in SUFFIXES}
    missing = expected - uploaded
    if missing:
        raise ValueError(f'Missing installers: {sorted(missing)}')

    prefix = f'https://github.com/{repo}/releases/download/'
    pattern = re.compile(re.escape(prefix) + rf'({TAG})/yaya_msg-\1-([^)]+)(?=\))')
    matches = pattern.findall(readme)
    if len(matches) != len(SUFFIXES) or {suffix for _, suffix in matches} != SUFFIXES:
        raise ValueError('Expected six distinct GitHub download links in README')

    def version(value):
        numbers = tuple(map(int, value[1:].split('.')))
        return (numbers + (0,))[:3]

    if any(version(old) > version(tag) for old, _ in matches):
        print('A newer version is already linked')
        return readme
    return pattern.sub(lambda m: f'{prefix}{tag}/yaya_msg-{tag}-{m[2]}', readme)


if __name__ == '__main__':
    path = Path('README.md')
    original = path.read_bytes().decode('utf-8')
    result = update(original, json.load(sys.stdin), sys.argv[1], sys.argv[2])
    if result != original:
        path.write_bytes(result.encode('utf-8'))
