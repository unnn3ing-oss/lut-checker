# 本機調色工具：媒體解碼與架構可行性研究

研究日期：2026-12-21。僅做研究，未修改任何儲存庫、未發佈任何內容。

## 標記方式

- 【查證】本次直接讀過原始來源（規格、原始碼倉庫文件、MDN 相容資料、套件登錄檔），附網址。
- 【二手】只看到搜尋摘要、部落格、issue 或論壇內容。**視為未查證**。
- 【推論】未查證。依工程經驗推斷或自行計算，需以技術驗證確認。

限制：本環境無法連上 `www.libraw.org` 與 `www.ffmpeg.org`（網路網域未開放）。LibRaw 與 FFmpeg 的內容改讀 GitHub 上的官方倉庫。本次沒有在任何瀏覽器或硬體上實測。

---

## 0. 結論

1. **建議架構：Electron 桌面版＋原生解碼行程（LibRaw＋FFmpeg LGPL 版＋系統硬體解碼）＋自寫 WebGPU 色彩管線**。色彩核心與介面寫成可在純網頁執行，網頁版保留為「一般影像＋LUT 檢查」的輕量版。
2. **這個建議有前提**：技術驗證 S1（原生影格進 WebGPU 的色彩正確性與效能）必須通過。不通過就改走備案（見 4.4）。
3. **純網頁做不到需求全貌**。原因是 10-bit 影格可能拿不到像素、ProRes／DNxHR／MXF 沒有原生路徑、HEVC 取決於硬體、Safari／Firefox 沒有檔案選取 API、寬色域與 HDR 畫布各家不一。
4. **最大風險**：(a) 10-bit 影像在瀏覽器層被隱性轉換或降階；(b) 原生到畫面的影格傳輸頻寬；(c) 廠商 RAW 影片 SDK 授權；(d) HEVC 專利與 ProRes 授權；(e) 較新相機 RAW（Nikon HE／HE*、JPEG XL 的 ProRAW）需要很新或額外建置的函式庫。

**需要使用者決定、會改變結論的事**：只做 macOS，還是要含 Windows？是否公開散佈或收費？實際會用到哪些機身與拍攝格式？若只做 macOS 且自用，原生 Swift／Metal 會比 Electron 更好（見 4.2）。

---

## 1. 靜態影像格式

### 1.1 現有工具的起點

現有 `index.html` 用 `createImageBitmap`（`colorSpaceConversion:'default'`）加 8-bit 2D canvas 處理照片，只收 sRGB JPEG／PNG，長邊縮到 2048 px。【查證：本機讀取倉庫原始碼】這條路徑不能延伸到 RAW、Log 或高位元深度，色彩管線要重寫。【推論】

### 1.2 格式對照

| 格式 | 建議解碼器 | 授權 | 重點 |
|---|---|---|---|
| JPEG | 平台解碼（ImageDecoder／OS），備援 libjpeg-turbo | BSD 類【推論】 | 必須自己讀 ICC，不可讓瀏覽器默默轉色 |
| PNG 8/16 | 16-bit 用 libpng／zlib 系自行解碼 | 寬鬆【推論】 | 經 2D canvas 會降為 8-bit【二手】[1] |
| TIFF 8/16/32f | libtiff（原生）或 UTIF.js | libtiff 寬鬆、UTIF MIT【推論】 | Chromium 不原生顯示 TIFF【推論】 |
| HEIC | 優先用系統解碼（ImageIO／WIC），備援 libheif＋libde265 | libheif 為 LGPL（倉庫 COPYING 為 v3）【查證】[2] | 瀏覽器只有 Safari 17+ 原生支援【二手】[3]；HEVC 專利另計 |
| AVIF | 平台解碼，高位元用 libavif＋dav1d | BSD 類【推論】 | 10/12-bit 經 WebCodecs 可能拿到 `format: null`【二手】[4] |
| WebP | 平台解碼 | BSD【推論】 | 只有 8-bit【推論】 |
| EXR | OpenEXR（原生或 WASM） | BSD-3【查證】[5] | 場景線性 float，需顯示轉換；DWAA／PIZ 等壓縮都要測【推論】 |
| DPX | 自寫解析器（SMPTE 268）或 FFmpeg | 自有／LGPL【推論】 | 10-bit packing 與位元序有多種變體；標頭的 transfer 常不可信，要能手動指定【推論】 |

### 1.3 相機 RAW

**LibRaw** 是主力。授權可選 LGPL 2.1 或 CDDL 1.0。【查證】[6] 部分外部去馬賽克演算法移到另外的 demosaic pack，官方不維護。【查證】[7]

版本狀態：【查證】[8]

- 0.22（2025-12-25）：DNG 1.7 含 JPEG XL（需整合 Adobe DNG SDK 1.7.x）；新增多款機身。
- 202611 快照（2026-11-04）：新增 **Nikon HE／HE\*** 解碼（Z6 III、Z8、Z9、Zf），三階段解碼，每輸出像素約多需 8 bytes，45 MP 約需 400 MB 中間緩衝。另新增 Canon R6 III、C50，Sony A7M5、A7RM6、FX2，Nikon Z5 II、ZR 等。
- 202611 是**快照版，不是正式版**。HE 支援需要採用快照並自行建置與回歸測試。【推論】
- 上述清單未寫 Z5 II、ZR 的 HE 支援，實機檔案要另外驗。【推論】

| RAW | LibRaw 路徑 | 注意 |
|---|---|---|
| Sony ARW | 支援 | 新壓縮模式要逐機身測【推論】 |
| Canon CR2／CR3 | CR3 支援（0.21 起有 filmrolls 等）【查證】[8] | C-RAW 有損模式要測【推論】 |
| Nikon NEF | 一般 NEF 支援；HE／HE* 需 202611 快照【查證】[8] | 舊版會拒絕 HE【二手】[9] |
| Fuji RAF（X-Trans） | 支援，有獨立的 6×6 CFA 資料與 X-Trans 回呼【查證】[10] | 壓縮與無損壓縮都要測 |
| OM／Olympus ORF、Panasonic RW2 | 支援 | 202611 改了 Panasonic tile layout【查證】[8]；高解析模式要測 |
| DNG（一般） | 支援 | 浮點、Deflate、8-bit 有額外相依【查證】[11] |
| Apple ProRAW | 無損 JPEG 型可解；**JPEG XL 型需 DNG SDK 1.7／1.7.1**【查證】[11] | DNG SDK 授權與 WASM 建置可行性【推論】待驗。macOS 可改走 Core Image【推論】 |

**去馬賽克品質**：LibRaw 的 `user_qual` 有 linear、VNG、PPG、AHD（預設退回值）、DCB、DHT、Modified AHD。【查證】[10] 預覽建議用半尺寸或快速法，停格與 100% 檢視再跑高品質。要更好的 RCD／AMaZE／Markesteijn 可看 librtprocess（源自 RawTherapee）【查證】[12]；它的授權**本次未確認**，一般認知是 GPL-3【推論】，閉源散佈前必須查清楚。

**相機色彩矩陣**：LibRaw 提供 `cam_xyz`（依內建各機型資料）與 `rgb_cam`；`use_camera_matrix` 控制是否採用檔內色彩資料；`output_color` 可選 raw、XYZ、ACES、Rec.2020 等，`gamm` 可設線性。【查證】[10] 建議做法【推論】：

- 只讓 LibRaw 做解包、黑白位準、去馬賽克，輸出**相機原生線性 16-bit**；白平衡與矩陣在自己的 GPU 管線做，才能即時調 WB。
- DNG 使用檔內雙光源矩陣依色溫內插；非 DNG 的內建矩陣通常是單一光源，極端色溫下與原廠或 Lightroom 會有差異。
- 不要宣稱「與相機直出或原廠軟體一致」。那需要原廠色彩科學，LibRaw 沒有。

**記憶體（45 MP，自行計算）**【推論】：CFA 16-bit 約 90 MB；LibRaw 4 通道 16-bit 約 360 MB；GPU `rgba16float` 一層約 360 MB；`rgba32float` 約 720 MB。節點式調色保留多層中間結果時會超過數 GB，必須用代理解析度加分塊。

**WebGPU 限制**：預設 `maxTextureDimension2D` 8192、`maxBufferSize` 256 MiB、`maxStorageBufferBindingSize` 128 MiB。【查證】[13] 61 MP（寬約 9500 px）與 100 MP 超過預設值，需向 adapter 要求更高上限或分塊。【推論】

**WASM 版 LibRaw**：`libraw-wasm` 1.6.0（外層 ISC）、`@colorhythm/libraw-wasm` 1.1.1（外層 MIT）。【查證：npm 登錄檔】[14][15] 內含的 LibRaw 版本未確認，不要假設有 HE 支援。WASM 版速度通常明顯慢於原生多執行緒，倍率需實測。【推論】

**macOS 替代路徑**：Core Image `CIRAWFilter`。RAW 9 需 macOS 27，且要明確指定版本，支援清單要在執行期檢查。【二手】[16][17] 色彩結果與 LibRaw 不同，且版本升級會改變外觀，專案檔要記錄解碼器版本。【推論】

---

## 2. 影片格式

### 2.1 一般編碼

| 格式 | 瀏覽器路徑 | 原生路徑 | 備註 |
|---|---|---|---|
| H.264 8-bit 4:2:0 | WebCodecs 可 | 硬體／FFmpeg | 最穩 |
| H.264 10-bit 4:2:2（XAVC S-I、XAVC-I） | 不可靠【推論】 | 多數只能軟解；Apple silicon、RTX 50 有硬解【二手】[18] | 4K 軟解是效能風險 |
| HEVC 8/10-bit | 取決於 OS 與硬體，無軟解保底（Windows）【二手】[19] | VideoToolbox／D3D11VA／FFmpeg | Firefox 134（Win）起陸續支援播放【二手】[20]；WebCodecs 路徑需實測 |
| AV1 | WebCodecs 多數可【推論】 | dav1d／硬體 | 免權利金目標格式 |
| VP9 | WebCodecs 多數可【推論】 | 同左 | 10-bit profile 2 有同樣的 null format 問題【二手】[4] |
| ProRes 422／4444 | WebCodecs 無原生支援【二手】[21]；Mediabunny 有外掛解碼器【查證】[22] | macOS VideoToolbox；Windows FFmpeg | Apple 表示 FFmpeg 類為未授權實作【二手】[23] |
| DNxHD／DNxHR | 無【推論】 | FFmpeg `dnxhddec`【查證：原始碼存在】[24] | |

### 2.2 容器與 XAVC

- MP4／MOV／MKV／WebM／TS 可用 Mediabunny（MPL-2.0【二手】）在網頁端拆封。文件清單**沒有 MXF**。【查證】[22]
- MXF：FFmpeg 有 `mxfdec`。【查證：原始碼存在】[25] Sony、Canon、ARRI 的 MXF 變體與色彩中繼資料要逐一測。【推論】
- XAVC 不是單一編碼：XAVC-I／XAVC S-I 是 H.264 Intra 10-bit 4:2:2，XAVC HS 是 HEVC，XAVC S 依模式而定。【推論】
- **Log 與色彩中繼資料**：S-Log3、C-Log、V-Log、F-Log、N-Log 常無法由標準 nclc／VUI 欄位判斷，需讀廠商中繼資料或讓使用者指定輸入色彩空間。介面必須顯示「偵測值／使用者指定值」。【推論】

### 2.3 相機 RAW 影片

| 格式 | SDK | 可行性 |
|---|---|---|
| Blackmagic BRAW | 官方 SDK 免費，支援 Mac／Win／Linux【二手】[26] | 原生可行；散佈條款與終止條款須讀下載時的授權【二手】[27] |
| RED R3D（含 R3D NE） | 官方 SDK，Mac／Win／Linux【二手】[28] | 原生可行；SDK 檔案不可放進公開倉庫【二手】[27]；與 GPL 元件併用有疑慮 |
| ARRIRAW／ARRICORE | ARRI Image SDK【二手】[29] | 原生可行，需接受授權；新格式支援要確認最新版 |
| Sony X-OCN | 需加入 Sony 授權計畫取得 SDK【二手】[30] | 短期視為**不支援** |
| ProRes RAW | macOS 走 VideoToolbox；FFmpeg 8.0 起有解碼器、9.0 起接 VideoToolbox 硬解【查證】[31]；Apple 官方第三方授權需洽 Apple【二手】[23] | 能解出影像不等於顯色正確，還原需相機端處理參數【推論】 |

四家 RAW SDK 都是原生函式庫，**無法用於純網頁**（未見 WASM 版本）。【推論】第一版建議明列「不支援」，之後以可選外掛行程接入，BRAW 優先。

---

## 3. 瀏覽器能力

版本資料取自 MDN browser-compat-data 8.1.14（2026-12-17）。【查證】[32] 表中 OS 差異若該資料未註明，另以標記說明。Windows 沒有 Safari。

| 能力 | Chrome／Edge（Win、mac） | Safari（mac） | Firefox（Win、mac） |
|---|---|---|---|
| WebCodecs VideoDecoder | 94 | 16.4 | 130 |
| ImageDecoder | 94 | 27.3 | 133 |
| WebGPU | 113 起 | 26 | 141 起僅 Windows（BCD）；Apple Silicon mac 於 145／147 開放【二手】[33] |
| importExternalTexture | 有 | 26 | 144，僅 Windows |
| float32-filterable | 有 | 無 | 無 |
| WebGPU canvas toneMapping（HDR） | 129 起（mac、Win、ChromeOS） | **BCD 標無**；有二手報告稱可用，需實測 | 無 |
| 2D canvas `colorSpace` | 92 | 15.2 | 旗標後，且不做轉換 |
| 2D canvas `colorType: float16` | 137 | 無 | 無 |
| WebGL `drawingBufferStorage`（float 後備緩衝） | 122 | 無 | 無 |
| Float16Array | 135 | 18.2 | 129 |
| File System Access 選取器（開檔／資料夾／存檔） | 86 | **無** | **無** |
| OPFS | 86 | 15.2（`createWritable` 26） | 111 |
| WASM memory64 | 133 | 27.3 | 134 |
| 寬色域 | 有 | 有 | Firefox 不支援寬色域顯示（`color-gamut: p3` 恆為 false） |

### 3.1 儲存與記憶體

- 配額：Chromium 單一來源最多磁碟 60%；Firefox best-effort 為磁碟 10% 與 10 GiB 取小；Safari 瀏覽器約 60%。【查證】[34]
- wasm32 線性記憶體上限 4 GB；memory64 可突破但效能與函式庫建置需驗證。【推論】
- ffmpeg.wasm：官方核心 `@ffmpeg/core` 授權是 **GPL-2.0-or-later**【查證：npm】[35]；常見 2 GB 檔案限制，WORKERFS 可讀大檔但輸出仍受記憶體限制【二手】[36]；多執行緒需 SharedArrayBuffer（跨來源隔離），無硬體解碼【推論】。**不建議作為主解碼路徑**。

### 3.2 WebCodecs 會不會給真正的 10-bit 影格、有沒有隱性轉色

**結論：不保證。這是純網頁路線最大的不確定點。**

- 規格定義了 I420P10／P12 等格式。【查證】[37]
- 若影格 `format` 為 `null`，不指定目標格式的 `copyTo()` 會丟 `NotSupportedError`；指定目標時只接受 RGBA／RGBX／BGRA／BGRX（8-bit）。【查證】[37]
- 轉 RGB 時目標色域只能是 `srgb` 或 `display-p3`（預設 srgb）。【查證】[37]
- `importExternalTexture` 會把影格**轉換**到 `colorSpace` 指定的色彩空間（預設 sRGB），超出 0–1 的值可能保留。【查證】[13] 矩陣、轉移函數由瀏覽器處理，調色工具無法控制。
- 多個回報指出 Chrome 的硬解 10-bit HEVC／AV1／VP9 影格 `format` 為 `null`。【二手】[4] WebKit 曾有同類問題，修補中或已合併。【二手】[38]
- 未指定色彩資訊時，規格預設把 YUV 影格視為 Rec.709。【查證】[37] 所以 Log 素材的中繼資料不能依賴瀏覽器。

---

## 4. 架構選項

### 4.1 比較

| 項目 | 純網頁 PWA | Tauri | Electron | 原生 Swift／Metal | 網頁＋本機輔助服務 |
|---|---|---|---|---|---|
| 解碼範圍 | 窄 | 寬 | 寬 | 寬（Apple 框架＋LibRaw／FFmpeg） | 寬 |
| 色彩一致性 | 受瀏覽器影響 | mac 用 WKWebView、Win 用 WebView2，兩套行為 | 單一 Chromium 版本，可鎖定 | 最佳（僅 mac，EDR、ColorSync） | 受使用者瀏覽器影響 |
| 大影格傳輸 | 不適用 | IPC 是瓶頸 | 有共享紋理（實驗性） | 零拷貝 | HTTP／WebSocket 是瓶頸 |
| 跨平台 | 是 | 是 | 是 | 否 | 是 |
| AI 連接 | 弱（分頁無法當伺服器） | 佳 | 佳 | 佳 | 佳 |
| 散佈 | 最簡單 | 小安裝檔、需簽章 | 大安裝檔、需簽章 | 簽章公證 | 兩件要裝，最麻煩 |
| 維護 | 低 | 中（Rust＋兩種 webview） | 中（頻繁升版） | 單平台低，跨平台等於重寫 | 高 |

依據：

- Tauri IPC：二手量測 10 MB 二進位約 80 ms（p50）[39]，約 125 MB/s。一幀 3840×2160 `rgba16float` 約 66 MB，24 fps 需約 1.6 GB/s；即使傳 4:2:2 10-bit 平面也約 800 MB/s（計算【推論】）。差一個數量級，影片播放不能走這條。替代做法是把原生 wgpu 面墊在透明 webview 下，屬社群做法、各平台疊層行為不同。【二手】[40]
- Electron `sharedTexture`：可把平台 GPU 紋理匯入成 `VideoFrame`，格式含 `rgbaf16`、`p010le`、`nv12`、`nv16`，可帶 colorSpace；**標示為實驗性**，介面可能變動。【查證】[41][42]
- 本機輔助服務：Chrome 142 起公開網站連 localhost 需使用者授權（含 WebSocket）【二手】[43]；BCD 顯示 145 起有 `loopback-network` 權限。【查證】[32]

### 4.2 建議與理由

**Electron＋原生解碼 utility process＋WebGPU**

理由：

1. 可用原生 LibRaw、FFmpeg、系統硬解、廠商 SDK，檔案不離開本機。
2. 沿用現有網頁程式（LUT 解析、四面體插值、介面稿），色彩管線只寫一套 WGSL。
3. mac 與 Windows 用同一個 Chromium 版本，色彩行為可鎖版、可回歸測試。
4. `sharedTexture` 提供原生影格直達 GPU 的可能路徑。
5. MCP 伺服器可直接放在主行程。

代價：安裝檔大、需跟進 Chromium 安全更新、依賴實驗性 API、色彩仍受 Chromium 合成器影響。

若確定只做 macOS：改選 Swift／Metal。ProRes、HEVC 4:2:2、ProRAW、EDR 都由系統處理，授權風險最低。代價是放棄現有網頁程式與 Windows。

### 4.3 色彩管線原則【推論】

- 解碼端只輸出**原始碼值**（YUV 平面、相機線性 RGB），附明確的色彩描述；不做任何隱性轉換。
- YUV→RGB、range 展開、輸入轉換、工作空間、調色、顯示轉換全部在自己的 shader。
- 不使用 `importExternalTexture` 做準確路徑，改把平面上傳為一般紋理（`p010`／`rgbaf16` 共享紋理的匯入行為需 S1 確認）。
- 中間緩衝最低 `rgba16float`。
- 畫面只是監看近似值。準確性以「匯出或讀回的數值」對照參考實作（OCIO 等）驗證；螢幕校色另外處理。

### 4.4 備案

| S1 結果 | 做法 |
|---|---|
| 通過 | 照建議 |
| 效能不足、色彩正確 | 影片用代理解析度播放，停格走全精度 |
| 色彩不可控 | 原生 wgpu 繪圖面＋網頁介面（Tauri 或自寫原生模組），或 mac 版改 Swift |

### 4.5 AI 協作調色

- 在本機提供 MCP 伺服器，工具操作**參數**而非像素：讀取素材中繼資料、讀取直方圖／波形／色彩統計、設定 CDL、曲線、HSL、LUT、建立版本、比較、復原。【推論】
- 調色狀態用可序列化 JSON（非破壞性），AI 與人的修改走同一套指令與復原堆疊。
- 預設只回傳數值統計。**傳縮圖給雲端模型等於檔案內容離開本機**，必須是使用者明確開啟、每次可見的選項；移除 GPS 等中繼資料。
- 只監聽 stdio 或 127.0.0.1 加權杖；不提供任意路徑讀寫工具；檔名與中繼資料視為不可信輸入。
- 同類先例：社群已有多個 DaVinci Resolve MCP 伺服器。【二手】[44]

### 4.6 授權與專利（非法律意見，公開散佈前需律師確認）

- **FFmpeg**：預設 LGPL 2.1+；`--enable-gpl`（含 x264、x265）會變 GPL；`--enable-nonfree` 的成品**不可散佈**。【查證】[45] 做法：自建 LGPL 版、動態連結、附授權與對應原始碼。
- **LibRaw**：選 CDDL 或 LGPL 2.1。【查證】[6]
- **HEVC**：Access Advance 已接手 Via LA 的 HEVC/VVC 池（改名 VCL Advance，仍為獨立池），另有 HEVC Advance。軟體產品費率各二手來源不一，並有 2027 年起的折扣調整。【二手】[46] 只用系統／硬體解碼器、不隨附軟體 HEVC 解碼器可降低曝險，但不保證免責。【推論】H.264 另有專利池。【推論】
- **ProRes**：Apple 有授權產品清單，並聲明 FFmpeg 類實作未授權。【二手】[23] mac 走 VideoToolbox；Windows 版若用 FFmpeg 要在文件揭露；不使用「ProRes」暗示認證。
- **廠商 RAW SDK**：各自的 EULA，通常不可與開源倉庫混放；做成獨立可選外掛。
- **Adobe DNG SDK**：另有授權條款，本次未查。【推論】

---

## 5. 投入前的技術驗證（依序）

測試素材一律用使用者自己的實拍檔，加上可產生的漸層與色塊測試圖。「參考值」指 FFmpeg（明確指定矩陣與 range）、LibRaw 原生 CLI、OCIO 或 DaVinci Resolve 的輸出。以下門檻是建議值【推論】，可調整。

| # | 驗證項目 | 通過 | 失敗 |
|---|---|---|---|
| S1 | Electron：原生解碼 10-bit 漸層 → `p010le`／`rgbaf16` 共享紋理 → WebGPU → 讀回。Win＋mac | 讀回與參考值誤差 ≤1 個 10-bit 碼值；階調數證明非 8-bit；4K 10-bit 24 fps 連播 60 秒掉幀 <1% | 出現無法關閉的轉色或 8-bit 量化；或掉幀 ≥1% |
| S2 | 純網頁 WebCodecs：各瀏覽器對 H.264／HEVC Main10／AV1／VP9 p2 的 `format` 與 `copyTo` | 拿到原生平面且誤差 ≤1 碼值 | `format: null` 或被轉色。該組合標為「僅預覽、不可判色」 |
| S3 | RAW 覆蓋：每款實際機身、每種壓縮模式（含 HE／HE*、X-Trans、ProRAW JXL）至少 3 檔 | 全部開得起來；黑白位準正確；線性輸出與 LibRaw CLI 一致；矩陣下色卡平均 ΔE00 <5（相對參考轉檔） | 任一主力機身無法開啟或明顯偏色 |
| S4 | RAW 效能與記憶體（45 MP、61 MP） | 嵌入預覽 <200 ms；半尺寸顯影 <1 秒；全尺寸 <4 秒；調參 ≥30 fps（代理）；峰值記憶體 <4 GB；連開 200 張不崩潰 | 超標且分塊無法解決 |
| S5 | 4:2:2 10-bit 影片解碼（XAVC-I、HEVC 4:2:2、ProRes 422 HQ、DNxHR HQX） | 目標機器上 4K 24p 即時，或 1/2 代理即時且停格全精度 | 連代理都無法即時 |
| S6 | 色彩轉換正確性：S-Log3、C-Log3、V-Log、N-Log 等 → Rec.709 | GPU 結果與 OCIO／官方公式比較，最大誤差 ≤1/1023 | 超標 |
| S7 | 顯示路徑：sRGB、P3、HDR 螢幕上顯示色塊，用儀器或系統取色比對 | SDR 色塊與預期相符（儀器 ΔE00 <2）；HDR 支援與否能被正確偵測 | 發生二次色彩管理。HDR 功能延後 |
| S8 | 授權清點：FFmpeg 建置旗標、相依授權、HEVC／ProRes 立場、各 RAW SDK EULA | 有書面清單，每項可散佈或明確排除 | 有無法遵守的必要元件 |
| S9 | 打包：簽章、公證、內含原生模組的安裝檔在乾淨的 mac 與 Win 上執行 | 兩邊安裝即用 | 需手動安裝相依或被系統阻擋 |
| S10 | AI 連接：MCP 客戶端讀統計、改參數、復原 | 操作可見、可復原；未開啟時沒有任何像素資料傳出（抓包確認） | 有未告知的資料外流 |
| S11 | MXF 與 Log 中繼資料偵測 | 實拍檔的色彩空間偵測正確，或明確標示「未知」要求指定 | 誤判且未提示 |

順序理由：S1 決定架構，S3 與 S5 決定格式承諾，S8 決定能否散佈。S1–S3 通過前不要開始做完整介面的接線。

建議支援分級（寫進產品文件）：**A** 可判色（通過數值驗證）、**B** 僅預覽、**C** 不支援。需求中的「可放上 RAW、log 及多數主流檔案看預覽」可由 A＋B 達成；不要對 B 級宣稱色彩準確。

---

## 來源

1. https://dev.to/maria_lise_c703a0ac28a32c/4-client-side-image-webgl-bugs-converting-photos-into-opengldirectx-normal-maps-49kg
2. https://github.com/strukturag/libheif/blob/master/COPYING
3. https://caniuse.com/heic
4. https://github.com/Brooooooklyn/webcodecs-node/issues/126
5. https://github.com/AcademySoftwareFoundation/openexr/blob/main/LICENSE.md
6. https://github.com/LibRaw/LibRaw/blob/master/COPYRIGHT
7. https://github.com/LibRaw/LibRaw/blob/master/README.md
8. https://github.com/LibRaw/LibRaw/blob/master/Changelog.txt
9. https://github.com/pdcgomes/redlamp/issues/168
10. https://github.com/LibRaw/LibRaw/blob/master/doc/API-datastruct.html
11. https://github.com/LibRaw/LibRaw/blob/master/README.DNGSDK.txt
12. https://github.com/CarVac/librtprocess
13. https://gpuweb.github.io/gpuweb/ （原始檔 https://github.com/gpuweb/gpuweb/blob/main/spec/index.bs ）
14. https://www.npmjs.com/package/libraw-wasm
15. https://www.npmjs.com/package/@colorhythm/libraw-wasm
16. https://developer.apple.com/videos/play/wwdc2026/305/
17. https://developer.apple.com/forums/thread/856323
18. https://helpx.adobe.com/premiere/desktop/get-started/technical-requirements/hardware-accelerated-decoding-and-encoding.html 、 https://pcserverandparts.com/news/best-computer-for-video-editing-2026/
19. https://webcodecsfundamentals.org/datasets/codec-analysis-2026/ 、 https://github.com/gmh5225/awesome-enable-chromium-hevc-hardware-decoding
20. https://github.com/mdn/content/pull/38436
21. https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API/Codec_selection
22. https://github.com/Vanilagy/mediabunny/blob/main/docs/guide/supported-formats-and-codecs.md
23. https://support.apple.com/118584
24. https://github.com/FFmpeg/FFmpeg/blob/master/libavcodec/dnxhddec.c
25. https://github.com/FFmpeg/FFmpeg/blob/master/libavformat/mxfdec.c
26. https://www.blackmagicdesign.com/products/blackmagicraw
27. https://github.com/blazejkustra/uncut/issues/201
28. https://www.reddigitalcinema.com/download/r3d-sdk
29. https://www.arri.com/en/learn-help/learn-help-camera-system/tools/legacy-software
30. https://pro.sony/s3/2026/10/28072308/Sony_X-OCN_WhitePaper_v3.1.pdf
31. https://github.com/FFmpeg/FFmpeg/blob/master/Changelog
32. https://github.com/mdn/browser-compat-data （套件 @mdn/browser-compat-data 8.1.14）
33. https://github.com/gpuweb/gpuweb/wiki/Implementation-Status
34. https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria
35. https://www.npmjs.com/package/@ffmpeg/core
36. https://github.com/ffmpegwasm/ffmpeg.wasm/issues/623 、 https://github.com/ffmpegwasm/ffmpeg.wasm/discussions/516
37. https://www.w3.org/TR/webcodecs/ （原始檔 https://github.com/w3c/webcodecs/blob/main/index.src.html ）
38. https://github.com/WebKit/WebKit/pull/80933
39. https://github.com/DuhItzAniket/SONARITHM/pull/101
40. https://github.com/VED2107/nova/blob/main/docs/adr/0002-video-rendering-in-tauri.md 、 https://github.com/jon-kloss/Atlas/issues/11
41. https://github.com/electron/electron/blob/main/docs/api/shared-texture.md
42. https://github.com/electron/electron/blob/main/docs/api/structures/shared-texture-import-texture-info.md
43. https://developer.chrome.com/blog/local-network-access
44. https://pypi.org/project/resolve-mcp/
45. https://github.com/FFmpeg/FFmpeg/blob/master/LICENSE.md
46. https://www.businesswire.com/news/home/20260707864649/en/Access-Advance-Welcomes-Wave-of-New-Licensees-to-the-HEVC-Advance-Patent-Pool 、 https://ipfray.com/access-advance-via-la-position-multimedia-patent-pools-for-further-growth-with-price-stability-offer-regionalization-for-more-standards/
