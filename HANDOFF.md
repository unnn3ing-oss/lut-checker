# 功能開發交接（LUT 檢查台 → 調色工具）

**結論：v0.2.0 已發布且線上版與 repo 一致。版面設計改由另一個對話處理，本交接只涵蓋功能開發，下一步是 P1。**

| 項目 | 狀態 |
|---|---|
| 網站 | https://unnn3ing-oss.github.io/lut-checker/ ，main，單一 `index.html`，免建置 |
| 開發規格 | `docs/color-grading-spec.json`（v1.0.0）。缺口盤點見 `docs/superpowers/specs/2026-12-21-grading-gap-analysis.md` |
| 已完成 | v0.2.0：.cube 檢查與 65→33 轉換、sRGB 照片預覽、原圖／套色滑桿、65／33 切換與差異統計 |
| P0 | 介面預覽 `studio/p0-preview.html`（1440×900、1280×800 已通過 `tests/p0_ui_test.py`）。其運算與示波器為示意，未驗證 |
| 下一步 | P1：色彩管理 → 一級校正 → 監看 → 示波器 → 專案與輸出（依規格驗收條件逐項做） |

## 測試（在 repo 根目錄）

```sh
python3 -m venv .venv && .venv/bin/pip install opencolorio==2.6.0 playwright pillow
node tests/test.cjs "$(mktemp -d)"
.venv/bin/python tests/verify.py            # OCIO 獨立比對
.venv/bin/python tests/browser_test.py
.venv/bin/python tests/browser_preview_test.py
.venv/bin/python tests/p0_ui_test.py        # P0 介面
```
Chromium 由 `tests/launch.py` 依 PATH、`$CHROMIUM_PATH`、`/opt/pw-browsers/chromium` 順序尋找。

## 可沿用的核心（`index.html` 的 `core` 區）
`parse`、`sampleInto`（四面體，已對 OCIO 驗證）、`shrink`、`convert`、`applyImage`（8-bit）、`diffStats`、Worker 的 `check`／`preview` 訊息。`tests/test.cjs` 以字串切割取出 core，重構時要同步更新。

## 風險與未驗證（誠實標示）
- 規格目標 M1 上 1080p 拖曳 p95 ≤ 50 ms：沒有實機數據。推論 CPU JS 逐像素可能不足，P1 需要 WebGL／WebGPU 路徑並保留 CPU 參考實作。
- PNG 匯出需內嵌 sRGB 描述；`canvas.toBlob` 不會內嵌，需自寫 PNG 編碼與回讀驗證（±1 階）。
- 目前預覽只在 Chromium 驗證；內嵌色域描述檔（如 Display P3）轉換未驗證。
- 載體（瀏覽器或桌面應用）尚待決定。P3（影片、HDR）與 v1.2 規劃的暫緩範圍衝突，建議 P1 完成後再決定。
- 規劃文件中的版號（v1.2）與工具版號分開。
