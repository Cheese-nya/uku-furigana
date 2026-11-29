#!/usr/bin/env bash
# Package the static export and shared desktop launcher for Linux.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
version="$(node -p "require('./package.json').version")"
bundle="Uku-Furigana-v${version}-linux"
if [[ ! -f out/index.html ]]; then
  echo 'Run npm run build:web before packaging Linux.' >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
root="$work/$bundle"
install -d "$root/app" dist
install -m755 packaging/linux/uku-furigana "$root/uku-furigana"
install -m644 packaging/linux/uku-furigana.desktop LICENSE "$root/"
install -m644 public/logo.png "$root/uku-furigana.png"
install -m644 desktop_runner.py desktop_ocr.py desktop_pixiv.py "$root/app/"
printf '%s\n' "$version" > "$root/app/VERSION"
cp -a out "$root/app/"
tar -czf "dist/$bundle.tar.gz" -C "$work" "$bundle"
printf '==> dist/%s.tar.gz\n' "$bundle"
