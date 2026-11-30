# AzisabaCloud フロントエンド

画面、API 連携、操作通知の仕様は [SPEC.md](SPEC.md) を参照してください。

## ローカル開発

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Vite は既定でポート 3000 を使います。バックエンドは別のポートで起動し、ローカルの HTTPS リバースプロキシから `/api/*` と `/auth/*` をバックエンドに転送します。UI と Vite の WebSocket は Vite に転送します。Discord のコールバック URL とバックエンドの `DISCORD_CALLBACK_URL` には、その公開オリジンの `/auth/discord/callback` を指定してください。バックエンドの準備手順は [backend/README.md](../backend/README.md) にあります。

ルートは `src/routes` に定義します。Vite または `pnpm generate-routes` が `src/routeTree.gen.ts` を生成します。

## 検証とビルド

```sh
pnpm lint
pnpm exec tsc --noEmit
pnpm build
```

ビルド成果物は `../backend/dist` に出力されます。バックエンドをその作業ディレクトリから起動すると、同じオリジンで UI と API を配信できます。コンテナ配備では、ビルド成果物を API コンテナの `/app/dist` に配置してください。
