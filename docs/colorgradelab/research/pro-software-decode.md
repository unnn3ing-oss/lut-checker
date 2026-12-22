# 專業軟體的解檔做法（2026-12-22，網路搜尋）

多數只讀到搜尋摘要，未逐頁核對；部落格與論壇內容屬二手資料。Capture One 沒有查到。

## 做法

| 軟體 | 做法 | 來源 |
|---|---|---|
| Final Cut Pro | 背景轉代理（ProRes 422 Proxy 或 HEVC，原尺寸 12.5–100%），可切「代理優先」 | [frame.io](https://workflow.frame.io/guide/fcpx-proxies) |
| DaVinci Resolve | Optimized Media 與 Proxy Media 兩套；時間軸可降為 1/2 解析度 | [frame.io](https://workflow.frame.io/guide/resolve-proxies) |
| Premiere | 硬解開關；Apple Silicon 支援 10-bit 4:2:2（Adobe 各頁對最低晶片說法不一） | [Adobe](https://helpx.adobe.com/premiere/desktop/get-started/technical-requirements/hardware-accelerated-decoding-and-encoding.html) |
| Compressor 4.6 起 | 支援解碼 10-bit 4:2:2 H.264 | [Apple](https://support.apple.com/en-gu/102745) |
| Lightroom Classic | 先用內嵌預覽；Smart Preview；Camera Raw 快取 | [Adobe](https://helpx.adobe.com/lightroom-classic/kb/optimize-performance-lightroom.html) |

## 對 XAVC S 失敗的影響

已確認的只有：**FFmpeg 的 VideoToolbox 路徑**在 M1 上解不開實拍 XAVC S。
FFmpeg 有同樣錯誤訊息的回報（[#9713](https://lists.ffmpeg.org/pipermail/ffmpeg-trac/2022-April/061638.html)，只發生在部分 H.264 檔）。
Apple 原生路徑（AVFoundation／VideoToolbox）能不能硬解，**尚未測**。

## 解檔策略

三種都做，**代理檔優先**（軟解是它的前置步驟，原生硬解之後當加速）。開檔時的自動選擇尚未實作。

1. 開檔時實際試解前幾格，依序選：原生硬解 → 軟解 → 代理。不只看編碼名稱。
2. 代理：背景產生 10-bit、半解析度（ProRes Proxy／LT），保留原 Log 與色彩標記；匯出一律讀原檔。
3. RAW 分段：內嵌預覽 → 半尺寸 → 全尺寸，並快取結果。
