# LUT 檢查台

[開啟線上工具](https://unnn3ing-oss.github.io/lut-checker/)

選取或拖入單一 3D .cube，或使用內建曲線試跑。支援檢查 17、33、65 點，僅 65 點可轉為 33 點。檔案上限為 32 MiB。

檔案在瀏覽器本機運算。下載 index.html 也可以離線使用。

工具比較 537,793 個樣點的 RGB 數值差。結果未評估感知色差及特定設備相容性，請保留原檔並在實際使用的軟體回匯確認。

## 照片預覽（v0.2）

LUT 檢查通過後，可載入單張 sRGB 的 JPEG／PNG 照片（長邊縮至 2048 px），用滑桿比較原圖與套色。65 點 LUT 另可切換 33 點縮格結果，並顯示整張預覽的 8-bit 碼值差（最大值、P99、差 ≥1 碼值的像素比例）。

- 必須先確認此 LUT 的輸入為 sRGB／Rec.709 顯示域；Log 輸入的技術 LUT 不可預覽。
- 輸出超出 0–1 的 LUT 不提供預覽，也不會被裁切。
- 預覽非成片：已轉為 sRGB 顯示，未驗證內嵌色域描述檔（如 Display P3）、γ 假設與其他軟體的插值差異。
- 照片只在本機處理，不上傳。

## 重跑測試

需要 Node.js 22、Python 3 與 Chromium。

```sh
python3 -m venv .venv
.venv/bin/pip install opencolorio==2.6.0 playwright pillow
node tests/test.cjs "$(mktemp -d)"
.venv/bin/python tests/verify.py
.venv/bin/python tests/browser_test.py
.venv/bin/python tests/browser_preview_test.py
```

