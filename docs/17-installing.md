# Installing `tenet`

[Documentation set](README.md)

The installers put a `tenet` command in your own user folder. They need no admin rights.

**You need first:** Python 3, and Git. Node 24 or later is used if you have it; if not, the installer downloads a copy
for `tenet` alone and checks it against a pinned checksum. PyYAML comes with `tenet`.

## Install or upgrade

macOS and Linux:

```sh
curl -sSfL https://github.com/MacLeodTech/tenet/releases/latest/download/install.sh | sh
```

Windows, in PowerShell:

```powershell
irm https://github.com/MacLeodTech/tenet/releases/latest/download/install.ps1 | iex
```

Run the same line again to upgrade. The new version is switched to only after its `tenet doctor` passes, and the
previous one is kept.

To read the script before running it, download it first:

```sh
curl -sSfLO https://github.com/MacLeodTech/tenet/releases/latest/download/install.sh
less install.sh
sh install.sh
```

```powershell
irm https://github.com/MacLeodTech/tenet/releases/latest/download/install.ps1 -OutFile install.ps1
notepad install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

## Where it goes

| | macOS and Linux | Windows |
|---|---|---|
| Files | `~/.tenet` | `%LOCALAPPDATA%\tenet` |
| Command | `~/.local/bin/tenet` | `%LOCALAPPDATA%\tenet\bin\tenet.cmd`, added to your PATH |

Set `TENET_INSTALL_ROOT` to put the files somewhere else; on Windows the PATH is then left alone.
If `~/.local/bin` is not on your PATH, the installer prints the line to add.

## Editor

The installer prints a `tenet.command` setting for the VS Code extension. It stays right across upgrades.
If you later remove the Node it names, run the installer again and copy the new setting.

## Uninstall

```sh
curl -sSfL https://github.com/MacLeodTech/tenet/releases/latest/download/install.sh | sh -s -- --uninstall
```

```powershell
irm https://github.com/MacLeodTech/tenet/releases/latest/download/install.ps1 -OutFile install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
```

## Check a download

Each release has a SHA-256 checksum, which the installer checks, and a record signed by GitHub of the workflow that
built it. With the GitHub CLI:

```sh
gh attestation verify tenet.tar.gz -R MacLeodTech/tenet
```

`install.sh` and `install.ps1` have the same record, so a script you downloaded can be checked the same way before you
run it.

## Building it yourself

```sh
node scripts/build.mjs --out dist                      # one package for all systems, with the install scripts
TENET_INSTALL_FROM="$PWD/dist" sh dist/install.sh      # install what you built
node --test tests/installer/*.test.mjs
```
