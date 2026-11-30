# AzisabaCloud フロントエンド

画面、API 連携、操作通知の仕様は [SPEC.md](SPEC.md) を参照してください。

## ローカル開発

Vite の開発サーバーが画面を配信し、編集を HMR で反映します。`/api/*` と `/auth/*` は Vite がバックエンドへ転送するため、フロントエンドの変更だけならバックエンドの再ビルドや再配備は不要です。

テスト用 kind を使う場合は、リポジトリのルートで下記を別々のターミナルから実行します。

```sh
/tmp/azcloud-kind-local/kubectl \
  --kubeconfig /tmp/azcloud-kind-local/kubeconfig \
  --context kind-azisabacloud-local \
  -n azisabacloud-panel \
  port-forward svc/azisabacloud-api 17300:3000
```

```sh
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend dev --host 127.0.0.1 --port 17301
```

ブラウザで `http://127.0.0.1:17301/` を開きます。Vite の既定ポートは 3000、バックエンドの既定転送先は `http://127.0.0.1:17300` です。別のバックエンドを使う場合は `AZCLOUD_DEV_API_TARGET=http://127.0.0.1:別ポート` を指定して Vite を起動します。

Discord ログインも使う場合は、バックエンドの `DISCORD_CALLBACK_URL` と同じ HTTPS ホストから Vite にアクセスします。例えば、kind のコールバックが `https://azisabacloud.acrylicstyle.dev/auth/discord/callback` の場合は、HTTPS トンネルの転送先を `http://127.0.0.1:17301` に設定し、以下で Vite を起動します。

```sh
__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=azisabacloud.acrylicstyle.dev \
  pnpm --dir frontend dev --host 127.0.0.1 --port 17301
```

トンネルは画面・API・認証の全パスと、HMR 用の WebSocket を Vite に転送します。ブラウザで開くのは HTTPS のホスト名です。Discord に登録するコールバックとバックエンドの `DISCORD_CALLBACK_URL` は、その HTTPS オリジンの `/auth/discord/callback` に揃えます。

ルートは `src/routes` に定義します。Vite または `pnpm generate-routes` が `src/routeTree.gen.ts` を生成します。

## 検証とビルド

```sh
pnpm lint
pnpm exec tsc --noEmit
pnpm build
```

ビルド成果物は `../backend/dist` に出力されます。バックエンドをその作業ディレクトリから起動すると、同じオリジンで UI と API を配信できます。コンテナ配備では、ビルド成果物を API コンテナの `/app/dist` に配置してください。
