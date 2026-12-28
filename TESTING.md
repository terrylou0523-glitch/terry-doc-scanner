# Terry Doc Scanner 測試與版本

使用 Node.js 24。測試會以合成圖片及模擬瀏覽器儲存執行，沒有相機、相簿或已儲存的文件參與。請在 repo 根目錄執行。

```sh
deps="$(mktemp -d)"
npm install --prefix "$deps" --no-save --no-package-lock --ignore-scripts --no-audit --no-fund @napi-rs/canvas@0.1.100
NODE_PATH="$deps/node_modules" node tests/ci.cjs
```

自動測試包括 8 項影像及 PDF 測試、7 項批次匯出測試。任何一項失敗都會令程序以非零狀態結束。匯出測試會刻意暫停解碼第二張圖，在只有第一張完成時切換至匯出頁，檢查分享及下載按鈕已停用。完成後會直接核對 PDF 裡的 10 張圖片及次序，再測試以下情況。

- 重開匯出頁，以及連按下載或重複分享。
- 舊版面合成較慢，待新版 PDF 就緒後才回傳。
- 切換輕量與高清，確認能在高清 PDF 找回原有 JPEG。
- 加入第 11 張圖後開關雙面補白，核對 12 頁及 11 頁兩個結果。
- 分享失敗時，確保不會自動下載已過期的版本。
- 模擬無法讀取的圖片，確認已完成的頁面仍在，並須先核對才能匯出。

## iPhone 實機覆核

以 Safari 或主畫面 App 匯入 10 張編號照片，處理途中進入匯出頁，待 PDF 就緒後儲存至「檔案」。檢查第 1 至 10 頁，再切換輕量及高清各存一次，核對頁序和細節。另以相機拍攝 1 張，檢查加入新頁後的補白。最後回到整理頁並重新開啟 App，確認已儲存的掃描仍在。自動測試不涵蓋實機相機、iOS 分享和瀏覽器持久儲存。

在應用程式網址後加上 `tests/selftest.html` 可另行執行 9 項瀏覽器測試，當中包括 8 項影像及 PDF 測試，以及只在瀏覽器執行的手機版面測試。後者載入實際整理頁的按鈕及樣式，模擬 10 張掃描，分別在 375 × 667、390 × 844 及 430 × 932 視窗核對四個批次操作按鈕的完整高度。

## 版本管理

每次提交 pull request 或更新 main，GitHub Actions 會執行測試及版本檢查。也可在 Actions 手動執行。工作流程只有讀取權限。

- `python3 .github/version.py` 會驗證 `VERSION` 和 `CHANGELOG.md`。版本格式為香港日期加當日修訂號，例如 `2026.12.28.1`。
- 準備新版本時執行 `python3 .github/version.py --bump "簡述改動"`。同日再更新會增加修訂號。將兩個檔案連同變更一併提交。
- 合併後如要標記正式版本，先確認本機 main 已同步且測試通過。執行 `python3 .github/version.py --tag` 會在乾淨的 main 建立本機註釋標籤，拒絕覆寫同名標籤。確認後用 `git push origin "refs/tags/v$(cat VERSION)"` 單獨發佈該標籤。
