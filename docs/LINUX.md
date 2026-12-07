# Linux 桌面版 / Linux desktop

在 [GitHub Releases](https://github.com/Cheese-nya/uku-furigana/releases) 下载 Linux 文件。桌面包自带词典和日语 OCR 模型。

Download the Linux assets from [GitHub Releases](https://github.com/Cheese-nya/uku-furigana/releases). The desktop bundle includes the dictionaries and Japanese OCR models.

## Arch Linux / CachyOS / EndeavourOS / Manjaro

下载 `.pkg.tar.zst`，用 pacman 安装。依赖由 pacman 从发行版软件仓库获取。

Download the `.pkg.tar.zst` and install it with pacman. Pacman resolves the dependencies from your distribution's repositories.

```sh
sudo pacman -U ./uku-furigana-1.9.0rc3-1-any.pkg.tar.zst
```

从应用菜单打开 **Uku Furigana**，或运行 `uku-furigana`。升级时用相同命令安装新版软件包。

Open **Uku Furigana** from the app menu or run `uku-furigana`. Use the same command to install a newer package.

## 其他发行版 / Other distributions

下载 `Uku-Furigana-v1.9.0-rc.3-linux.tar.gz`。运行需要 Python 3、pywebview、PyGObject 和 GTK 3 / WebKitGTK 4.1。以下是 Ubuntu 24.04 / Debian 13 的命令。

Download `Uku-Furigana-v1.9.0-rc.3-linux.tar.gz`. It requires Python 3, pywebview, PyGObject, and GTK 3 / WebKitGTK 4.1. On Ubuntu 24.04 or Debian 13:

```sh
sudo apt install python3-venv python3-gi python3-gi-cairo gir1.2-gtk-3.0 gir1.2-webkit2-4.1 fonts-noto-cjk
tar -xzf Uku-Furigana-v1.9.0-rc.3-linux.tar.gz
cd Uku-Furigana-v1.9.0-rc.3-linux
python3 -m venv --system-site-packages .venv
.venv/bin/pip install pywebview==6.2.1
UKU_PYTHON="$PWD/.venv/bin/python" ./uku-furigana
```

书库保存在 `$XDG_DATA_HOME/UkuFurigana`，默认路径为 `~/.local/share/UkuFurigana`。

Library data lives in `$XDG_DATA_HOME/UkuFurigana` and defaults to `~/.local/share/UkuFurigana`.
