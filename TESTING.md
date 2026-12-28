# Terry Doc Scanner 測試與版本

使用 Node.js 24。測試會以合成圖片及模擬瀏覽器儲存執行，沒有相機、相簿或已儲存的文件參與。請在 repo 根目錄執行。

```sh
deps="$(mktemp -d)"
npm install --prefix "$deps" --no-save --no-package-lock --ignore-scripts --no-audit --no-fund @napi-rs/canvas@0.1.100
NODE_PATH="$deps/node_modules" node tests/ci.cjs
```

批次處理未完成便進入匯出頁，有機會留下只含第一張圖和一頁補白的 PDF。請等所有圖片處理完畢，再進入匯出頁，核對每一頁內容。在 GitHub Actions 日誌中，此已知情況會顯示 XFAIL 警告。只有正常匯出 10 張圖的測試通過後，才會檢查這個例外。修正漏頁時，請在同一個 shell 執行嚴格測試，確認通過後移除例外。

```sh
STRICT_BATCH=1 NODE_PATH="$deps/node_modules" node tests/ci.cjs
```

相機、iOS 分享及真正的瀏覽器儲存須另以實機驗證。可在應用程式網址後加上 `tests/selftest.html` 開啟原有瀏覽器測試。

## 版本管理

每次提交 pull request 或更新 main，GitHub Actions 會執行測試及版本檢查。也可在 Actions 手動執行。工作流程只有讀取權限。

- `python3 .github/version.py` 會驗證 `VERSION` 和 `CHANGELOG.md`。版本格式為香港日期加當日修訂號，例如 `2026.12.28.1`。
- 準備新版本時執行 `python3 .github/version.py --bump "簡述改動"`。同日再更新會增加修訂號。將兩個檔案連同變更一併提交。
- 合併後如要標記正式版本，先確認本機 main 已同步且測試通過。執行 `python3 .github/version.py --tag` 會在乾淨的 main 建立本機註釋標籤，拒絕覆寫同名標籤。確認後用 `git push origin "refs/tags/v$(cat VERSION)"` 單獨發佈該標籤。
