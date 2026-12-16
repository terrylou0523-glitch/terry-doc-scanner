# Terry Sir 掃描神器 · 課堂試卷 & 書本 Scanner PWA

專為 iPhone 課堂快速掃描大量試卷與書籍設計嘅純本地 PWA 網頁 App（零廣告、零浮水印、無頁數限制、相片 100% 留喺手機本地處理）。

## 核心功能
- **防亂跳邊緣穩定器 + 鎖定框模式 (`🔒 鎖定框`)**：3 層時間濾波消除微震抖動、過濾手影／試卷內部表格誤跳；定好位鎖定後連掃 50 頁零跳動。
- **自然護色防過曝濾鏡 (`自然護色`)**：局部背景均光 + 彩度保護 + Soft-Knee 高光滾降，去除手機陰影同時保住螢光筆、彩色圖表與原子筆批改細節，唔會白到爆曝；另附 **黑白印卷** 供雙面影印。
- **掃書「跨頁一開二」 (`📖 雙頁一開二`)**：自動偵測書脊中縫，支援 **左 → 右**（數理／英文書）及 **右 → 左**（中文直排書）即時拆頁或事後微調中縫線。
- **雙面打印補白頁**：單數頁自動補 1 頁空白湊夠偶數頁，方便課堂雙面影印。
- **快速命名 + 一鍵存 iCloud Drive / Synology NAS**：點選科目／年級標籤即時組合安全檔名，預先合成 PDF 並一鍵喚起 iOS「儲存到檔案」。

---

## 1 分鐘部署到 GitHub Pages（iPhone 全域隨時用）

1. 去 GitHub 建立一個新 Repository（例如 `terry-doc-scanner`，設為 Public 或 Private 均可，免費帳號支援 Public repo GitHub Pages）。
2. 喺本資料夾執行：
   ```bash
   git remote add origin https://github.com/你的帳號/terry-doc-scanner.git
   git push -u origin main
   ```
3. 去 GitHub Repo → **Settings** → **Pages** → Source 揀 **GitHub Actions**（本專案已內建 `.github/workflows/deploy-pages.yml`）。
4. 等約 30 秒部署完成後，用 iPhone Safari 開啟顯示嘅 `https://你的帳號.github.io/terry-doc-scanner/`，按底部「分享」→ **「加至主畫面」** 即成為獨立離線 App！

---

## 喺 Mac 本地試玩（支援 HTTPS 開 iPhone 實時鏡頭）
- 純 HTTP（桌面測試 / 測試頁）：`./start.sh` → 開 `http://127.0.0.1:8788/`
- 本地自簽 HTTPS（同 Wi-Fi 下 iPhone 試實時相機）：`./start.sh --https`
