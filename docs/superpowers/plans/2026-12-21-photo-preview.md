# v0.2 照片預覽 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在單檔 `index.html` 加入 sRGB 照片預覽：原圖／套色滑桿、17／33／65 點 LUT 預覽、65 ↔ 33 同畫面切換與整張預覽的差異統計，且不破壞既有 65→33 轉換。

**Architecture:** 維持單一 `index.html`。`<script id="core" type="text/plain">` 內的純函式（parse、sample、convert…）繼續當作 Worker 原始碼，並新增 `sampleInto`、`shrink`、`applyImage`、`diffStats` 與 `op:'preview'` 訊息。主執行緒負責解碼照片（createImageBitmap → canvas，長邊縮至 2048）、傳 RGBA 給 Worker、以兩到三張疊放的 canvas 顯示結果。測試搬進 repo 的 `tests/`，直接讀 `../index.html`，不再同步副本。

**Tech Stack:** 原生 HTML／JS（無建置）、Node 22（單元）、Python 3 + `opencolorio==2.6.0`（獨立比對）、Playwright + Chromium（介面）、Pillow（產生測試照片）。

**Spec:** `docs/superpowers/specs/2026-12-21-photo-preview-design.md`

## Global Constraints

- 單一 `index.html`，離線、本機運算；不新增任何網路請求；CSP 不得加 `connect-src`，`img-src blob:` 只在測試證明必要時才加（canvas 繪製預期不需要）。
- 預覽長邊 ≤ 2,048 px；照片格式只收 JPEG、PNG。
- LUT 預覽支援 17、33、65 點；65 ↔ 33 切換與差異統計只在來源為 65 點時出現。
- LUT 輸入域確認文字固定為：`我確認此 LUT 的輸入為 sRGB／Rec.709 顯示域（非 Log）`；未勾選不得載入照片，新載入 LUT 後必須重設為未勾選並清除預覽。
- 固定警語：`預覽非成片：已轉為 sRGB 顯示，未驗證內嵌色域描述檔、γ 假設與其他軟體的插值差異。`
- 以浮點計算，最後才量化為 8-bit（`Uint8ClampedArray` 賦值四捨五入）。
- 輸出超出 0–1 的 LUT（`info.bad > 0`）不預覽、不裁切。
- 不得出現「肉眼無差」「與 Resolve／Lightroom 一致」等宣稱。
- 既有功能與測試（65→33、下載、報告、取消、逾時 90 秒）維持不變且通過。
- 界面文字為繁體中文。開發分支 `claude/epic-curie-4jghll`；不得推送到 main、不得發布 Pages，發布前須詢問使用者。`docs/` 不應隨 main 公開，合併前須詢問使用者。

## Review Focus

1. 未確認輸入域、或輸出超域的 LUT 仍能預覽（Task 5 測試）。
2. 手機直拍照片帶 EXIF 方向，預覽被轉成橫向（Task 5 測試）。
3. 非照片檔、損毀檔、透明 PNG：需有明確訊息且不當機；透明度保留（Task 3、5 測試）。
4. 預覽運算中換 LUT 或換照片，舊結果事後覆蓋新畫面（Task 5 測試）。
5. 12 MP 以上大圖超過逾時或卡死；恆等 LUT 不得改變任何像素（Task 3、5 測試）。

---

### Task 1: 測試搬進 repo 並重建基準

**Files:**
- Create: `tests/test.cjs`、`tests/verify.py`、`tests/browser_test.py`（內容取自交接包 `color-lab/tool/`）、`.gitignore`（內容 `.venv/`）
- Modify: 上述三檔的路徑與瀏覽器啟動方式

**Interfaces:**
- Produces: 從 repo 根目錄執行 `python tests/verify.py` 與 `python tests/browser_test.py`，測的是根目錄 `index.html`。

- [ ] **Step 1:** 複製三個測試檔到 `tests/`。`test.cjs` 改為讀 `path.join(__dirname,'..','index.html')`；`browser_test.py` 以 `Path(__file__).parent.parent/'index.html'` 讀檔；`verify.py` 以腳本所在目錄呼叫 `test.cjs`。
- [ ] **Step 2:** `browser_test.py` 啟動改為：`shutil.which('chromium')` 有值就用 `executable_path`，否則 `p.chromium.launch()`（此環境預裝瀏覽器不需參數）。
- [ ] **Step 3:** 建立 venv 並安裝：`python3 -m venv .venv && .venv/bin/pip install opencolorio==2.6.0 playwright pillow`。
- [ ] **Step 4: 驗證基準**

Run: `.venv/bin/python tests/verify.py && .venv/bin/python tests/browser_test.py`
Expected: 印出 `2.6.0 65 3.8…e-06`、`2.6.0 33 1.46…e-06` 與 `Browser checks passed`。

- [ ] **Step 5: Commit** `git add tests .gitignore && git commit -m "Move verification suites into repo"`

### Task 2: 核心重構 sampleInto 與 shrink

**Files:**
- Modify: `index.html`（core 區）
- Test: `tests/test.cjs`

**Interfaces:**
- Produces: `sampleInto(d: Float64Array, n: number, r: number, g: number, b: number, out: Float64Array): Float64Array`（寫入 out[0..2]，不配置陣列）；`sample(d,n,r,g,b): number[]` 改為其包裝，結果不變。`shrink(src: Float64Array): {cube: string, dest: Float64Array, roundtrip: number}`（65³ → 33³，回讀誤差 >5.01×10⁻¹⁰ 拋 `回讀失敗，停止輸出`）；`convert` 改用 `shrink`，回傳形狀不變。
- `test.cjs` 的核心匯出清單擴充為 `{parse,convert,example,sample,sampleInto,shrink,applyImage,diffStats}`（後兩者於 Task 3 實作前先以 `undefined` 容許）。

- [ ] **Step 1: 寫失敗測試。** 在 `test.cjs` 內保存舊版 `sample` 的逐字副本 `referenceSample`，對 `example()` 解析出的 65 點表與置換表、n=33 的縮格表，各取 5,000 個固定序列點（含 0、1、各座標相等、`r=g`、`.5,.5,.5` 的平手情形），斷言 `assert.deepEqual(Array.from(sampleInto(d,n,r,g,b,new Float64Array(3))), referenceSample(d,n,r,g,b))`；再斷言 `shrink(a).cube === convert(a).cube`。
- [ ] **Step 2: 跑測試確認失敗。** Run: `node tests/test.cjs $(mktemp -d)`；Expected: `sampleInto is not a function`。
- [ ] **Step 3: 實作** `sampleInto`（三軸排序改用固定三元素比較，避免配置）、`sample` 包裝、`shrink`，並讓 `convert` 呼叫 `shrink`。
- [ ] **Step 4: 驗證不退化。** Run: `.venv/bin/python tests/verify.py && .venv/bin/python tests/browser_test.py`；Expected: OCIO 誤差仍 <1e-5，瀏覽器測試通過。
- [ ] **Step 5: Commit** `git add index.html tests && git commit -m "Refactor core: allocation-free sampleInto and shrink"`

### Task 3: applyImage 與 diffStats

**Files:**
- Modify: `index.html`（core 區）
- Test: `tests/test.cjs`、`tests/verify.py`

**Interfaces:**
- Consumes: `sampleInto`（Task 2）。
- Produces: `applyImage(lut: Float64Array, n: number, rgba: Uint8ClampedArray): Uint8ClampedArray`（輸入 v/255 查表，輸出 ×255 由 `Uint8ClampedArray` 四捨五入；alpha 原樣複製；不修改輸入）。`diffStats(a: Uint8ClampedArray, b: Uint8ClampedArray): {pixels: number, max: number, p99: number, ge1: number}`（每像素差＝RGB 三通道絕對差最大值，忽略 alpha；`p99` 為排序後第 `ceil(pixels*0.99)` 小者，以 256 格直方圖計；`ge1` 為差 ≥1 的像素比例 0–1）。

- [ ] **Step 1: 寫失敗測試（test.cjs）**
  - 恆等：n=33 恆等表（紅色索引最快）套用到涵蓋 R、G、B 各 256 階與混合步進的 RGBA，`assert.deepEqual(out, input)`。
  - 通道互換：輸出 (g,b,r) 的線性表，像素 (10,20,30,255) → (20,30,10,255)。
  - alpha：像素 alpha 77 與 0 皆原樣保留，輸入陣列未被改動。
  - diffStats：相同影像 → `{max:0,p99:0,ge1:0}`；100 像素中 1 個差 3 → `max:3,ge1:0.01,p99:0`；100 像素中 2 個差 3 → `p99:3`（第 99 小為 3）。
- [ ] **Step 2: 寫失敗測試（OCIO）。** `test.cjs` 另寫 `img65.json`、`img33.json`（`{in, out}`，2,000 個固定序列像素，out 為 `applyImage` 結果，取自既有 65／33 表）。`verify.py` 對每個 in 用 OCIO 四面體 `applyRGB(v/255)`，以相同「×255 四捨五入」比較：`max(|diff|) ≤ 1` 且不相等通道數 ≤ 總通道數的 1%（平手邊界才會差 1 碼值）。
- [ ] **Step 3: 跑測試確認失敗。** Expected: `applyImage is not a function`。
- [ ] **Step 4: 實作** `applyImage` 與 `diffStats`，並加入匯出清單。
- [ ] **Step 5: 跑測試確認通過。** Run: `.venv/bin/python tests/verify.py`；Expected: 全數通過，輸出新增 `image 65`、`image 33` 兩行誤差。
- [ ] **Step 6: Commit** `git add index.html tests && git commit -m "Add applyImage and diffStats with OCIO cross-check"`

### Task 4: Worker 預覽訊息

**Files:**
- Modify: `index.html`（core 區的 `onmessage`）
- Test: `tests/test.cjs`

**Interfaces:**
- Consumes: `parse`、`shrink`、`applyImage`、`diffStats`。
- Produces: Worker 接收 `{op:'check', file}`（回覆形狀與現在完全相同）與 `{op:'preview', file: File|null, image:{width:number,height:number,buffer:ArrayBuffer}}`。預覽回覆：`{op:'preview', n, graded: ArrayBuffer}`；來源為 65 點時另有 `graded33: ArrayBuffer`、`diff: {pixels,max,p99,ge1}`。錯誤回覆 `{error: string}`：LUT 超域 → `此 LUT 輸出超出 0–1，已停止預覽`；`buffer.byteLength !== width*height*4` → `照片資料不完整`。buffer 以 transfer 回傳。

- [ ] **Step 1: 寫失敗測試。** 在 `test.cjs` 設 `globalThis.postMessage = m => msgs.push(m)`，呼叫 `await globalThis.onmessage({data:{...}})`（LUT 用 `new File([text],'x.cube')`）：
  - check：`{op:'check', file:null}` → `msgs[0].info.n===65` 且有 `cube`、`stats`。
  - preview 65 點（demo）：64×48 影像 → `graded.byteLength===64*48*4`、有 `graded33`、`diff.pixels===3072`。
  - preview 33 點 LUT（以 `parse` 後的縮格 cube 檔）→ 有 `graded`，無 `graded33`、無 `diff`。
  - 超域 LUT（demo 文字把第一筆改 `-1 0 0`）→ `error` 為上述字串。
  - buffer 長度不符 → `error: 照片資料不完整`。
- [ ] **Step 2: 跑測試確認失敗。** Expected: 因 `op` 未處理而斷言失敗。
- [ ] **Step 3: 實作** `onmessage` 依 `op` 分派；舊的 check 行為（含 32 MiB 檢查）原樣保留於 `op:'check'`。同步把主執行緒 `run()` 的 `job.postMessage(file)` 改為 `job.postMessage({op:'check',file})`。
- [ ] **Step 4: 驗證。** Run: `node tests/test.cjs $(mktemp -d) && .venv/bin/python tests/browser_test.py`；Expected: 通過（含 demo、下載、取消、缺行）。
- [ ] **Step 5: Commit** `git add index.html tests && git commit -m "Add worker preview op"`

### Task 5: 照片載入與單一 LUT 預覽（含瀏覽器測試）

**Files:**
- Modify: `index.html`（HTML、CSS、主執行緒腳本）
- Create: `tests/browser_preview_test.py`

**Interfaces:**
- Consumes: Task 4 的 `{op:'preview'}`。
- Produces（DOM，供 Task 6 與測試使用）：`#pv` 區塊（預設 hidden，僅在 LUT 檢查成功且 `info.bad===0` 後顯示）、`#domain` 勾選框（含固定確認文字）、`#pickphoto` 按鈕（未勾選時 disabled）、`#photo` file input（`accept="image/jpeg,image/png"`）、`#pvmsg` 訊息列、`#view` 容器（預設 hidden）、`#cv-orig`、`#cv-lut`（疊於其上，以 `clip-path: inset(0 0 0 X%)` 實現）、`#wipe` range（0–100，預設 50）、固定警語。照片限制（我的決定）：檔案 ≤ 50 MiB、解碼後 ≤ 100 MP，超過時 `#pvmsg` 顯示原因；解碼失敗顯示 `無法讀取照片，請改用 JPEG 或 PNG`。

- [ ] **Step 1: 寫失敗測試（`browser_preview_test.py`）。** 以 Pillow 產生測試照片；頁面掛 `page.on('request')` 與 `page.on('console')`，結尾斷言無 http(s) 請求、無 CSP 違規訊息。
  - 流程：點 `#demo` → `#pv` 可見、`#pickphoto` disabled；勾 `#domain` → 可點。
  - 色彩：單色 PNG (200,100,50)，`#cv-lut` 中心像素與獨立預期 (157,100,113) 各通道差 ≤1（demo 曲線為 r²、g、√b），`#cv-orig` 為 (200,100,50)。
  - EXIF：300×200 JPEG 帶 orientation=6 → `#cv-orig` 寬 200、高 300。
  - 滑桿：`#wipe` 設為 30 → `#cv-lut` 的 `style.clipPath` 含 `30%`。
  - 大圖：4000×3000 單色 JPEG → `#cv-orig` 長邊為 2048 且 60 秒內完成。
  - 透明 PNG：alpha=0 像素在 `#cv-lut` 的 alpha 仍為 0。
  - 阻擋：超域 LUT 檔（`LUT_3D_SIZE 65` 且首筆 `-1 0 0`）→ `#pv` 仍 hidden；非照片檔改名 `.jpg` → `#pvmsg` 含 `無法讀取照片`。
  - 過期：勾選並選大圖後立即再點 `#demo`，等待完成 → `#view` hidden 且 `#domain` 未勾選。
- [ ] **Step 2: 跑測試確認失敗。** Run: `.venv/bin/python tests/browser_preview_test.py`；Expected: `#pv` 不存在而逾時失敗。
- [ ] **Step 3: 實作主執行緒。** `run()` 開頭呼叫 `resetPreview()`（終止預覽 Worker、清 canvas、取消勾選、隱藏 `#pv`）；檢查成功且無超域時保留 LUT 的 `File|null` 並顯示 `#pv`。載入照片：`createImageBitmap(file)`（預設即套用 EXIF 方向與轉 sRGB）→ 依長邊 2048 縮放繪入 `#cv-orig` → `getImageData` → 以 transfer 送 `{op:'preview'}`。預覽 Worker 沿用「`worker!==job` 即忽略」的過期保護與 90 秒逾時；`#stop` 同時取消預覽。結果以 `ImageData` 畫入 `#cv-lut`。
- [ ] **Step 4: 跑測試確認通過。** Run: `.venv/bin/python tests/browser_preview_test.py && .venv/bin/python tests/browser_test.py`；Expected: 全部通過。若有 CSP 違規訊息才補 `img-src blob:`，並在 commit 說明。
- [ ] **Step 5: Commit** `git add index.html tests && git commit -m "Add photo preview with wipe slider"`

### Task 6: 65 ↔ 33 切換與差異統計

**Files:**
- Modify: `index.html`
- Test: `tests/browser_preview_test.py`

**Interfaces:**
- Consumes: Task 5 的 DOM、Task 4 的 `graded33`、`diff`。
- Produces: `#cv-33`（與 `#cv-lut` 同位置）、`input[name=which]` 兩個 radio（`value=lut` 預設、`value=33`，後者與 `#cv-33` 僅 65 點來源顯示）、`#pvstat` 文字格式：`65 點 vs 33 點（本張預覽）：最大差 {max} 碼值　P99 {p99}　差 ≥1 碼值的像素 {pct}%`（`pct` 一位小數）。

- [ ] **Step 1: 寫失敗測試。**
  - demo（65 點）＋ 256×16 藍色漸層 PNG（B 由 0 到 255）：兩個 radio 可見；`#pvstat` 含 `65 點 vs 33 點` 與 `最大差`，最大差 ≥1；選 `33` 後，`#cv-33` 在 x=1 的像素與 `#cv-lut` 同位置像素不同，且切回 `lut` 還原。
  - 恆等 65 點表（Python 產生）：`#pvstat` 含 `最大差 0 碼值` 與 `0.0%`。
  - 33 點恆等表：radio 與 `#cv-33` 不顯示、`#pvstat` 為空。
- [ ] **Step 2: 跑測試確認失敗。** Expected: `input[name=which]` 不存在。
- [ ] **Step 3: 實作** 結果訊息帶 `graded33`／`diff` 時建立 `#cv-33`、切換與統計文字；沒有時隱藏。滑桿同時作用於目前選中的套色 canvas。
- [ ] **Step 4: 跑測試確認通過。** Run: `.venv/bin/python tests/browser_preview_test.py`
- [ ] **Step 5: Commit** `git add index.html tests && git commit -m "Add 65/33 comparison and diff stats"`

### Task 7: 誠實標示、版本與完整回歸

**Files:**
- Modify: `index.html`（版本 0.2.0、頁首說明）、`README.md`、`tests/browser_test.py`

**Interfaces:**
- Consumes: Task 5、6 的 DOM。

- [ ] **Step 1: 寫失敗測試。** `browser_test.py` 斷言頁首含 `0.2.0`，下載的報告 JSON `version === '0.2.0'`；`browser_preview_test.py` 斷言預覽顯示時頁面含固定警語，且全文不含 `肉眼無差`。
- [ ] **Step 2: 跑測試確認失敗。**
- [ ] **Step 3: 實作。** 版本字串兩處（頁首、報告）改為 0.2.0；頁首說明加入預覽用途與限制；README 增加「照片預覽」段落（支援範圍、需確認輸入域、未驗證項目）與「如何重跑測試」。
- [ ] **Step 4: 完整回歸。**

Run: `.venv/bin/python tests/verify.py && .venv/bin/python tests/browser_test.py && .venv/bin/python tests/browser_preview_test.py`
Expected: 三套全部通過；OCIO 誤差 <1e-5。

- [ ] **Step 5: Commit 並推送開發分支。** `git add -A && git commit -m "Release prep v0.2.0 (not published)" && git push -u origin claude/epic-curie-4jghll`。不合併、不發布。
