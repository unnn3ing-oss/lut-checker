# ColorGradeLab 桌面應用程式

macOS（Apple Silicon）上執行。需要 FFmpeg 7 以上（內含 ffmpeg 與 ffprobe）。RAW 照片預覽需要 LibRaw。

## 執行步驟

```sh
brew install ffmpeg libraw      # 只需要一次
cd app
npm install
npm start
```

應用程式會自動在 `/opt/homebrew/bin` 尋找 ffmpeg，並檢查版本。找不到或版本過舊時，畫面會顯示提示。
RAW 照片若顯示「需要安裝 LibRaw」，請執行 `brew install libraw` 後重新開啟。
代理檔存於本機快取資料夾，不會寫入原檔旁，匯出一律使用原檔。
