# SubsTracker

## 維護指令

```bash
npm install
npm run lint
npm test
```

本地開發：

```bash
npx wrangler dev --config wrangler.dev.toml --local
```

部署：

```bash
npm run deploy:safe
```

## 注意事項

- 部署所需的憑證與設定值應透過安全方式管理，不得提交至 Git。
- JWT 密鑰：建議改用 Worker Secret（`npx wrangler secret put JWT_SECRET`）。設定後程式優先讀 Secret、不再把密鑰寫進 KV config；未設定時維持舊行為（讀 KV 內既有值）。換密鑰會讓現有登入 session 失效，需重新登入；確認新密鑰可用後，可自行把 KV config 裡的舊 `JWT_SECRET` 移除。
- 修改部署設定或遷移資料前，先匯出並確認資料備份。
- 原始授權與版權聲明見 [LICENSE](./LICENSE)。
