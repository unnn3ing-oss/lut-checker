#!/usr/bin/env bash
# 建置 LibRaw 開發快照版（0.23 Snapshot202611），用來開 Nikon HE／HE*。
# 產物放在 p0/vendor/libraw/bin，probe-raw.js 會自動優先使用。刪除 p0/vendor/ 即可還原。
# 固定版本：commit 2dba47617082c23ac149d4840457c468f0f5e632（LibRaw 沒有此版本的標籤）。
# 本腳本不會替你安裝 Homebrew 套件，缺少時只印出指令。
# 相容 macOS 內建的 bash 3.2；Linux 也能執行（僅供開發測試）。
set -euo pipefail

LIBRAW_REPO="https://github.com/LibRaw/LibRaw"
LIBRAW_COMMIT="2dba47617082c23ac149d4840457c468f0f5e632"

die() { echo "錯誤：$*" >&2; exit 1; }
say() { echo "==> $*"; }

P0_DIR="$(cd "$(dirname "$0")/.." && pwd)"
case "$P0_DIR" in
  *" "*) die "倉庫路徑含空白（${P0_DIR}），LibRaw 的 autotools 無法處理。請把倉庫移到不含空白的路徑再執行。" ;;
esac
VENDOR="$P0_DIR/vendor"
SRC="$VENDOR/libraw-src"
PREFIX="$VENDOR/libraw"
OS="$(uname -s)"
JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)"

# ---- 1. 檢查工具與套件 ----
if [ "$OS" = "Darwin" ]; then
  xcode-select -p >/dev/null 2>&1 || die "找不到 Xcode 命令列工具。請先執行 xcode-select --install，完成後再重試。"
  command -v brew >/dev/null 2>&1 || die "找不到 Homebrew。請先到 https://brew.sh 安裝，再重新執行。"
  NEED=""
  for f in autoconf automake libtool pkg-config libomp jpeg-turbo little-cms2; do
    brew list --versions "$f" >/dev/null 2>&1 || NEED="$NEED $f"
  done
  if [ -n "$NEED" ]; then
    echo "缺少 Homebrew 套件，請先執行下面這行，完成後再重新執行本腳本：" >&2
    echo "  brew install${NEED}" >&2
    exit 1
  fi
  # Homebrew 的 libtool 只提供 glibtoolize
  LIBTOOLIZE="$(brew --prefix libtool)/bin/glibtoolize"
  export LIBTOOLIZE
  # libomp 與 jpeg-turbo 是 keg-only，路徑要自己指定；little-cms2 經 PKG_CONFIG_PATH 找到
  OMP="$(brew --prefix libomp)"
  JPEG="$(brew --prefix jpeg-turbo)"
  LCMS="$(brew --prefix little-cms2)"
  export PKG_CONFIG_PATH="$LCMS/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
  # OpenMP：configure.ac 用 AX_OPENMP 偵測。ax_openmp 以空白切分旗標，所以必須是單一字串；
  # -Wp,-fopenmp 把 -fopenmp 交給前處理器（Apple clang 可接受）；連結 libomp 由 LIBS 負責
  export OPENMP_CFLAGS="-Wp,-fopenmp"
  export OPENMP_CXXFLAGS="-Wp,-fopenmp"
  export CPPFLAGS="-I$OMP/include -I$JPEG/include ${CPPFLAGS:-}"
  export LDFLAGS="-L$OMP/lib -L$JPEG/lib ${LDFLAGS:-}"
  export LIBS="-lomp ${LIBS:-}"
  # zlib：macOS 的 SDK 沒有 zlib.pc，PKG_CHECK_MODULES 會失敗。ZLIB_CFLAGS 只需非空（zlib.h 在 SDK 預設路徑）
  if ! pkg-config --exists zlib; then
    export ZLIB_CFLAGS="-DUSE_ZLIB" ZLIB_LIBS="-lz"
  fi
fi

for t in git make pkg-config autoreconf c++; do
  command -v "$t" >/dev/null 2>&1 || die "找不到 ${t}。macOS 請執行 xcode-select --install 後用 brew 安裝；Ubuntu／Debian 可執行：sudo apt-get install -y autoconf automake libtool pkg-config build-essential git libjpeg-dev zlib1g-dev liblcms2-dev"
done

# ---- 2. 取得固定版本的原始碼（只刪 vendor/ 內的目錄） ----
mkdir -p "$VENDOR"
# 已有原始碼時，要求 HEAD 是固定 commit 且已追蹤檔案沒有被改動；否則重新下載
if [ -d "$SRC/.git" ] && [ "$(git -C "$SRC" rev-parse HEAD 2>/dev/null || true)" = "$LIBRAW_COMMIT" ] \
   && git -C "$SRC" diff --quiet HEAD --; then
  say "原始碼已是固定版本且未被改動，略過下載"
else
  say "下載 LibRaw ${LIBRAW_COMMIT}（淺層抓取）"
  rm -rf "$SRC"
  mkdir -p "$SRC"
  git -C "$SRC" init -q
  git -C "$SRC" remote add origin "$LIBRAW_REPO"
  git -C "$SRC" fetch --depth 1 origin "$LIBRAW_COMMIT"
  git -C "$SRC" checkout -q --detach FETCH_HEAD
  [ "$(git -C "$SRC" rev-parse HEAD)" = "$LIBRAW_COMMIT" ] || die "下載的 commit 不是 $LIBRAW_COMMIT"
fi

# ---- 3. 產生 configure ----
say "產生 configure（autoreconf -fi）"
(cd "$SRC" && autoreconf -fi)

# ---- 4. 設定（重跑前先清掉上一次的設定） ----
if [ -f "$SRC/Makefile" ]; then
  (cd "$SRC" && make distclean >/dev/null 2>&1 || true)
fi
say "設定（configure）"
(cd "$SRC" && ./configure --prefix="$PREFIX" --disable-shared)

# 功能沒啟用時直接失敗：沒有 OpenMP、libjpeg、zlib 的建置會變慢或少功能，量測結果會失真
MK="$SRC/Makefile"
[ -f "$MK" ] || die "configure 沒有產生 Makefile"
grep -q -E '^CFLAGS[[:space:]]*=.*-fopenmp' "$MK" || die "OpenMP 沒有啟用（CFLAGS 沒有 -fopenmp）。請檢查 $SRC/config.log。"
grep -q -E '^CXXFLAGS[[:space:]]*=.*-fopenmp' "$MK" || die "OpenMP 沒有啟用（CXXFLAGS 沒有 -fopenmp）。請檢查 $SRC/config.log。"
grep -q -F -- '-DUSE_JPEG8' "$MK" || die "libjpeg 沒有啟用（找不到 -DUSE_JPEG8）。請檢查 libjpeg 是否安裝（macOS：jpeg-turbo）。"
grep -q -F -- '-DUSE_ZLIB' "$MK" || die "zlib 沒有啟用（找不到 -DUSE_ZLIB）。請檢查 $SRC/config.log。"
if grep -q -F -- '-DUSE_LCMS2' "$MK"; then
  say "LCMS2 已啟用"
else
  echo "注意：LCMS2 沒有啟用（不影響 HE 開檔，僅影響色彩管理相關功能）。" >&2
fi

# ---- 5. 編譯與安裝 ----
# 範例裡的 C 程式（dcraw_half.c 等）若用 cc 連結，連不到 C++ 程式庫；改用 c++ 連結。
say "編譯（make -j ${JOBS}）"
(cd "$SRC" && make -j "$JOBS" CCLD=c++)
say "安裝到 p0/vendor/libraw"
(cd "$SRC" && make install CCLD=c++)
printf '%s\n' "$LIBRAW_COMMIT" > "$PREFIX/libraw-commit.txt"
# macOS：確認工具確實連結到 libomp，避免建置成功但實際未平行化
if [ "$OS" = "Darwin" ]; then
  for t in raw-identify dcraw_emu simple_dcraw; do
    otool -L "$PREFIX/bin/$t" | grep -q 'libomp' || die "$t 沒有連結 libomp（otool -L 找不到 libomp）。OpenMP 實際未啟用。"
  done
fi

# ---- 6. 確認工具存在並可執行 ----
for t in raw-identify dcraw_emu simple_dcraw; do
  [ -x "$PREFIX/bin/$t" ] || die "沒有產生 ${t}（預期在 p0/vendor/libraw/bin）"
done
say "確認工具可以執行"
# 不帶參數執行會印出用法（部分工具結束碼非 0），所以只看輸出
SIMPLE_OUT="$("$PREFIX/bin/simple_dcraw" 2>&1 || true)"
RAWID_OUT="$("$PREFIX/bin/raw-identify" 2>&1 || true)"
DCRAW_OUT="$("$PREFIX/bin/dcraw_emu" 2>&1 || true)"
[ -n "$RAWID_OUT" ] || die "raw-identify 沒有輸出"
[ -n "$DCRAW_OUT" ] || die "dcraw_emu 沒有輸出"
case "$SIMPLE_OUT" in
  *LibRaw*) ;;
  *) die "simple_dcraw 沒有輸出 LibRaw 版本" ;;
esac
echo "$SIMPLE_OUT" | head -n 1
echo "raw-identify、dcraw_emu、simple_dcraw 皆可執行。"
echo "完成。下一步：node p0/scripts/probe-raw.js <RAW 檔或資料夾>（會自動使用這份快照版）。"
echo "還原：刪除 p0/vendor/ 即可，probe-raw.js 會改用 PATH 上的 LibRaw。"
