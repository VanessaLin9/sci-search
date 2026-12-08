# PNAS 日期與來源覆蓋回歸資料

`etoc-2026-12-06.xml` 擷取自 2026-12-06 抓取的公開 PNAS feed，
保留 RSS 1.0 / RDF 命名空間、期別提示與兩篇不同日期的文章；省略摘要與作者。
來源是 `config/sources.json` 設定的公開 PNAS etoc URL：
https://www.pnas.org/action/showFeed?type=etoc&feed=rss&jc=PNAS

## 調查結果（2026-12-06）

- 實際呼叫本專案 `fetchRssSource`，以保存的 XML 取代網路回應。
  安裝的 rss-parser 3.13.0 會把 `dc:date` 轉成 `date`、`dc:date` **及 `isoDate`**，
  並非只有 `date`。`src/normalize.ts` 的既有 `isoDate ?? pubDate` 能正常讀取。
  rss-parser 的 `parseItemRss` 會呼叫 `setISODate`，後者讀 `pubDate || date`。
- 完整 feed 有 86 筆，正規化後 85 筆；`In This Issue` 依既有規則略過。
  85 篇日期分布為 11/16：3、11/20：4、11/23：33、11/24：27、11/25：18。
  這些是 `dc:date`，`prism:coverDate` 則為 12/01；最新原始項目日期 12/01
  屬於被略過的 `In This Issue`，最新可正規化文章日期為 11/25。
- 用既有報告日篩選：12/05 得 0 篇，11/23 得 33 篇。
  `08:00Z` 在台北仍為同一天，不是跨午夜偏移；也尚未進入生命科學 routing。
  測試同時確認 PNAS 仍使用設定的 `broad-science` 分流。
- 既有 2026-05-22 RSS 快照對照：PNAS 92 筆中 91 筆可正規化、Science 12/12、
  Cell 26/26；這些 RDF feed 的 `dc:date` 均有轉成 `isoDate`。
  `git log -S 'item.isoDate' -- src/normalize.ts` 與 blame 指向最初的 b3363d9
  （2026-05-18）；沒有近期移除 RDF 日期支援的證據。
- 從指定 logs 目錄的 `sci-search-audit.log` 中擷取既有工作流程來源摘要，依 run 去重，
  2026-11-03～12-02 共 30 個報告日：原始 3,035 筆、符合報告日 0 篇。
  現行 worktree 的 data 因保留期限，只剩指定範圍內 29 天（11/06～12/05，缺 12/03），
  這些成果中的 PNAS 也全部為 0；不把被清掉的資料當作可直接重播的 fixture。

可直接重現的機制是 **etoc 期別清單中較早的文章日期，無法符合目前嚴格的逐日窗口**。
現行 feed 不能重建歷史每一天的原始 XML、首次出現時間或 HTTP Last-Modified；
「按期別批次上架而晚到」能解釋這個現象，但歷史每一天是否完全同因仍屬推論。
因此不加無效的日期欄位補讀，也不直接改用 coverDate 或放寬日期窗口。

後續需由維護者選擇是否保留精確報告日、補收晚到文章（需跨日去重）、或另找可靠的
逐日來源。這次先保存每源的原始筆數、最新日期、日期不明數與零篇原因；不改收錄政策。
`feed-behind` 僅表示最新原始項目日期早於報告日，不宣稱 feed 已停更或當天沒有新文。

離線驗證：`node --import tsx --test test/quality/sourceCoverage.test.ts`。
縮小的 XML 只有三筆，測試中的數字相應為 3 筆／2 篇，並非完整 feed 的 86／85。
