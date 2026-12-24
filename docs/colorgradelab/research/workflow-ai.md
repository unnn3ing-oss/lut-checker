# 照片＋影片共用調色工具：流程、功能範圍、交換格式、QA 與 AI 協作研究

研究日期：2026-12-21

## 0. 標記方式與限制

- 【查證】有來源網址。注意：本次只讀到搜尋結果摘要，未能開啟原文。`modelcontextprotocol.io`、`docs.acescentral.com` 在本環境網路政策下無法抓取（需在 session 網路設定中允許），其他網站之後未再嘗試抓取。實作前請回讀原文。
- 【二手】只有部落格、論壇等非官方來源。
- 【判斷】調色師／產品工程師的專業判斷或推論。
- 【常識】一般公開知識，本次未另行查證。

## 1. 結論與建議（先看這裡）

1. 【判斷】分兩層儲存調色：**素材層**（解碼、Input Transform、白平衡、曝光、鏡頭匹配，每個素材各自一份）與**風格層**（Look，照片與影片共用）。共用的是 Look，不是全部參數。
2. 【判斷】固定處理順序，UI 面板可自由操作但不改變運算順序。可重現、可測、AI 可理解。
3. 【判斷】第一版只做 SDR、Rec.709／sRGB（可選 Display P3 照片輸出）。HDR、RAW 全機型支援、追蹤遮罩放後面。
4. 【判斷】調色文件（版本化 JSON）是唯一真實來源。UI、匯出器、MCP server 都只讀寫它，並共用同一套渲染核心。
5. 【判斷】AI 只能「提案」，不能直接改定稿；數值判斷靠工具算的 scope，不靠模型看圖。
6. 現況落差：目前 `index.html` 是單檔 LUT 檢查台，CSP `default-src 'none'`，預覽走 8-bit canvas、長邊 2048 px、僅 sRGB JPEG/PNG。這是好的驗證工具，但不能直接長成調色管線，需要高位元深度的渲染核心與本機伴隨程序（MCP、影片編解碼）。

## 2. 標準調色流程與運算順序

### 2.1 業界工具實況

| 工具 | 順序特性 | 依據 |
|---|---|---|
| DaVinci Resolve | 節點順序由使用者決定；常見做法 Input Transform → 調色 → Output Transform。色彩管理可用專案層級 RCM，或用 CST 節點顯式放置。LUT 前一個節點必須輸出該 LUT 預期的色彩空間 | 【二手】https://blog.frame.io/2024/10/07/should-you-use-resolve-color-management-or-color-space-transforms-csts/ 、 https://blog.frame.io/2024/01/08/color-management-nodes-davinci-resolve/ |
| Resolve 節點內部順序 | 本次未找到官方說明 | 未查證 |
| Lightroom／ACR | 以 Process Version 凍結演算法（目前 PV6，ACR 15.4 起）。面板內部運算順序 Adobe 未在搜尋結果中公開 | 【查證】https://helpx.adobe.com/camera-raw/using/process-versions.html |
| Capture One | 依內部固定管線套用，與使用者操作順序無關（官方論壇回覆） | 【二手】https://support.captureone.com/hc/de/community/posts/360009400718-C1-image-rendering-Best-order-to-use-adjustment-tools |
| Baselight | 分層堆疊，順序彈性；Base Grade 取代傳統 lift/gamma/gain | 【二手】https://mixinglight.com/color-grading-tutorials/base_grade-video_grade-film_grade-baselight-primary-operations/ 、 【查證】https://www.filmlight.ltd.uk/products/baselight/software-features/grading.php |

可借鏡兩點：Adobe 的 **process version**（舊檔案永遠用舊演算法渲染），以及 Capture One 式固定管線。

### 2.2 建議調色作業流程【判斷】

整理素材與辨識格式 → 色彩管理設定 → 正規化（曝光、白平衡）→ 鏡頭／照片間匹配 → 二級（膚色、天空、主體）→ Look → 輸出轉換檢查 → QA → 匯出 → 匯出後回讀驗證。

### 2.3 建議固定運算管線【判斷】

```
0  decode            位元深度、矩陣、range（full/legal）
1  input_transform   → 場景線性（每素材）
2  technical         鏡頭校正、降噪（後期）
3  exposure_wb       線性域（每素材）
4  to_working        → log 工作空間（如 ACEScct 或 DaVinci Intermediate 類）
5  primary           contrast/pivot、lift-gamma-gain 或 log wheels、CDL
6  curves            RGB／luma
7  hue_curves / hsl
8  secondaries       遮罩＋局部修正
9  look              CDL／LUT／創意預設（共用層，LUT 必須宣告輸入輸出空間）
10 output_transform  tone map＋色域映射＋顯示編碼
11 finishing         銳化、顆粒、暈影
12 encode            抖動、位元深度、色彩標記
```

- JPEG/PNG 這類顯示域素材要做反向轉換進工作空間，寬容度不會因此增加；UI 要標示「顯示域素材」。
- 風格層放在共同工作空間，照片與影片才可能一致。即使如此，RAW 與壓縮 log 影片的雜訊、色彩分離不同，不能保證視覺相同，仍需逐素材匹配。
- 不建議 v1 做節點圖。用固定層堆疊，資料模型保留 `layers[]` 以便日後擴充。

## 3. 功能分級【判斷】

| 功能 | v1（可靠版必備） | 之後 |
|---|---|---|
| Input Transform | sRGB、Rec.709、Display P3、使用者實際相機的 1–2 種 log（明確宣告，可由 metadata 建議、需確認） | 更多 log、RAW（DNG 起）、ACES／OCIO config |
| 一級校正 | 曝光、色溫色偏、對比＋pivot、高光／陰影、黑白位、飽和度 | 自動色調 |
| 色輪／CDL | lift-gamma-gain（或 log wheels）＋ 獨立且數學嚴格的 CDL 節點 | HDR 分區色輪 |
| 曲線 | RGB、各通道、luma | 軟裁切 |
| HSL／Hue 曲線 | 8 色 HSL，或 Hue-vs-Hue／Sat／Lum 擇一組（資料模型用曲線表示） | Lum-vs-Sat、Sat-vs-Sat、色彩扭曲器 |
| LUT | 載入 1D/3D `.cube`、四面體插值、強度、宣告輸入域；沿用現有檢查台 | CLF、shaper LUT、相機轉換 LUT 庫 |
| 遮罩 | 靜態：線性、放射、HSL qualifier | 追蹤、筆刷、AI 主體／天空分割 |
| 匹配 | 參考畫面並排／分割比較、取樣點讀值 | 自動匹配、色卡匹配 |
| Scopes | waveform、RGB parade、vectorscope、histogram、裁切警示 | CIE 圖、3D、nits 波形 |
| False color | 可設定分帶＋圖例 | 相機廠預設 |
| 參考／版本 | 靜帳（still）庫、前後切換、版本、undo/redo | 群組調色、節點圖 |

匹配在 v1 不可省略手動工具；自動匹配可以晚做。

### 3.1 Scopes 刻度

- 10-bit full：0–1023；legal：64–940 對應 0–100%。百分比 = (CV − 64) / 876 × 100。【常識】
- UI 上建議寫「% 訊號」與「code value」。IRE 原是類比單位，僅作別名。【判斷】
- 量測點固定在 output transform 之後；另可切換「工作空間」檢視，且要清楚標示目前量的是哪一段。【判斷】
- vectorscope 要標示矩陣（BT.709），膚色線只是色相參考，不是正確膚色的標準。【判斷】
- HDR 用 nits（PQ）。依 ST 2084 公式換算的 10-bit full 約略值：100 nits≈520、203≈594、1000≈769、4000≈923。【常識／計算】與二手資料的近似裁切點相符：https://mixinglight.com/color-tutorial/hdr-essentials-reading-the-scopes-in-davinci-resolve
- HDR Reference White 為 203 cd/m²（BT.2408）。【查證】https://www.itu.int/dms_pub/itu-r/opb/rep/R-REP-BT.2408-9-2026-PDF-E.pdf
- S-Log3 參考值 0%黑≈95、18%灰≈420、90%白≈598（10-bit）。【二手，需對 Sony 原文】https://leumos.ai/blog/expose-s-log3-correctly
- False color 各廠配色與門檻不同，沒有通用標準；圖例必須寫出數值區間，並標明量測的是輸入 log 訊號還是輸出訊號。【判斷】

## 4. 交換格式

### 4.1 ASC CDL

- 每通道 SOP（slope、offset、power）後接飽和度；v1.2 樣式含兩道 clamp，另有 noClamp 變體。飽和度亮度權重假設 Rec.709 primaries。【查證】https://help.autodesk.com/cloudhelp/2025/ENU/Flame-ColourManagement/files/Autodesk-Colour-Management/Autodesk-CTF-File-Format-Version/Operator-Elements/GUID-8591FA2F-FC79-4C2A-8D46-64F6F43C17F9.html
- 公式【常識】：`v = clamp(in·s + o, 0, 1)^p`；`L = 0.2126R+0.7152G+0.0722B`；`out = clamp(L + sat·(v − L), 0, 1)`。
- CDL 只有 10 個數值。**CDL 不記錄工作色彩空間**，匯出時必須附註（例如寫在 Description），否則套到別的空間結果不同。【判斷】
- 檔案：`.cdl`、`.cc`、`.ccc`，或 EDL 註解。

### 4.2 .cube

- Adobe／Iridas 寫法用 `DOMAIN_MIN/MAX`，Resolve 寫法用 `LUT_3D_INPUT_RANGE`；各軟體對 `DOMAIN_*` 支援不一。【二手】https://forum.blackmagicdesign.com/viewtopic.php?p=232958 、 https://fftrac-bg.ffmpeg.org/ticket/10431
- 【判斷】匯出預設 0–1 域、33 點、不寫非必要標頭；檔名與註解寫明 `輸入空間_to_輸出空間`。
- 【判斷】LUT 無法包含：空間運算（遮罩、清晰度、銳化、降噪、暈影、顆粒）、依素材而定的自動處理。超出輸入域的值會被裁切。

### 4.3 CLF

- XML，ProcessList 內串接 Matrix、LUT1D、LUT3D、Range、Log、Exponent、ASC_CDL 等節點；不處理影像區域。SMPTE ST 2136-1:2026 已發布。【查證】https://docs.acescentral.com/clf/specification/ 、 https://pub.smpte.org/doc/st2136-1/20260226-pub/st2136-1-2026.pdf
- Resolve 列在支援清單，但支援哪些節點未查證。【二手】https://community.acescentral.com/t/list-of-software-and-hardware-currently-supporting-clf/1640
- 【判斷】v1 不必做；第二階段做匯出。

### 4.4 XMP（Adobe crs）

- `crs:` 命名空間存放 Camera Raw 設定。【查證】https://developer.adobe.com/xmp/docs/xmp-namespaces/crs/
- 其他軟體即使讀得到欄位，也缺少 Adobe 的演算法，無法得到相同影像。【二手】https://discuss.pixls.us/t/xmp-sidecar-files/1423/
- Lightroom Classic 另有 `.acr` sidecar 放較重的編輯資料。【查證】https://helpx.adobe.com/au/lightroom-classic/help/create-xmp-acr-files.html
- 【判斷】v1 不承諾 XMP 雙向。最多做「匯入少數基本欄位並標示為近似」。要把 Look 帶進 Lightroom，走「LUT → 使用者在 ACR 建 profile」路線較誠實。不要覆寫使用者既有的 `.xmp`。

### 4.5 到 DaVinci Resolve

- ColorTrace 可匯入 ASC CDL；CDL 匯出有限制（例如 Lum Mix 設定會觸發警告）。【查證，舊版手冊】https://www.steakunderwater.com/VFXPedia/__man/Resolve18-6/DaVinciResolve18_Manual_files/part3055.htm
- EDL＋CDL 靠 reel name 對應。【二手】https://kb.pomfort.com/silverstack/hands-on/creating-dailies/export-to-davinci-resolve/
- 【判斷】建議「Resolve 匯出包」：`look.cube`（工作空間內）、`primary.ccc`、`manifest.json`（色彩空間、節點順序、無法轉移項目清單）、參考靜帳 TIFF。附一張節點擺放說明：CST → CDL → LUT → CST。
- 【判斷】`.drx` 為私有格式，不做。

### 4.6 Sidecar 與預設【判斷】

- 每素材一個 `檔名.ext.grade.json`，含素材雜湊；原檔永不修改。
- 預設（preset）分 `look`（可攜）與 `correction`（素材相依，套用時提示），預設不含曝光與白平衡。
- 引用的 LUT 以 SHA-256 識別，匯出包內含副本（注意第三方 LUT 授權）。

| 項目 | CDL | cube | CLF | 本工具 JSON |
|---|---|---|---|---|
| SOP＋飽和 | 完整 | 烘焙 | 完整 | 完整 |
| 曲線、Hue 曲線 | 不可 | 烘焙（取樣誤差） | 烘焙 | 完整 |
| 遮罩、空間效果 | 不可 | 不可 | 不可 | 完整 |
| 色彩空間資訊 | 無 | 僅註解 | 部分 | 完整 |
| 可再編輯參數 | 僅 10 值 | 否 | 否 | 是 |

## 5. 匯出需求

### 5.1 照片【判斷，另註】

- JPEG（8-bit）、TIFF（8/16-bit）、PNG（8/16-bit）；一律內嵌 ICC；sRGB 預設，Display P3／Adobe RGB 可選。
- 16-bit TIFF＋ProPhoto 是深度修圖常見交接方式。【查證】https://support.captureone.com/hc/en-us/articles/360002483178
- HDR 照片（後期）：gain map JPEG，舊檢視器仍顯示 SDR；ISO 21496-1。【查證】https://developer.android.com/media/platform/hdr-image-format
- EXIF／GPS 保留與否要可選。

### 5.2 影片

- 母帶：ProRes 422 HQ／4444（10-bit 以上管線）或 DNxHR HQX；交付：H.264 8-bit、H.265 10-bit。【判斷】
- ffmpeg `prores_ks` 常見用 10-bit 像素格式，色彩標記需明確設定（primaries、trc、matrix、range）。【二手】https://academysoftwarefoundation.github.io/EncodingGuidelines/EncodeProres.html
- Rec.709 檔案在 macOS／QuickTime 常出現 gamma 偏移；1-1-1 標記在不同播放器顯示不同，改標記不一定能完全解決。【二手】https://community.adobe.com/questions-734/nlc-tags-1-1-1-vs-1-2-1-and-prpro-s-actions-and-practices-312530 、 https://forum.blackmagicdesign.com/viewtopic.php?p=561190
- 【判斷】匯出後自動用 ffprobe 回讀標記，再解碼取樣比對與預覽的誤差；音訊直通、時間碼與幀率保持。
- 【判斷】授權注意：H.264/H.265 編碼器與 ProRes 第三方實作有授權／相容性議題，發布前需確認（Apple 不認證非授權 ProRes 編碼器）。

### 5.3 瀏覽器可行性

- WebGPU canvas 有 `toneMapping: extended` 的 HDR 路徑，各瀏覽器支援不一。【查證】https://developer.chrome.com/blog/new-in-webgpu-129
- WebCodecs 有 10-bit 格式如 I420P10，但轉 RGB 在各瀏覽器行為不一。【二手】https://developer.mozilla.org/docs/Web/API/VideoFrame/format
- 【判斷】影片解碼與匯出建議交給本機 ffmpeg；瀏覽器做互動預覽。預覽與匯出兩套實作必須有自動比對測試。

## 6. QA：怎麼判斷可不可信

### 6.1 自動測試【判斷】

1. 中性參數往返：輸入＝輸出，誤差 ≤1 個 10-bit code value（編碼前）。
2. 灰階斜坡：無斷階、無反轉、中性灰 R=G=B。
3. 各 Input Transform 對照 OCIO／colour-science 參考值（現有測試已用 OpenColorIO 2.6.0，可延伸）。OCIO 2.5 起內建 ACES 2.0 設定。【查證】https://opencolorio.readthedocs.io/en/main/releases/ocio_2_5.html
4. CDL、cube 與 OCIO 及 Resolve 實機輸出比對。
5. GPU 預覽對 CPU 參考：定 ΔE2000 的平均、P99、最大值門檻（建議起點：最大 <1）。只看平均會藏掉離群值。
6. 匯出檔回讀：像素、標記、位元深度、幀數。
7. 版本相容：舊 grade 檔在新版渲染結果不變（golden images）。
8. 素材矩陣：膚色多樣樣本、霓虹／舞台光、深陰影、漸層天空、legal/full 混用、直式手機影片、缺標記檔案。

### 6.2 調色師驗收【判斷】

同一批素材分別用本工具與 Resolve（中性轉換）比對；盲測偏好只用於風格，不用於正確性。

### 6.3 監看限制

- 一般瀏覽器視窗不是參考監看：受作業系統色彩管理、ICC、夜覽／True Tone、自動亮度、面板能力影響，影片元素與 canvas 路徑也可能不同。【判斷】
- LibRaw 維護者指出其色彩呈現主要供預覽，色彩準確度需用色卡與已知光源驗證。【二手】https://www.libraw.org/node/2674
- 【判斷】UI 固定顯示監看聲明與目前假設（顯示器色域、gamma、range）；提供中性灰背景。宣稱「已校正」前需硬體校色儀。

## 7. AI 協作調色

### 7.1 架構

```
AI 客戶端 ──stdio MCP──> 本機 grade server ──> 調色文件（JSON＋歷史）
                               │                      ▲
                               └─> 渲染／scope 核心 <── 調色 UI（localhost）
```

- MCP 工具可回傳圖片等內容區塊，並可用 `outputSchema`＋`structuredContent` 回傳結構化資料。【查證】https://modelcontextprotocol.io/specification/2025-11-25/server/tools.md 、 https://modelcontextprotocol.io/specification/2025-06-18/schema
- 2026-07-28 版改為無狀態核心（移除 protocol session 與 initialize 握手）。【查證】https://blog.modelcontextprotocol.io/posts/2026-07-28/
- 【判斷】因此每次呼叫都明確帶 `document_id`、`base_revision`、`proposal_id`；不依賴連線狀態、不依賴 sampling。
- tool annotations（readOnlyHint、destructiveHint 等）只是提示，不可信任為安全機制。【二手】https://blog.marcnuri.com/mcp-tool-annotations-introduction ；權限必須在 server 端強制。
- 預設 stdio；若開 HTTP，只綁 localhost 並驗證 Origin。stdio 本身不限制程序的檔案與網路權限。【查證】https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet
- 現有 Resolve MCP 專案（需 Studio 版）可作介面設計參考。【二手】https://github.com/samuelgursky/davinci-resolve-mcp

### 7.2 工具清單【判斷】

| 工具 | 性質 | 說明 |
|---|---|---|
| `list_assets` / `get_asset_info` | 唯讀 | 回傳 ID、格式、色彩標記；不回傳絕對路徑與 GPS |
| `get_capabilities` | 唯讀 | 支援的操作、參數範圍、單位、schema 版本 |
| `get_grade` | 唯讀 | 目前文件與 revision |
| `render_preview` | 唯讀（會外傳畫面） | 指定素材、時間點、proposal、尺寸、遮罩疊圖、false color |
| `get_scope_stats` | 唯讀（僅數值） | 百分位、裁切比例、各區 RGB 均值、色相分布 |
| `sample_pixels` | 唯讀 | 指定區域的各階段數值 |
| `propose_grade` | 建立提案 | 不改定稿；回傳 diff |
| `compare_proposals` | 唯讀 | 並排圖＋數值差 |
| `request_accept` | 需人核准 | 只能送出請求；接受鍵在 UI |
| `reject_proposal` / `undo` / `redo` | 寫入 | 僅限可逆操作 |
| `apply_look_to_assets` | 建立提案 | 批次，列出影響清單 |
| `export_interchange` | 寫入新檔 | cube／CDL 到指定匯出資料夾 |
| `get_audit_log` | 唯讀 | |

刻意不提供：刪除素材、覆寫原檔、任意路徑讀寫、執行指令、直接 `accept`。

### 7.3 調色文件 JSON【判斷】

```json
{
  "schema": "grade-document",
  "schema_version": "1.0.0",
  "process_version": 1,
  "document_id": "doc_01",
  "revision": 12,
  "asset": {
    "id": "a_003", "kind": "video",
    "sha256": "…", "bit_depth": 10, "range": "legal"
  },
  "color": {
    "input": {"space": "S-Gamut3.Cine", "transfer": "S-Log3", "source": "user_confirmed"},
    "working": {"space": "ACEScct"},
    "output": {"space": "Rec.709", "transfer": "BT.1886", "peak_nits": 100}
  },
  "correction": {
    "exposure_stops": 0.35,
    "white_balance": {"temp_shift": -4, "tint_shift": 1}
  },
  "look": {
    "ref": "look_wedding_warm@3",
    "layers": [
      {"id": "l1", "type": "cdl", "enabled": true,
       "slope": [1.04, 1.00, 0.97], "offset": [0.0, 0.0, 0.004],
       "power": [1.0, 1.0, 1.02], "saturation": 0.95},
      {"id": "l2", "type": "curve", "channel": "luma",
       "points": [[0,0],[0.25,0.23],[0.75,0.78],[1,1]]},
      {"id": "l3", "type": "lut3d", "sha256": "…", "mix": 0.6,
       "in_space": "ACEScct", "out_space": "ACEScct"},
      {"id": "l4", "type": "hue_curve", "mode": "hue_vs_sat",
       "points": [[40,1.0],[110,0.85],[180,1.0]],
       "mask": {"type": "radial", "center": [0.5,0.4], "radius": [0.3,0.4], "feather": 0.2}}
    ]
  },
  "history_head": "h_0012"
}
```

提案：

```json
{
  "proposal_id": "p_07",
  "document_id": "doc_01",
  "base_revision": 12,
  "author": {"type": "ai", "client": "…", "model": "…"},
  "intent": "膚色偏綠，往中性暖色修正",
  "ops": [
    {"op": "set", "path": "/correction/white_balance/tint_shift", "value": 4}
  ],
  "status": "pending"
}
```

規則：`base_revision` 不符即拒絕（避免蓋掉使用者剛做的修改）；所有數值有 schema 上下限；未知欄位拒絕；路徑用穩定的 layer id 解析，不用陣列索引；大版本升級需遷移程式，舊 `process_version` 保留舊渲染行為。

### 7.4 回傳給模型的內容【判斷】

`render_preview`：圖片區塊（sRGB、JPEG/PNG、長邊 ≤1536 px、前後並排可選）＋ structuredContent：

```json
{
  "proposal_id": "p_07",
  "render": {"space": "sRGB", "bit_depth": 8, "frame_tc": "00:00:04:12", "downscaled": true},
  "stats": {
    "luma_pct": {"p1": 3.1, "p50": 41.0, "p99": 92.4},
    "clipped_pct": {"low": 0.2, "high": 0.0},
    "rgb_mean_shadows_mids_highs": [[9,9,11],[44,42,40],[83,81,78]],
    "regions": [{"name": "user_skin_pick", "rgb": [62,48,41], "hue_deg": 21, "chroma": 14.2}]
  },
  "delta_from_base": {"de2000_mean": 2.1, "de2000_p99": 5.8},
  "warnings": ["display_referred_source"]
}
```

統計值由高位元渲染計算，不由縮圖計算。Claude 圖片長邊上限依模型層級為 1568 或 2576 px，且工具結果中的超限圖片會被拒絕。【查證】https://platform.claude.com/docs/en/build-with-claude/vision

### 7.5 流程、稽核、權限【判斷】

- 流程：讀取 → 渲染＋統計 → propose → 渲染比較（迭代上限，如 5 次）→ 使用者在 UI 分割比較 → 接受／拒絕／部分接受 → 可 undo。
- Audit log（append-only JSONL）：時間、actor、模型、工具、參數、base/new revision、是否外傳影像（尺寸、幀、位元組數）、使用者決定。不記影像內容與金鑰。
- 權限分級：`read_metadata` < `read_stats` < `send_frames` < `propose` < `export`。`send_frames` 預設關閉、每專案授權。
- 素材中的文字（畫面內字樣、檔名、EXIF、LUT 註解）一律當資料，不當指令。

### 7.6 隱私

- MCP server 在本機，不代表影像不離開本機：回傳給雲端模型的預覽圖就是外傳。必須在 UI 明講，並修改現有「照片只在本機處理，不上傳」的敘述範圍。【判斷】
- Anthropic API 預設 30 天內刪除輸入輸出、未經明確許可不用於訓練，部分方案另有 ZDR。【查證】https://platform.claude.com/docs/en/build-with-claude/api-and-data-retention ；消費者版 Claude 適用不同條款與使用者設定。【查證】https://www.anthropic.com/news/updates-to-our-consumer-terms 其他供應商需各自確認。
- 客戶人像、未公開案件：提供「僅數值模式」、臉部遮蔽、低解析度、移除 EXIF/GPS。僅數值模式下區域統計仍可能洩漏少量資訊，但遠低於傳圖。【判斷】

### 7.7 視覺模型不能可靠判斷的事

- ColorBench 顯示現有 VLM 的顏色理解仍弱，錯覺情境會被顏色誤導。【查證】https://arxiv.org/abs/2504.10514v1 （該研究未直接測白平衡或膚色調色）
- 【判斷】以下不可交給模型目測：細微色偏與白平衡絕對正確性、膚色準確度、banding、壓縮瑕疵、雜訊、銳利度（縮圖後消失）、裁切程度、超出 sRGB 的色彩與 HDR、時間軸閃爍與鏡頭間跳色、監看環境下的實際觀感。
- 模型適合：把「暖一點、像底片、膚色乾淨」翻成參數、提出 2–3 個方向、解讀 scope 數值、檢查批次一致性的數值離群、說明修改理由。

## 8. 建議階段與最大風險【判斷】

階段：
1. 色彩核心（高位元、固定管線、CPU 參考＋GPU 預覽、golden tests）。
2. 照片可用版（一級、CDL、曲線、LUT、scopes、sidecar、TIFF/JPEG）。
3. 唯讀 MCP＋提案流程（在功能少時就把文件模型定好）。
4. 影片（ffmpeg 解碼匯出、標記回讀驗證）。
5. 遮罩、HSL 完整版、匹配、Resolve 匯出包。
6. RAW、HDR、CLF、OCIO。

最大風險：
- 色彩管理錯誤且不易察覺（range、矩陣、重複轉換、LUT 域錯誤）。
- 預覽與匯出不一致。
- 範圍過大：同時做 Lightroom＋Resolve。
- RAW 與多相機 log 支援成本高，色彩矩陣品質不一。
- 使用者期待 XMP／Resolve 能完整往返。
- AI 看圖給出有自信但錯誤的顏色判斷；客戶影像外傳。
- MCP 規格仍在快速變動（2026-07-28 有破壞性變更），傳輸層要與調色邏輯分離。

## 9. 尚未查證

Resolve 節點內部運算順序；ACR／Capture One 官方管線；ASC CDL 規格原文的 clamp 位置；MCP 規格原文與目前 SDK 相容情形；BT.1886／BT.2035 原文；相機廠 log 技術文件；DNxHR 參數；Resolve 對 CLF 節點支援範圍。
