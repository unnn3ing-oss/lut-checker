# ColorGradeLab P0 技術驗證

這是一次性的測試程式，不是產品。通過條件見 [`../docs/colorgradelab/PLAN.md`](../docs/colorgradelab/PLAN.md) §7.1。

目標機器：macOS、Apple Silicon（基準規格 M1／16 GB）。

## 建置 LibRaw 快照版（Nikon HE／HE\*）

Homebrew 的 LibRaw 正式版開不了 Nikon HE／HE\*。要測這類檔案，需要 LibRaw 開發快照版（0.23 Snapshot202611，commit `2dba47617082c23ac149d4840457c468f0f5e632`，沒有正式標籤）。

先安裝建置工具（腳本不會替你安裝；缺少時會印出要執行的指令）：

```bash
brew install autoconf automake libtool pkg-config libomp jpeg-turbo little-cms2
```

從倉庫根目錄建置（倉庫路徑不能含空白）：

```bash
bash p0/scripts/build-libraw.sh
```

- 產物放在 `p0/vendor/libraw/bin`。`probe-raw.js` 會自動優先使用這裡的工具，並在 `results/raw.json` 記錄 commit 與版本（不記絕對路徑）。找不到快照版時才會改用 PATH 上的 LibRaw。
- 還原：刪除 `p0/vendor/` 即可。`vendor/` 已列入 `.gitignore`。
- 這是**開發快照，不是正式版**，只用於測試，不作為產品的依賴。
- 授權：LibRaw 採 LGPL 2.1 或 CDDL，文件裝在 `p0/vendor/libraw/share/doc/libraw/`。

## 在 Mac 上執行

需要 [Homebrew](https://brew.sh)。以下指令都從倉庫根目錄開始。

安裝工具（FFmpeg 需 7 以上；6.x 解不開自己編的 10-bit 4:2:2）：

```bash
brew install node ffmpeg libraw
```

安裝 Electron：

```bash
cd p0/app && npm install
```

產生測試影片（寫到 `p0/media/`）：

```bash
npm run patterns
```

自動測試（讀回、硬解／軟解比對、ACES 2.0、播放掉幀），結果寫到 `p0/results/report.json`：

```bash
npm test
```

顯示 sRGB／P3 色塊：

```bash
npm run patches
```

「數位測色計」有兩種模式，頁面上的表格列出兩種模式各應讀到的值：

- **以 sRGB 顯示**：上方 CSS 色塊與 sRGB 畫布應讀到表格「以 sRGB 顯示」欄的值。sRGB 畫布的第 5、6 塊（P3 色塊，以 sRGB 繪製）應與表格第 1、2 列相同。
- **以 Display P3 顯示**：右側 P3 畫布應讀到表格「以 Display P3 顯示」欄的值；超出 sRGB 色域的值被截到 0–255。

畫布上的 8 塊由左到右依表格列序排列。量測前關閉夜覽、原彩顯示（True Tone）與自動調整亮度。

量實拍影片（回到 `p0/` 再跑；路徑換成你的檔案或資料夾）：

```bash
cd .. && node scripts/probe-video.js ~/Movies/p0-samples
```

量實拍 RAW：

```bash
node scripts/probe-raw.js ~/Pictures/p0-samples
```

量實拍影片的半解析度代理檔（ProRes 422 Proxy 與 LT，10-bit 4:2:2；只讀原檔，代理檔寫到暫存資料夾後刪除）。從 `p0/` 執行：

```bash
node scripts/probe-proxy.js ~/Movies/p0-samples [--keep] [--full] [--lt]
```

- 預設只做前 10 秒；`--full` 做全長並複製音訊。`--lt` 加測 LT。`--keep` 把代理檔保留在 `p0/media/proxy/`（已列入 `.gitignore`），同名檔案會被覆寫。掃描資料夾時會略過 `media/proxy/`。
- 變體：macOS 上有 `Proxy (Apple)`（`prores_videotoolbox`，`-allow_sw 1`，輸入 p210le）與 `Proxy (prores_ks)` 兩者對照；其他平台只有 prores_ks。`--lt` 時 LT 也各測一次。
- Apple 變體先試 VideoToolbox 硬解；若 FFmpeg 有 stderr 輸出、非零結束，或影格數不符，就改用軟解重做。結果的 `transcode.decodePath` 與 `attempts` 記錄實際路徑，輸出行的「讀取」欄也會顯示。參考影像一律為軟解。
- Apple 變體的全範圍處理：實機上全範圍（pc）來源經 VideoToolbox 會被抬高約 +64 碼值。因此 Apple 變體只把標記改為 tv（`setparams=range=tv`，像素不動），不傳 `-color_range`。結果的 `tags.rangeRelabel` 會記錄來源 pc、代理檔 tv。外部播放器會把這個代理檔當成 tv 顯示，**App 必須使用原檔的 range**。未宣告 range 的來源不補 tv 標記。
- 色階比對仍以原檔為參考，所以若 Apple 編碼器改動像素，會 FAIL，不會默默通過。
- 代理檔只做縮放（area），不做色彩或範圍轉換，只帶原檔有宣告的色彩標記。
- 判定（10-bit 碼值，以同一時間窗、`-noautorotate` 解碼的原檔為基準）：
  - 影格數與來源在同一時間窗內解碼出的影格數相同。
  - 時間對齊：Y 平面在同一幀的平均絕對差最小（偏移 ±1 幀會 FAIL）。
  - 各平面平均差 ≤ 1 碼值。
  - Y 增益 cov(原檔, 代理檔) / var(原檔) 介於 0.98 與 1.02。
  - 代理檔解碼 ≥ 3 倍即時。
  - 影像接近平面（Y 變異 < 1）時，增益與時間對齊無法判定，整體為「無法判定」；平均差仍會判定。
  - 超亮／超暗夾限：以原檔 8×8 區塊平均選區（區塊平均 ≥ 952 或 ≤ 52），累計代理檔減原檔的區塊平均差。區塊平均差絕對值 > 3 碼值判為夾限 FAIL。不依代理檔的值選樣，所以未夾限的雜訊畫面不會誤判。樣本不到全部 Y 的 0.05% 的區域視為「未測試」，只印出，不代表通過，也不改變判定。比較前，參考會先夾到 ProRes 可儲存的 4–1019（飽和高光不會因此誤判）；JSON 仍記錄原檔真實的極值。
  - 增益以 16×16 區塊平均計算，避免逐像素雜訊壓低增益。時間對齊的門檻是相鄰幀差必須不小於同幀差的 0.8 倍。
  - 近乎無雜訊的靜態畫面，即使偏移一幀也量不出來：畫面不變時，同幀與相鄰幀完全相同，對齊檢查無從判斷，因此整體會判為「無法判定」或通過。判定時請用有動態、有雜訊的樣片。
- 轉檔速度只記錄，不判定。
- 測試時可設環境變數 `P0_SIM_DARWIN=1`，在 Linux 模擬 darwin 分支：編碼器換成 prores_ks，硬解必定失敗並退回軟解。這只用來驗證流程，不代表 VideoToolbox 的結果。
- 色彩標記遺失只記為資訊（`tags.lost`），不影響判定。原因是 ProRes MOV 的容器限制：不記錄 `color_range`；primaries、transfer、matrix 須三者俱全才會寫入 colr。**App 必須從原檔讀取色彩標記，不可從代理檔讀取。**
- 判定依據：色階比對（代理檔對同濾鏡處理的原檔）證明碼值未被轉換；標記只是容器中的中繼資料。

量測注意事項：

- 量測時把 MacBook 接上電源，並保持視窗可見（播放期間文件不是 visible 會判為失敗）。
- 硬解路徑在 M1 上可能不支援某些編碼（例如 4:2:2 的部分組合）。不支援的路徑會列為 `UNSUPPORTED`，不計入失敗。播放的片段判定只計 ipc 路徑（產品使用的路徑）：只要有一條 ipc 路徑通過，片段即通過；direct 路徑只供參考，不影響判定。
- 影片判定：解碼速度需 ≥ 1.5 倍影格率（只量前 10 秒，不含色彩處理與顯示）。
- RAW 判定：PASS 只代表「可開啟＋速度」，黑位、線性、色彩未驗證。速度門檻只適用於 44 MP 以上的檔案；較小的檔案只記錄時間。
- 結果 JSON 會寫在 `p0/results/`，見下方「樣片」一節的隱私提醒。

## 播放路由（`core/route/`）

播放路由已移到 `core/route/`（產品核心，見 `core/engine.js`）。以下指令與結果位置都以 `core/` 為準；`p0/results/` 不再存放路由結果。

決定每個檔案要直接播原檔（硬解或軟解），還是先建立半解析度代理檔。模組只用 Node 內建模組，不依賴 Electron。

```sh
node --test core/route/route.test.js core/route/route-core.test.js core/engine.test.js   # 單元與整合測試
node core/route/cli.js <檔案或資料夾>…         # 每個檔案印一行，結果寫入 core/results/route.json
ROUTE_FORCE=proxy node core/route/cli.js <…>  # 強制走代理檔路徑（機器太快或太慢時測試用）
node core/route/cli.js --fresh <…>            # 略過判斷紀錄，重新測速
```

- 門檻：硬解 ≥ 1.5 倍、軟解 ≥ 2 倍影格率（`core/route/route.js` 的 `HW_MIN_SPEED`、`SW_MIN_SPEED`）。測速只解前 3 秒。
- 代理檔寫入使用者快取資料夾（macOS 為 `~/Library/Caches/ColorGradeLab/proxy`，其他為 `$XDG_CACHE_HOME` 或 `~/.cache`），不放在原檔旁邊。先寫暫存檔，影格數與來源相同才改名；失敗會刪除暫存檔並退回原檔（`mode: "fallback"`）。
- 快取鍵為真實路徑、大小、修改時間與編碼設定；命中時不重新轉檔。
- 判斷紀錄（`*.decision.json`）與代理檔放在同一快取資料夾，鍵為真實路徑、大小、修改時間、判斷規則版本、門檻與 ffmpeg 版本。再次開啟同一檔案時直接沿用判斷（結果標示「沿用判斷」，約 0.1 秒），代理檔若被刪掉會重建。`fallback` 與 `unsupported` 不寫入紀錄；強制走代理檔的結果也不寫入。紀錄損壞時忽略並重新測速。
- 每次啟動會清掉快取資料夾內超過 24 小時的 `*.partial.mov` 與 `*.json.tmp`（中斷執行的殘留），不動其他檔案。
- 第一次測速若判定為代理檔，會再量一次，兩次取最佳值（紀錄的 `runs` 保存兩次結果，cli 印「量兩次」）。直接播放的判斷不量第二次。
- 結果物件的 `source`（色彩標記、範圍、旋轉）一律來自原檔。代理檔不保證保留這些資訊，App 匯出必須用 `originalPath`。
- 代理檔以 `-noautorotate` 轉檔，旋轉資訊不在代理檔內，App 要套用 `source.rotation`。

## 要人工看的項目

| 項目 | 做法 |
|---|---|
| 色彩是否被二次轉換 | `npm run patches` 後用「數位測色計」取色，和頁面上的表格比對（不是比對色塊上的標示文字） |
| 螢幕 10-bit 呈現 | 看漸層有沒有色階斷裂。程式讀回只能證明 GPU 內部，證明不了面板 |
| 長時間播放 | MacBook Air 沒有風扇。跑 `npm test -- --seconds=600`（先用 `npm run patterns -- 600` 產生長片段），看掉幀是否在後段變多 |

## 樣片

- 實拍檔只放本機。**不要提交進這個公開倉庫**（檔案內可能有機身序號與 GPS）。
- 結果 JSON 會含**原始檔名**（可能含客戶名稱）、**執行日期**，以及 **GPU、顯示器（P3／HDR、色深）與機器（CPU、記憶體、系統版本）**細節。機型、尺寸、位準、編碼與時間也在內。提交前請逐一檢查，必要時先刪除。
- 需要的樣片：Canon（CR3、CR2）、Sony（ARW 各壓縮模式）、Nikon（NEF，含 HE／HE*）、Fujifilm（RAF 無壓縮／壓縮）；影片為各家 Log 的原始檔。

## 已知限制

- Homebrew 的 LibRaw 正式版**開不了 Nikon HE／HE\***，使用 PATH 上的 LibRaw 時這些檔案會 FAIL。快照版（見「建置 LibRaw 快照版」）的更新記錄列出 Z6 III、Z8、Z9、Zf 支援 HE／HE\*，但**我們還沒有用任何實拍 HE 檔測過**，不能宣稱已支援。
- `build-libraw.sh` 目前只在 Linux 上跑過；macOS（Apple clang + libomp、jpeg-turbo、keg-only 路徑）尚未實測。
- 較新的機身也可能需要快照版。
- 影片量測取前 10 秒的解碼速度，不含色彩處理與顯示。
- `npm run patterns -- 600` 產生的 600 秒片段約需 20 GB 可用磁碟空間。
- RAW 量測只用合成 DNG 跑過，沒有用任何實拍 RAW 驗證。
- 尚未準備：打包後在乾淨機器安裝、色卡 ΔE00（需要拍 ColorChecker）、原生共享紋理路徑。

## 目前在雲端環境確認過的事

Linux、軟體 GPU，**不代表 Mac 結果**：

- ACES 2.0 由 OCIO 轉成 WGSL 後，和 OCIO CPU 結果一致（10-bit 碼值差：一般取樣最大 0.13、壓力取樣最大 1.47）。
- 10-bit 讀回四種測試片段誤差小於 0.5 碼值。
- 播放掉幀測試的程式能跑；數值沒有意義。

## 授權（P0 使用）

| 元件 | 授權 | 備註 |
|---|---|---|
| Electron | MIT | 內含 Chromium 的多種授權 |
| FFmpeg | LGPL 2.1+ 或 GPL | Homebrew 版是 GPL，**只能用於測試**；產品需自建 LGPL 版 |
| LibRaw | LGPL 2.1 或 CDDL | |
| OpenColorIO | BSD-3-Clause | 只用來產生著色器 |
| ACES 2.0 轉換 | Apache-2.0 | 著色器檔頭附聲明 |
| naga、glslang | 開源 | 只在產生著色器時使用 |
| HEVC、ProRes | 專利／商標授權另計 | 公開散佈前需法律確認 |

授權欄是整理用清單，未逐一核對原始授權文件。

## 重新產生 ACES 2.0 著色器

`aces2/shader.wgsl` 與 `samples.json` 已提交，Mac 上不需要重做。要重做時需 Python（`opencolorio`、`numpy`）、`glslangValidator`、`naga`：

```bash
python3 p0/aces2/build.py
```
