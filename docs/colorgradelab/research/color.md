# 照片與影片調色工具：色彩技術依據

研究日期：2026-12-21。範圍：可預覽 RAW、Log 與主流圖片及影片格式的調色工具。本次只做研究，未修改任何 repository。

## 0. 結論先行

1. 內部一律以**浮點、scene-linear、ACEScg（AP1）**為工作空間；分級手感類操作（色輪、CDL、曲線、對比）在 **ACEScct** 中執行。
2. **必須分成兩條管線**。RAW 與 Log 走 scene-referred，需要 view transform；JPEG、PNG、HEIC、一般 SDR 影片是 display-referred，預設不得再套色調映射，未調整時輸出必須與原圖一致。
3. View transform 預設採 **ACES 2.0**（直接用 OpenColorIO 的實作或由它烘焙 LUT），另提供 ACES 1.3 與「colorimetric / 不做色調映射」兩個選項。不要自行重寫 ACES 2.0。
4. 色彩數學以 **OCIO 2.5/2.6 作為驗收基準（oracle）**，GPU 實作只要能對上它即可。
5. 不打包任何原廠 LUT。Log 解碼用公開公式與 3×3 矩陣自行產生。
6. 瀏覽器預覽**不能**宣稱為參考監看。HDR 在各瀏覽器支援不一，應標示「示意」。
7. 最大風險：影片解碼路徑的 range / matrix / 色彩標籤不可控、RAW 色彩品質（相機矩陣、去馬賽克）遠難於 Log、原廠格式 SDK 與授權。

### 查證標記說明

| 標記 | 意義 |
|---|---|
| **[原始]** | 本次讀到標準組織或專案本身的原始碼或文件（ACES、OCIO、W3C/WHATWG 的 GitHub 版本庫，或以 OCIO 實際執行） |
| **[二手]** | 讀到第三方實作（colour-science 0.4.7，其引用原廠文件），原廠 PDF 本身未開啟 |
| **[搜尋]** | 僅來自網路搜尋摘要，頁面未開啟 |
| **[推論]** | 本人的工程判斷或建議 |
| **[未查證]** | 憑既有知識寫出，未在本次核對 |

**重要限制**：本工作階段的網路政策封鎖了原廠、ITU、docs.acescentral.com、OCIO readthedocs 等網站（403）。可取得的只有 GitHub 與 PyPI。因此原廠常數多為 **[二手]** 或經 ACES 版本庫中的 CTL 交叉確認；下列原廠 PDF 網址是搜尋到的位置，**尚未逐字核對**。上線前必須有人下載原廠 PDF 核對一次。

主要讀取來源：
- ACES 文件 https://github.com/aces-aswf/aces-docs （commit 97ca6c9，2026-12-11）
- ACES 核心 https://github.com/aces-aswf/aces-core 、輸入轉換 https://github.com/aces-aswf/aces-input-and-colorspaces
- OCIO https://github.com/AcademySoftwareFoundation/OpenColorIO 、內建設定 https://github.com/AcademySoftwareFoundation/OpenColorIO-Config-ACES
- colour-science https://github.com/colour-science/colour

### 與現有專案的落差 [原始：讀取 repo]

目前的 `index.html` 是 LUT 檢查台：預覽僅限 sRGB JPEG/PNG、長邊 2048 px、8-bit 2D canvas、四面體插值、`createImageBitmap(..., colorSpaceConversion:'default')`。要擴充到 RAW、Log、影片，需要新的浮點渲染管線（WebGL2 或 WebGPU），現有的 8-bit canvas 路徑不能沿用。[推論] 另外，Display P3 照片畫到預設 sRGB canvas 會被轉成 sRGB，廣色域資訊因此遺失。[推論]

---

## 1. 色彩空間與原色

### 1.1 原色與白點（CIE 1931 xy）

數值取自 colour-science 資料集 **[二手]**；標 † 者另與 ACES 文件或 ACES CTL 一致 **[原始]**。

| 色彩空間 | R | G | B | 白點 |
|---|---|---|---|---|
| sRGB / Rec.709 † | .640, .330 | .300, .600 | .150, .060 | D65 (.3127,.3290) |
| Display P3 | .680, .320 | .265, .690 | .150, .060 | D65 |
| Rec.2020 / Rec.2100 † | .708, .292 | .170, .797 | .131, .046 | D65 |
| Adobe RGB (1998) | .640, .330 | .210, .710 | .150, .060 | D65 |
| ProPhoto (ROMM) | .7347, .2653 | .1596, .8404 | .0366, .0001 | **D50** (.3457,.3585) |
| ACES AP0 † | .7347, .2653 | .0000, 1.0000 | .0001, −.0770 | ACES 白 (.32168,.33767)，接近 D60 |
| ACES AP1（ACEScg/cct）† | .713, .293 | .165, .830 | .128, .044 | 同上 |
| DaVinci Wide Gamut | .8000, .3130 | .1682, .9877 | .0790, −.1155 | D65 |
| S-Gamut3 † | .730, .280 | .140, .855 | .100, −.050 | D65 |
| S-Gamut3.Cine | .766, .275 | .225, .800 | .089, −.087 | D65 |
| V-Gamut | .730, .280 | .165, .840 | .100, −.030 | D65 |
| ARRI Wide Gamut 3 † | .684, .313 | .221, .848 | .0861, −.102 | D65 |
| ARRI Wide Gamut 4 † | .7347, .2653 | .1424, .8576 | .0991, −.0308 | D65 |
| Canon Cinema Gamut † | .740, .270 | .170, 1.140 | .080, −.100 | D65 |
| N-Gamut、F-Gamut | 同 Rec.2020 | | | D65 |
| DJI D-Gamut † | .710, .310 | .210, .880 | .090, −.080 | D65 |
| REDWideGamutRGB | .780308, .304253 | .121595, 1.493994 | .095612, −.084589 | D65 |
| Apple Wide Gamut † | .725, .301 | .221, .814 | .068, −.076 | D65 |
| DJI D-Gamut2 † | .7347, .2653 | .160, .840 | .090, −.080 | D65 |

F-Log2 C 使用另一組 F-Gamut C，本次未取得數值 **[搜尋]**。

### 1.2 關鍵矩陣

AP0 → AP1（ACES 文件）**[原始]** https://github.com/aces-aswf/aces-docs/blob/main/docs/encodings/acescg.md

```
[ 1.4514393161 -0.2365107469 -0.2149285693]
[-0.0765537734  1.1762296998 -0.0996759264]
[ 0.0083161484 -0.0060324498  0.9977163014]
```

線性 Rec.709 → ACEScg（Bradford；colour 計算值，與 OCIO 2.6 內建 config 的輸出一致）**[原始]**

```
[0.6130974024 0.3395231462 0.0473794514]
[0.0701937225 0.9163538791 0.0134523985]
[0.0206155929 0.1095697729 0.8698146342]
```

亮度係數（線性光）：Rec.709 = 0.2126, 0.7152, 0.0722；Rec.2020 = 0.2627, 0.6780, 0.0593 **[二手]**。AP1 = 0.2722287, 0.6740818, 0.0536895 **[二手]**。

**色彩適應（CAT）不可混用**：ACES 的相機輸入轉換使用 CAT02（CTL 中的 `CONE_RESP_MAT_CAT02`）**[原始]**；OCIO 內建 config 的顯示色域互轉等同 Bradford **[原始：實測]**。兩者在 709→AP1 可差到約 0.002。規則：每個轉換照它的出處，不要全域統一成一種。ICC 流程以 D50 為 PCS，使用 Bradford **[未查證]**。

---

## 2. 轉換函數

符號：`x` = 場景線性反射率（18% 灰 = 0.18），`y` = 正規化碼值（10-bit 時為 CV/1023）。

### 2.1 顯示與 HDR

**sRGB**（IEC 61966-2-1）**[二手，並與 W3C CSS Color 4 參考碼一致]** https://github.com/w3c/csswg-drafts/blob/main/css-color-4/conversions.js
- 編碼：L ≤ 0.0031308 → 12.92L；否則 1.055·L^(1/2.4) − 0.055
- 解碼：V ≤ 0.04045 → V/12.92；否則 ((V+0.055)/1.055)^2.4

**Display P3**：P3 原色 + D65 + sRGB 曲線 **[原始：ACES/PNG 規格的 cICP 範例用 transfer 13]**。

**Adobe RGB**：純 gamma 563/256（約 2.19921875）**[原始：W3C 參考碼]**。

**ProPhoto / ROMM**：解碼 V ≤ 16/512 → V/16；否則 V^1.8 **[原始：W3C 參考碼]**。

**Rec.709 / BT.2020 相機 OETF**：L < 0.018 → 4.5L；否則 1.099·L^0.45 − 0.099（BT.2020 12-bit：1.0993、0.0181）**[二手]**。這是相機端曲線，**不是**顯示曲線。

**BT.1886 顯示 EOTF**：L = a·max(V+b,0)^2.4；a = (Lw^(1/2.4) − Lb^(1/2.4))^2.4；b = Lb^(1/2.4) / (Lw^(1/2.4) − Lb^(1/2.4)) **[二手]**。

**PQ（SMPTE ST 2084 / BT.2100）** **[二手，曲線與 OCIO 內建相符至 3e-6]**
- m1 = 2610/16384，m2 = 2523/4096×128，c1 = 3424/4096，c2 = 2413/4096×32，c3 = 2392/4096×32
- EOTF：L = 10000 · [max(V^(1/m2) − c1, 0) / (c2 − c3·V^(1/m2))]^(1/m1) cd/m²

**HLG（ARIB STD-B67 / BT.2100）** **[二手]**
- a = 0.17883277，b = 0.28466892，c = 0.55991073
- OETF（E 歸一化 0..1）：E ≤ 1/12 → √(3E)；否則 a·ln(12E − b) + c
- OOTF：Fd = α·Ys^(γ−1)·Es + β；γ = 1.2 + 0.42·log10(Lw/1000)；Ys 以 Rec.2020 係數計算
- **尺度陷阱**：OCIO 的 `CURVE - HLG-OETF-INVERSE` 把訊號 0.5 解成 0.25、1.0 解成 3.0 **[原始：實測]**；ARIB 寫法 0.5 → 1.0，BT.2100 寫法 0.5 → 1/12。三者只差常數倍率，接錯就差好幾級曝光。

**HDR 參考白**：203 cd/m²（PQ 58%、HLG 75%）；18% 灰 26 cd/m²（兩者皆 38%）**[搜尋]**，ITU-R BT.2408-9（03/2026）https://www.itu.int/dms_pub/itu-r/opb/rep/R-REP-BT.2408-9-2026-PDF-E.pdf

### 2.2 相機 Log

18% 灰碼值欄為本次以 colour-science 實算 **[二手]**，可直接做單元測試。

| 曲線 | 18% 灰（0..1） | 原廠文件（網址未開啟核對） | 授權／備註 |
|---|---|---|---|
| S-Log3 | 0.410557 | https://pro.sony/s3/cms-static-content/uploadfile/06/1237494271406.pdf | |
| V-Log | 0.423311 | https://pro-av.panasonic.net/en/cinema_camera_varicam_eva/support/pdf/VARICAM_V-Log_V-Gamut.pdf | |
| LogC3 EI800 | 0.391007 | https://www.arri.com/resource/blob/31918/66f56e6abb6e5b6553929edf9aa7483e/2017-03-alexa-logc-curve-in-vfx-data.pdf | 隨 EI 改變 |
| LogC4 | 0.278396 | https://www.arri.com/resource/blob/278790/dc29f7399c1dc9553d329e27f1409a89/2022-05-arri-logc4-specification-data.pdf | 與 EI 無關 |
| Canon Log 2 | 0.398255 | https://www.usa.canon.com/content/dam/canon-assets/white-papers/pro/white-paper-canon-log-gamma-curves.pdf | |
| Canon Log 3 | 0.343389 | 同上 | |
| N-Log | 0.363668 | https://download.nikonimglib.com/archive5/x8yZX00KKy8505VK2Hn94bPDap74/N-Log_Specification_(En)01.pdf | |
| F-Log | 0.459318 | https://dl.fujifilm-x.com/technical-data/F-Log_DataSheet_E_Ver.1.2.pdf | |
| F-Log2 | 0.391007 | https://dl.fujifilm-x.com/technical-data/F-Log2_DataSheet_E_Ver.1.1.pdf | |
| D-Log | 0.398765 | https://dl.djicdn.com/downloads/zenmuse+x7/20171010/D-Log_D-Gamut_Whitepaper.pdf | **D-Log M 無公開公式**，只有官方 LUT **[搜尋]** |
| Apple Log | 0.488272 | https://developer.apple.com/download/all/?q=Apple%20log%20profile （需登入） | |
| Log3G10 v3 | 0.333333 | https://docs.red.com/955-0187/PDF/915-0187%20Rev-C%20%20%20RED%20OPS,%20White%20Paper%20on%20REDWideGamutRGB%20and%20Log3G10.pdf | |
| DaVinci Intermediate | 0.336043 | https://documents.blackmagicdesign.com/InformationNotes/DaVinci_Resolve_17_Wide_Gamut_Intermediate.pdf | |
| ACEScct | 0.413588 | https://github.com/aces-aswf/aces-docs/blob/main/docs/encodings/acescct.md | |

下列皆為**解碼**（y → x）。

**S-Log3** **[二手]**
- y ≥ 171.2102946929/1023：x = 10^((1023y − 420)/261.5) × 0.19 − 0.01
- 否則：x = (1023y − 95) × 0.01125 / (171.2102946929 − 95)

**V-Log** **[二手]**：b = 0.00873，c = 0.241514，d = 0.598206
- y < 0.181：x = (y − 0.125)/5.6；否則 x = 10^((y − d)/c) − b

**ARRI LogC3（SUP 3.x，曝光值版本，EI800）** **[二手]**
- cut = 0.010591，a = 5.555556，b = 0.052272，c = 0.247190，d = 0.385537，e = 5.367655，f = 0.092809
- y > e·cut + f：x = (10^((y−d)/c) − b)/a；否則 x = (y − f)/e
- 其他 EI 用對應參數組。ACES CTL 另含 EI1600 以上的 Hermite 混合段 **[原始]**，不可只用單一公式。

**ARRI LogC4** **[原始：ACES CTL]**
- a = (2^18 − 16)/117.45，b = (1023−95)/1023，c = 95/1023
- s = 7·ln2·2^(7 − 14c/b)/(a·b)，t = (2^(14·(−c/b)+6) − 64)/a
- y < 0：x = y·s + t；否則 x = (2^(14(y−c)/b + 6) − 64)/a

**Canon Log 2（v1.2）** **[二手]**：最後需乘 0.9
- y < 0.092864125：x = −(10^((0.092864125 − y)/0.24136077) − 1)/87.09937546
- 否則：x = (10^((y − 0.092864125)/0.24136077) − 1)/87.09937546

**Canon Log 3（v1.2）** **[二手 + ACES CTL 一致]**：最後需乘 0.9
- y < 0.097465473：x = −(10^((0.12783901 − y)/0.36726845) − 1)/14.98325
- y ≤ 0.15277891：x = (y − 0.12512219)/1.9754798
- 否則：x = (10^((y − 0.12240537)/0.36726845) − 1)/14.98325
- 0.9 的乘法在 ACES CTL 中位於主程式 **[原始]**；以 18% 灰 = 0.343389 做單元測試。OCIO 與 colour 兩者的 Log2、Log3 曲線相符至 1.2e-6 **[原始：實測]**。

**N-Log** **[二手]**
- y < 452/1023：x = (y/(650/1023))^3 − 0.0075
- 否則：x = exp((y − 619/1023)/(150/1023))

**F-Log / F-Log2** **[二手]**
- 解碼：y < cut2：x = (y − f)/e；否則 x = 10^((y − d)/c)/a − b/a

| | a | b | c | d | e | f | cut2 |
|---|---|---|---|---|---|---|---|
| F-Log | 0.555556 | 0.009468 | 0.344676 | 0.790453 | 8.735631 | 0.092864 | 0.100537775 |
| F-Log2 | 5.555556 | 0.064829 | 0.245281 | 0.384316 | 8.799461 | 0.092864 | 0.100686685 |

**DJI D-Log** **[二手 + ACES CTL 一致]**
- y ≤ 0.14：x = (y − 0.0929)/6.025；否則 x = (10^(3.89616y − 2.27752) − 0.0108)/0.9892

**DJI D-Log2** **[原始：ACES CTL]**（新格式，與 D-Log 不同）
- H = 475，a = 16.285770761945304，k1 = 0.059439938321493，b1 = 0.304985337243402，k2 = 2.960935245492250，b2 = 0.148314799066323
- y ≥ b1：x = H/(2^a − 1)·(2^(a·y) − 1)
- y ≥ b2：x = 0.18·2^((y − b1)/k1)
- 否則：x = (y − b2)/k2 + 0.028961695254132

**Apple Log（Apple Log 2 曲線相同，僅色域改為 Apple Wide Gamut）** **[原始：ACES CTL]**
- R0 = −0.05641088，Rt = 0.01，σ = 47.28711236，β = 0.00964052，γ = 0.08550479，δ = 0.69336945
- Pt = σ(Rt − R0)²
- y ≥ Pt：x = 2^((y−δ)/γ) − β；0 ≤ y < Pt：x = √(y/σ) + R0；y < 0：x = R0
- Apple Log 使用 Rec.2020 原色。

**RED Log3G10（v3）** **[二手]**：a = 0.224282，b = 155.975327，c = 0.01，g = 15.1927
- y < 0：x = y/g − c；否則 x = (10^(y/a) − 1)/b − c
- v1、v2、v3 三版並存，務必用 v3。

**DaVinci Intermediate** **[二手]**：A = 0.0075，B = 7，C = 0.07329248，M = 10.44426855，LOG_CUT = 0.02740668
- y ≤ LOG_CUT：x = y/M；否則 x = 2^(y/C − B) − A

**ACEScct** **[原始]**
- 編碼：x ≤ 0.0078125 → 10.5402377416545x + 0.0729055341958355；否則 (log2 x + 9.72)/17.52
- 1.0 約等於線性 222。

OCIO 2.6 內建可直接轉 ACES2065-1 的有 Apple Log、LogC3 EI800、LogC4、C-Log2/3、V-Log、Log3G10、REDlogFilm、S-Log3 **[原始：實測內建清單]**。N-Log、F-Log、F-Log2、D-Log 不在內建清單，需自建。

---

## 3. 訊號範圍、位元深度、YCbCr 與 metadata

### 3.1 Range

| 位元 | 窄幅 Y | 全幅 |
|---|---|---|
| 8 | 16–235 | 0–255 |
| 10 | 64–940 | 0–1023 |
| 12 | 256–3760 | 0–4095 |

Y 範圍 **[二手]**，10-bit 64–940 另見 PNG 第三版規格 **[原始]** https://github.com/w3c/png 。窄幅色度 8-bit 為 16–240、10-bit 為 64–960 **[未查證]**。

Log 公式的 `y` 是「解碼器還原後的 R'G'B' 正規化值」。流程為：依檔案的 range 旗標把 YCbCr 正規化 → 套矩陣得 R'G'B' → 才套 Log 解碼。窄幅與全幅判斷錯一次，黑位與對比就整個錯掉；窄幅時超白與超黑不可在前段裁切。[推論]

### 3.2 YCbCr 矩陣

Y' = Kr·R' + Kg·G' + Kb·B'；Cb = (B' − Y')/(2(1−Kb))；Cr = (R' − Y')/(2(1−Kr))

| 矩陣 | Kr | Kb | H.273 matrix_coefficients |
|---|---|---|---|
| BT.601 | 0.299 | 0.114 | 5 / 6 |
| BT.709 | 0.2126 | 0.0722 | 1 |
| BT.2020 NCL | 0.2627 | 0.0593 | 9 |

Kr/Kb **[二手]**；H.273 編號中 5/6 **[未查證]**。

### 3.3 色度次取樣與位元深度

- 4:2:0 / 4:2:2 需依 chroma sample location 升採樣；忽略會造成高飽和邊緣偏移。[未查證]
- Log 素材至少 10-bit；8-bit Log 拉對比後容易斷階。全程以 16-bit float 以上運算，輸出 8-bit 時加抖色。[推論]

### 3.4 色彩 metadata

H.273 四元組（primaries, transfer, matrix, full_range），取自 PNG 規格範例 **[原始]**：

| 內容 | primaries | transfer | matrix | full |
|---|---|---|---|---|
| PQ（BT.2100，RGB） | 9 | 16 | 0 | 1 |
| HLG（BT.2100，RGB） | 9 | 18 | 0 | 1 |
| BT.709 窄幅（RGB） | 1 | 1 | 0 | 0 |
| Display P3 | 12 | 13 | 0 | 1 |

PNG 優先序：**cICP > iCCP > sRGB > cHRM+gAMA** **[原始]**。MP4/MOV 的 `colr`（nclx/nclc）、HEIF 的 nclx 與 ICC 並存規則 **[未查證]**，需另查 ISO/IEC 14496-12、23008-12。

忽略或誤讀的後果：

| 情況 | 症狀 |
|---|---|
| P3 照片當 sRGB | 飽和度變淡 |
| Adobe RGB / ProPhoto 當 sRGB | 明顯灰淡、色相偏移；ProPhoto 尤其嚴重 |
| 601/709 矩陣接反 | 紅、綠色偏 |
| 窄幅當全幅 | 灰霧、黑位浮起 |
| 全幅當窄幅 | 死黑、過曝裁切 |
| PQ/HLG 當 SDR | 整體灰平、高光錯誤 |
| macOS 1-1-1 標籤 | ColorSync 以約 1.96 gamma 顯示，看起來比 2.4 監看亮 **[搜尋：使用者論壇與社群]** https://www.cined.com/quicktime-gamma |

**Log 多半無法由標準標籤得知**：Log 不在 H.273 的常用碼點中，檔案常標成 709 或未指定 **[推論]**。UI 必須讓使用者明確選擇 input transform，可用原廠 metadata 做建議，但不可靜默自動套用。同一支影片要能即時看到目前假設的 primaries / transfer / matrix / range。

圖片另有 **gain map（ISO 21496-1:2025、Ultra HDR）** 的 HDR JPEG/HEIC，忽略時只顯示 SDR 基底圖 **[搜尋]** https://developer.android.com/media/platform/hdr-image-format 。第一版可只顯示基底圖，但必須標示。[推論]

---

## 4. 工作空間與管線

### 4.1 建議順序 [推論]

```
[解碼]
  影片：YCbCr → R'G'B'（range、matrix、chroma siting）
  圖片：讀 cICP / ICC
  RAW ：黑位/白位 → 白平衡倍率 → 去馬賽克 → 相機矩陣 → XYZ
[Input transform]  解碼曲線 + 3x3 → ACEScg（scene-linear，float）
[線性區]  鏡頭/暗角、白平衡微調(CAT)、曝光、(選用) Reference Gamut Compression
[ACEScct 區]  CDL/色輪 → 對比/pivot → 曲線 → 二級(HSL)
[Look]  創意 LUT（必須宣告輸入與輸出空間）
[View transform]  ACES 2.0 / 1.3 / colorimetric
[Display encoding]  sRGB、P3、BT.1886、PQ、HLG
```

### 4.2 Scene-referred 與 display-referred

| | scene-referred（RAW、Log） | display-referred（JPEG、PNG、SDR 影片） |
|---|---|---|
| 進工作空間 | Input transform | 反顯示曲線 + 3x3 |
| View transform | 需要 | **預設不做色調映射** |
| 未調整時 | 依所選 view 呈現 | **必須與原檔一致** |

原因有實測依據：ACES 2.0 SDR 709 view 把 ACEScg 1.0 映到 sRGB 訊號 0.7067（ACES 1.3 為 0.812），也就是「顯示白」經過它不會還是白 **[原始：OCIO 2.6 實測]**。把 JPEG 丟進 ACES 輸出轉換會整張變暗變平。

### 4.3 ACES 1.3 與 2.0

**[原始]** https://github.com/aces-aswf/aces-docs/blob/main/docs/background/about-aces-2.md

- 2.0 全面重寫 rendering transform：較緩的色調曲線（中間調對比降低、高光滾降柔和）、較好的色域映射、反轉換效能改善。
- 1.3 的色調映射直接作用於 AP1 RGB 通道；2.0 改在 JMh（Hellwig 2022 CAM 簡化版）中只對 J 做色調映射、M 做色度壓縮，藉以保持色相。
- 同一灰階 1.3 與 2.0 輸出不同：ACEScg 0.18 → 0.356 vs 0.349；1.0 → 0.812 vs 0.707；16 → 0.9997 vs 0.975（sRGB view）**[原始：實測]**。舊專案換版本會改變畫面，**專案檔必須記錄版本**。
- ACES 2.0 SDR 709 / BT.1886 view 的 18% 灰約 10 cd/m²、線性 1.0 約 46 cd/m²（以 100 nit 計）**[原始：實測]**。
- OCIO 2.6.0（2026-09）提供內建 `cg-/studio-config-v5.0.0_aces-v2.1_ocio-v2.6`；其發布說明稱 ACES 2.1 **未更動 Output Transforms**，變更為 AMF ID 與新增 Input Transform，且 ID 仍屬暫定、2.6.1 會調整 **[原始]** https://github.com/AcademySoftwareFoundation/OpenColorIO/blob/main/docs/releases/ocio_2_6.rst

其他選項：OCIO 可同時掛載 ARRI、RED 等原廠 rendering（以原廠 LUT 形式），AgX、TonyMcMapface 等屬藝術性 view transform **[未查證]**。第一版不需要。

### 4.4 色域處理

- Reference Gamut Compression（ACES 1.3 引入）：threshold = (0.815, 0.803, 0.880)，limit = (1.147, 1.264, 1.312)，power = 1.2（C、M、Y 順序）**[原始]** https://github.com/aces-aswf/aces-docs/blob/main/docs/rgc/specification/index.md 。用於修復 LED 等超出 AP1 的極端色，做成可開關的選項，預設值與開關狀態要寫入專案檔。
- 不要在中間步驟 clamp 到 0..1；負值與 >1 要保留到 view transform。[推論]
- 曲線與 LUT 遇到超出定義域的值，要有明確的延伸或提示，不可靜默裁切。[推論]

### 4.5 HDR

- OCIO 2.0 之後的 ACES config 提供 PQ 108–4000 nit、HLG 1000 nit 等 view **[原始：實測內建清單]**。
- OCIO 2.6 指出現代作業系統下應用程式無法繞過 OS 色彩管理，需在 view transform 後交出**正確標記的緩衝區** **[原始]**。
- 建議分期：第一期 SDR 監看（含 PQ/HLG 素材下轉 SDR），第二期才做 HDR 顯示輸出。[推論]
- SDR 素材放進 HDR 時間軸以 203 nit 為參考白 **[搜尋]**。

### 4.6 RAW

- DNG 流程使用 ColorMatrix / ForwardMatrix（依兩個校正光源內插）與 AsShotNeutral，目標為 XYZ D50 **[搜尋]**；官方規格 PDF 未取得，實作前必須讀 Adobe DNG Specification。
- 非 DNG 的相機矩陣可由 LibRaw 提供 **[原始：LibRaw 版本庫]** https://github.com/LibRaw/LibRaw 。
- RAW 預覽分兩級：先顯示內嵌 JPEG（快、但是相機的 display-referred 結果），再顯示自行解碼結果；兩者必須在 UI 上清楚區分。[推論]
- 去馬賽克、高光重建、降噪會直接決定色彩觀感，這些**無法**用色彩矩陣的 deltaE 測試涵蓋。[推論]
- BRAW、R3D、ARRIRAW、ProRes RAW 需各家 SDK，授權另議（見第 8 節）。建議第一版不承諾。

---

## 5. 亮度、曝光、白平衡與各控制項的數學

本節除標註外為 **[推論／建議]**。

| 控制項 | 空間 | 數學 |
|---|---|---|
| 曝光 | scene-linear ACEScg | out = in × 2^EV |
| 白平衡 | 線性；RAW 盡量在去馬賽克前 | RAW：通道倍率（AsShot 為起點）。非 RAW：色溫/色偏 → 白點 xy → CAT02 或 CAT16 矩陣。不要在編碼值上加減 RGB |
| 對比 | ACEScct | out = (in − p)·c + p，p = 0.4136（18% 灰） |
| Lift / Gamma / Gain、色輪 | ACEScct | 以 CDL 表示，存檔可直接交換 |
| CDL | ACEScct（寫入專案檔宣告） | 見下 |
| 曲線（Y、RGB、Hue vs X） | ACEScct | 單調 spline；定義 [0,1] 外的斜率延伸 |
| 高光／陰影 | 以線性亮度建平滑權重，做曝光增減 | 避免逐通道處理造成色相偏移 |
| HSL / 二級 | 感知均勻空間 | 建議 OKLCh（常數可取自 CSS Color 4 參考碼）。不用 sRGB 的 HSL。OKLab 對極高動態範圍值的表現未驗證，需測試 |
| 飽和度 | 線性亮度軸 | out = Y + s·(in − Y) |

**ASC CDL（v1.2 型式，取自 CLF 規格）** **[原始]** https://github.com/aces-aswf/aces-docs/blob/main/docs/clf/specification/index.md

```
sop  = clamp(in × slope + offset) ^ power
luma = 0.2126 R + 0.7152 G + 0.0722 B   (用 sop)
out  = clamp(luma + sat × (sop − luma))
```

clf 定義中另有不 clamp 的變體（括號內為負時不套 power）。在 ACEScct 中使用建議採不 clamp 版本。注意即使在 AP1 中，CDL 的 luma 係數仍固定是 709 這組。

**白平衡注意**：色溫滑桿需選定軌跡（日光軌跡或普朗克軌跡）與色偏定義（Duv），並與顯示的 Kelvin 數字一致；各軟體的 Tint 單位不同，不要宣稱與特定軟體一致。

**亮度量測**：示波器（waveform、vectorscope、histogram、false color）必須標明量測的是哪個節點（建議預設在 display encoding 之後），HDR 模式以 nit 刻度顯示。ARRI 有公開的 false color 規格可參考 **[搜尋]**。

---

## 6. 3D LUT

- 插值用**四面體**。CLF 規格定義 trilinear 與 tetrahedral 兩種 **[原始]**。四面體在中性軸上明顯較好（下表）。
- 線性資料不可直接進 3D LUT，需先經 1D 或 log shaper **[原始：CLF 規格]**。scene-linear 用 ACEScct 當 shaper；但它不涵蓋大幅負值 **[原始：RGC 文件]**。
- 格式：`.cube`（Adobe/Iridas 與 Resolve 兩種寫法有差異，含 `DOMAIN_MIN/MAX`、`LUT_3D_INPUT_RANGE`）、`.3dl`（整數、位元深度需推斷，歧義多）、**CLF**（浮點、可含矩陣/曲線/LUT；OCIO 2.6 支援 SMPTE ST 2136-1 版本 **[原始]**）。`.cube`／`.3dl` 細節 **[未查證]**。
- `.cube` 本身不記錄色彩空間。每個匯入的 LUT 都要求使用者宣告：輸入空間、輸入 range、輸出空間。沿用現有工具「先確認輸入域」的做法。
- 匯出建議：CLF（保真）+ 65 點 .cube（相容），並在檔頭註解寫明輸入輸出。

**本次實測：把 ACES 2.0 SDR 709 view（ACEScct shaper）烘焙成 LUT 的誤差** **[原始：OCIO 2.6.0 對 20,000 個隨機色樣]**

取樣：Rec.709 色域內、18% 灰 −8 到 +6 級。指標為 CIEDE2000。

| 格點 | 插值 | 平均 | P99 | 最大 | 中性軸最大 |
|---|---|---|---|---|---|
| 17 | trilinear | 0.648 | 2.624 | 4.100 | 2.462 |
| 17 | tetrahedral | 0.512 | 2.418 | 4.046 | 0.352 |
| 33 | trilinear | 0.225 | 1.123 | 1.830 | 0.787 |
| 33 | tetrahedral | 0.155 | 0.866 | 1.611 | 0.089 |
| 65 | trilinear | 0.070 | 0.453 | 0.904 | 0.233 |
| 65 | tetrahedral | 0.047 | 0.330 | 0.837 | 0.023 |

結論：預覽用 **65 點 + 四面體**；17 點不可接受。此取樣未含廣色域相機的極端色，實際素材誤差可能更大。

---

## 7. 驗收測試與顯示限制

### 7.1 參考資料

- ColorChecker Classic：2014 年 11 月前後配方不同，需用正確版本 **[搜尋]** https://www.xrite.com/service-support/new_color_specifications_for_colorchecker_sg_and_classic_charts
- OCIO CPU processor 作為數值基準；ACES CTL 作為二次確認。
- 合成測試：灰階 ramp、18% 灰與 90% 白碼值（第 2.2 節表格）、色域邊界、超白/超黑、range 與 matrix 測試圖。
- 實拍：各相機原廠樣片（僅內部測試，不隨產品散佈）。

### 7.2 門檻（皆為本人建議，非業界標準）[推論]

| 層級 | 比較對象 | 門檻 |
|---|---|---|
| 曲線單元測試 | 公式 vs OCIO/colour | 相對誤差 ≤ 1e-5 |
| 矩陣 | vs 出處值 | 各元素 ≤ 1e-6 |
| GPU 解析式轉換 | vs OCIO CPU（float 讀回） | 顯示碼值絕對誤差 ≤ 1/1023 |
| 烘焙 LUT（65 四面體） | vs OCIO CPU | ΔE00 平均 ≤ 0.1、P99 ≤ 0.5、最大 ≤ 1.0 |
| 中性軸 | 同上 | ΔE00 ≤ 0.05 |
| 端到端 8-bit 輸出 | vs 基準算圖 | ΔE00 平均 ≤ 0.5、最大 ≤ 1.5 |
| display-referred 零調整 | vs 原檔 | 8-bit 最大差 ≤ 1 碼值 |
| HDR | 使用 ΔE ITP（ITU-R BT.2124） | 門檻待定 |

影片另需逐瀏覽器測 `<video>` / WebCodecs 取像後的碼值，因為解碼端可能自行做色彩轉換。[推論]

原廠 LUT 與公式結果通常不同（原廠 LUT 內含其風格的色調映射），**只能比對「Log → 線性/中間空間」的技術轉換，不可要求與原廠 709 LUT 一致**。[推論]

### 7.3 瀏覽器限制

- HTML 標準的 `PredefinedColorSpace` 目前只有 `srgb`、`srgb-linear`、`display-p3`、`display-p3-linear`；另有 `colorType: "float16"` 與 `toneMapping` **[原始]** https://github.com/whatwg/html 。規格有寫不代表各瀏覽器已實作。
- WebGPU 的 extended tone mapping（超過 SDR 白）：Chrome 129 起；Safari、Firefox 狀況不一或未支援 **[搜尋，來源彼此矛盾]** https://developer.chrome.com/blog/new-in-webgpu-129 。一律做功能偵測。
- WebCodecs HEVC 支援依平台與硬體而定 **[搜尋]**；ProRes、HEIC、TIFF 在多數瀏覽器需自行以 WASM 解碼 **[未查證]**。
- 網頁拿不到螢幕的校色狀態與實際亮度；作業系統色彩管理、夜覽、True Tone、自動亮度都會改變觀感 **[推論]**。
- 8-bit 螢幕會有斷階；廣色域螢幕可用 `matchMedia('(color-gamut: p3)')` 偵測，但不代表準確 **[未查證]**。
- 桌面版（Tauri/Electron + 原生解碼 + OCIO）可解決解碼可控性，但 Electron 的顯示端限制與瀏覽器相同；要做參考監看需走專用視訊輸出卡（例如 Blackmagic DeckLink、AJA）**[推論]**。

建議介面固定顯示一行監看狀態：工作空間、view transform、顯示假設、是否 HDR、解碼路徑。

---

## 8. 授權

| 項目 | 授權 | 可否隨產品散佈 |
|---|---|---|
| OpenColorIO、OpenColorIO-Config-ACES | BSD-3-Clause **[原始：LICENSE]** | 可，保留聲明 |
| ACES core / input / output CTL | Apache-2.0 **[原始]** | 可，保留聲明 |
| ACES 文件 | CC BY 4.0 **[原始]** | 可，需署名 |
| colour-science | BSD-3-Clause **[原始]** | 可 |
| LibRaw | LGPL-2.1 或 CDDL-1.0 二擇一 **[原始：COPYRIGHT]** | 可，需遵守所選條款；WASM 靜態連結建議選 CDDL 並請法務確認 |
| 原廠 3D LUT（Sony、ARRI、Nikon、Fuji、DJI、Apple 等） | 本次未找到任何允許再散佈的條款 | **不要打包**；讓使用者自行下載匯入 |
| ColorChecker 參考值 | 本次未找到再散佈條款 | 僅內部測試用，先不隨產品附帶 |
| 原廠樣片 | 未查證 | 不散佈 |
| Blackmagic RAW SDK、RED R3D SDK、ARRI SDK、ProRes RAW | 專有授權；BRAW 再散佈條件來源說法不一 **[搜尋]** | 逐一讀合約後才可決定 |
| HEVC、ProRes 編解碼；FFmpeg | 專利與 LGPL/GPL 組態問題 **[未查證]** | 上架前法務確認 |

---

## 9. AI 協作調色的色彩介面 [推論／建議]

- AI 只讀寫**參數**，不直接產生像素：版本化 JSON（input transform、曝光、白平衡、CDL、曲線控制點、look、view transform 及版本）。
- 提供給 AI 的讀取資料：直方圖/waveform 統計、指定區域的 ACEScg 與顯示值、裁切比例、色卡偵測結果、目前色彩設定。
- 每次 AI 修改是可預覽、可 A/B、可復原的一步；數值有範圍限制。
- 交換格式用 CDL、CLF，ACES 流程可另出 AMF。
- input transform 屬技術設定，AI 只能建議，需使用者確認。
- 影像是否離開本機需明確告知並取得同意（現有工具宣稱照片只在本機處理）。

---

## 10. 分期建議 [推論]

1. **色彩核心**：浮點管線、色彩 metadata 讀取、OCIO 對照測試框架、display-referred 路徑（JPEG/PNG，含 P3/ICC）。
2. **Log 影片與靜態影格**：input transform 庫（先 S-Log3、V-Log、C-Log3、LogC3/4、D-Log、N-Log、F-Log2、Apple Log）、ACES 2.0 view、示波器。
3. **RAW 照片**：DNG 與 LibRaw 支援的機型。
4. **HDR 顯示、桌面版、廠商 RAW SDK**。

## 11. 主要風險

1. **影片解碼黑盒**：瀏覽器對 range、matrix、bit depth 的處理可能不可控，足以讓整套色彩數學失準。需最先做原型驗證。
2. **原廠常數未逐字核對**：本次原廠網站被封鎖，上線前必須補做。
3. **RAW 品質期待**：相機色彩、去馬賽克、高光重建與商用軟體有落差。
4. **格式承諾過大**：「支援多數主流格式」需列明支援矩陣（容器 × 編碼 × 位元 × 平台）。
5. **監看誤導**：未校色螢幕與瀏覽器 HDR 差異，需在 UI 明示。
6. **版本漂移**：ACES 1.3/2.0、OCIO config、Log3G10 與 Canon Log 多版本並存，專案檔要鎖版本。
7. **授權**：原廠 LUT、SDK、編解碼專利。

## 12. 待補查清單

- 各原廠 PDF 逐字核對（第 2.2 節網址）。
- ITU-R BT.709 / 1886 / 2020 / 2100 / 2408 / 2124、H.273、IEC 61966-2-1 原文。
- Adobe DNG Specification 色彩章節。
- ISO BMFF / HEIF 的 `colr` 規則、chroma siting。
- 各瀏覽器當前的影片解碼與 HDR canvas 實測。
- 需要的話請在工作階段網路設定放行上述網域。
