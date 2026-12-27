#!/usr/bin/env bash
# Collects the source code of the FFmpeg builds in scripts/ffmpeg-upstream.json.
#
# The GPL requires that whoever publishes the programs also offers their complete source code. The
# workflow .github/workflows/ffmpeg-assets.yml publishes the result next to the programs.
#
# Usage: scripts/collect-ffmpeg-sources.sh <output folder> [macos | windows-linux]
#
# Needs git, jq, curl, xz and cargo. The Windows and Linux part also needs Docker.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
pins="$root/scripts/ffmpeg-upstream.json"
out="${1:?Usage: $0 <output folder> [macos | windows-linux]}"
part="${2:-all}"
pin() { jq -er "$1" "$pins"; }

name="ffmpeg-$(pin .build)-sources"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

fetch() { # <url> <file>
  curl -fsSL --retry 4 --retry-all-errors --connect-timeout 20 -o "$2" "$1"
}

checkout() { # <repository> <commit> <folder>
  git init -q "$3"
  git -C "$3" fetch -q --depth 1 "$1" "$2"
  git -C "$3" -c advice.detachedHead=false checkout -q FETCH_HEAD
  rm -rf "$3/.git"
}

# A Rust project only lists its libraries. Adds their code as <archive>-crates.tar.xz.
add_crates() { # <archive>
  local work project
  work="$(mktemp -d)"
  tar -xf "$1" -C "$work"
  for project in "$work" "$work"/*; do
    if [ -f "$project/Cargo.lock" ]; then break; fi
  done
  (cd "$project" && RUSTUP_TOOLCHAIN=stable cargo vendor -q --locked vendor >/dev/null)
  tar -cJf "${1%.tar.*}-crates.tar.xz" -C "$project" Cargo.lock vendor
  rm -rf "$work"
}

write_metadata() { # <tree dir> <part label>
  local dir="$1" label="$2"
  cp "$root/scripts/GPL-3.0.txt" "$dir/LICENSE.txt"
  cp "$pins" "$dir/ffmpeg-upstream.json"
  cat >"$dir/README.txt" <<TEXT
Source code of FFmpeg $(pin .version) for Cutdown, build $(pin .build) ($label)

Cutdown publishes ffmpeg and ffprobe unchanged, as built by two other projects.
ffmpeg-upstream.json lists the exact builds. This archive has the source code of FFmpeg and of the
libraries in these builds, with the scripts that build them.

macos/build-script                  Build scripts of ffmpeg.martin-riedl.de. Start with README.md.
macos/sources                       FFmpeg and its libraries. The scripts download the same files.
windows-linux/FFmpeg-Builds         Build scripts of BtbN/FFmpeg-Builds. Start with README.md.
  .cache/downloads                  The libraries, in the place where the scripts look for them.
windows-linux/FFmpeg-<commit>       FFmpeg.
*-crates.tar.xz                     The Rust libraries that rav1e uses.

FFmpeg is licensed under the GNU General Public License version 3, see LICENSE.txt. Each library
has its own license, which is in its source code.
TEXT
}

# Almost everything is compressed already, so a higher level only takes longer.
pack_dir() { # <parent dir> <folder name> <output .tar.xz>
  tar -cf - -C "$1" "$2" | xz -T0 -3 >"$3"
  ls -lh "$3"
}

# The build scripts download each library with a line like this:
#   download https://example.com/libaom-$VERSION.tar.gz "libaom.tar.gz"
# A second line is a mirror for the first.
fetch_macos_library() { # <library>
  local script="$scripts/script/build-$1.sh" version="" url file
  if [ "$1" = x264 ]; then
    # The script takes the newest x264. This is the one that the build contains.
    version="$x264"
    fetch "https://code.videolan.org/videolan/x264/-/archive/$x264/x264-$x264.tar.gz" \
      "$sources/x264-$x264.tar.gz"
    return
  fi
  version="$(cat "$scripts/version/$1")"
  while read -r _ url file _; do
    url="${url//\$VERSION_WITHOUT_PATCH/$(cut -d. -f1-2 <<<"$version")}"
    url="${url//\$VERSION/$version}"
    file="${file//\"/}"
    if fetch "$url" "$sources/$1-$version.tar.${file##*.}"; then return; fi
  done < <(grep -E '^ *download http' "$script")
  echo "Could not download the source code of $1 $version." >&2
  return 1
}

collect_macos() {
  local folder="$name-macos"
  local tree="$out/$folder"
  rm -rf "$tree"
  mkdir -p "$tree"
  scripts="$tree/macos/build-script"
  sources="$tree/macos/sources"
  x264="$(pin .sources.martinRiedl.x264Commit)"
  mkdir -p "$sources"
  checkout "$(pin .sources.martinRiedl.buildScripts)" \
    "$(pin .sources.martinRiedl.buildScriptsCommit)" "$scripts"

  # Leaves out the build tools, and two libraries that ffmpeg and ffprobe do not contain.
  export -f fetch fetch_macos_library
  export scripts sources x264
  find "$scripts/script" -name 'build-*.sh' -exec basename {} .sh \; | sed 's/^build-//' |
    grep -vxE 'cmake|nasm|ninja|pkg-config|sdl|decklink' | sort |
    xargs -P 6 -I{} bash -euo pipefail -c 'fetch_macos_library {}'
  add_crates "$(find "$sources" -name 'rav1e-*')"
  write_metadata "$tree" "macOS"
  pack_dir "$out" "$folder" "$out/$folder.tar.xz"
  rm -rf "$tree"
  if [ -n "$(find "$out/$folder.tar.xz" -size +1950M)" ]; then
    echo "$folder.tar.xz exceeds GitHub's 2 GiB per-file release limit." >&2
    exit 1
  fi
}

collect_windows_linux() {
  local folder="$name-windows-linux"
  local tree="$out/$folder"
  rm -rf "$tree"
  local scripts="$tree/windows-linux/FFmpeg-Builds" commit
  local downloads="$scripts/.cache/downloads"
  mkdir -p "$tree/windows-linux"
  checkout "$(pin .sources.btbn.buildScripts)" "$(pin .sources.btbn.buildScriptsCommit)" "$scripts"
  commit="$(pin .sources.btbn.ffmpegCommit)"
  fetch "$(pin '.sources.btbn.ffmpeg | rtrimstr(".git")')/archive/$commit.tar.gz" \
    "$tree/windows-linux/FFmpeg-$commit.tar.gz"

  # Their own script gets every library at the pinned version. It would look for its Docker image
  # in our repository if GitHub Actions told it where it runs.
  env -u GITHUB_REPOSITORY "$scripts/download.sh"
  # Not part of the GPL builds, and not under a license that goes with the GPL.
  rm -f "$downloads"/*fdk-aac*
  # They already add the Rust libraries to librsvg.
  add_crates "$(find "$downloads" -type f -name '*-rav1e_*.tar.xz')"
  write_metadata "$tree" "Windows & Linux"

  # GitHub Releases allows 2 GiB per asset. Pack as one file when it fits; otherwise split
  # .cache/downloads into standalone <=1.5 GiB archives so every file stays well under 2 GiB.
  local total_mb
  total_mb="$(du -sm "$tree" | awk '{print $1}')"
  if [ "$total_mb" -le 1850 ]; then
    pack_dir "$out" "$folder" "$out/$folder.tar.xz"
    rm -rf "$tree"
    if [ -n "$(find "$out/$folder.tar.xz" -size +1950M)" ]; then
      echo "$folder.tar.xz exceeds GitHub's 2 GiB per-file release limit." >&2
      exit 1
    fi
    return
  fi

  local staging="$out/.split-downloads"
  rm -rf "$staging"
  mv "$downloads" "$staging"
  mkdir -p "$downloads"

  # Part 1 carries the build scripts, FFmpeg tarball, and as many library downloads as fit in 1.4 GiB.
  local part_num=1
  local max_bytes=$((1400 * 1024 * 1024))
  local cur_bytes
  cur_bytes="$(du -sb "$tree" | awk '{print $1}')"

  while IFS= read -r -d '' item; do
    local sz
    sz="$(stat -c%s "$item" 2>/dev/null || stat -f%z "$item")"
    if [ "$cur_bytes" -gt 0 ] && [ $((cur_bytes + sz)) -gt "$max_bytes" ]; then
      pack_dir "$out" "$folder" "$out/$folder-$part_num.tar.xz"
      part_num=$((part_num + 1))
      rm -rf "$tree"
      mkdir -p "$downloads"
      write_metadata "$tree" "Windows & Linux, part $part_num"
      cur_bytes=0
    fi
    mv "$item" "$downloads/"
    cur_bytes=$((cur_bytes + sz))
  done < <(find "$staging" -mindepth 1 -maxdepth 1 -print0 | sort -z)

  pack_dir "$out" "$folder" "$out/$folder-$part_num.tar.xz"
  rm -rf "$tree" "$staging"

  for f in "$out/$folder"-*.tar.xz; do
    if [ -n "$(find "$f" -size +1950M)" ]; then
      echo "$f exceeds GitHub's 2 GiB per-file release limit." >&2
      exit 1
    fi
  done
}

case "$part" in
  macos) collect_macos ;;
  windows-linux) collect_windows_linux ;;
  all) collect_macos && collect_windows_linux ;;
  *) echo "Unknown part: $part" >&2 && exit 1 ;;
esac
