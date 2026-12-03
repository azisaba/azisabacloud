# AzisabaCloud バックエンド

Node.js 24 と MariaDB を使います。HTTPS を終端する Ingress で、同じオリジンからフロントエンドと API を提供してください。ビルド済みのフロントエンドを `dist/` に配置すると、API プロセスから配信できます。

```sh
pnpm install --frozen-lockfile
mariadb --defaults-extra-file=/path/to/client.cnf azcloud < migrations/001_auth.sql
mariadb --defaults-extra-file=/path/to/client.cnf azcloud < migrations/002_containers.sql
pnpm typecheck
pnpm test
pnpm start
```

環境変数は `.env.example` を `.env` にコピーし、空欄と配備先に依存する値を設定します。Node.js にファイルを読み込ませる場合は `node --env-file=.env src/index.ts` を使います。Kubernetes では設定値を ConfigMap、`DATABASE_URL` と `DISCORD_CLIENT_SECRET` を Secret として渡します。

| 環境変数 | 内容 |
| --- | --- |
| `DATABASE_URL` | 既存 MariaDB の接続 URL（`mariadb://user:password@host:3306/azcloud`）。Kubernetes Secret から渡す |
| `DATABASE_CA_FILE` | MariaDB の TLS 用 CA 証明書をマウントしたパス。指定時は証明書とサーバー名を検証する |
| `DISCORD_CLIENT_ID` | Discord OAuth アプリの ID |
| `DISCORD_CLIENT_SECRET` | Discord OAuth アプリのシークレット。Kubernetes Secret から渡す |
| `DISCORD_CALLBACK_URL` | Discord に登録した公開 HTTPS URL。パスは `/auth/discord/callback` |
| `DISCORD_GUILD_ID` | ロール確認先の Guild ID |
| `DISCORD_ALLOWED_ROLE_IDS` | 許可ロール ID のカンマ区切り |
| `SESSION_TTL_SECONDS` | セッション有効期間。既定値と上限は 43200 秒（12 時間）。新規ログイン時に適用 |
| `CATALOG_FILE` | 管理者が配備する公開用カタログ JSON のパス |
| `PORT` | HTTP ポート。既定値は 3000 |

カタログの JSON は下記の構造です。仕様は [`SPEC-containers.md`](SPEC-containers.md) を参照してください。

| キー | 内容 |
| --- | --- |
| `plans` | 全テンプレート共通のプラン。各項目は `id`、`cpu`、`memory`、`storage` |
| `minecraft.versions` | `minecraft` テンプレートで選べるバージョン。稼働確認済みの Minecraft と Paper の組み合わせを、`version`、`imageTag`、整数の `paperBuild` で登録する。空にすると Minecraft テンプレートを表示しない |
| `presets` | プリセットテンプレート。`id`、`label`、`description`、`spec`（コンテナ仕様の初期値）、`secretEnvNames`（入力を促す秘密 env の名前）。`spec.image` は `images.allowedRepositories` の範囲で指定する |
| `images.allowedRepositories` | 利用者がコンテナのイメージとして指定できるリポジトリ。`リポジトリ:タグ` または `リポジトリ@sha256:…` を受け付け、起動前に digest に固定する |
| `databases` | 専用 DB の製品ごとの既定イメージと許可リポジトリ |

Paper の標準配布元から指定ビルドを取得できない場合は、対象項目の `paperDownloadUrl` に、そのビルドに固定された管理者運用の HTTPS ミラー URL を指定できます。認証情報、クエリ、フラグメント付きの URL は使えません。URL はコンテナ作成時に保存され、公開カタログ API には含まれません。ミラーへのアクセスは network プロファイル `game` の egress 設定で許可します。

```json
{
  "plans": [],
  "minecraft": { "versions": [] },
  "presets": [],
  "images": { "allowedRepositories": [] },
  "databases": {
    "mysql": { "defaultImage": "mysql:latest", "allowedRepositories": ["mysql"] },
    "mariadb": { "defaultImage": "mariadb:latest", "allowedRepositories": ["mariadb"] },
    "redis": { "defaultImage": "redis:latest", "allowedRepositories": ["redis"] }
  }
}
```

`GET /auth/discord` からログインを開始します。ログイン済みの利用者は仕様書に記載の API を利用できます。変更系 API には公開オリジンと一致する `Origin` が必要です。`POST /auth/logout` は公開オリジンと一致する `Origin` ヘッダーを要求します。

## カタログを生成する

`backend/` で実行すると、`catalog.json` を生成します。既定では Minecraft 1.21.11、Java 21、CPU 2・メモリ 2 GiB・ストレージ 2 GiB のプランと、MySQL・MariaDB・Redis の既定設定を出力します。Paper のビルド番号は [PaperMC Downloads Service](https://docs.papermc.io/misc/downloads-service/) から取得します。

```sh
pnpm generate-catalog
pnpm generate-catalog --output catalog.next.json \
  --minecraft 1.21.11:java21 --minecraft 1.20.6:java21 \
  --plan small:1:2Gi:5Gi --plan medium:2:4Gi:10Gi
```

`--minecraft VERSION:IMAGE_TAG:PAPER_BUILD` で確認済みのビルドを固定できます。すべて固定した場合はオフラインで生成できます。指定したバージョンの安定ビルドを取得できなければ生成を中止します。既存ファイルへの上書きは行いません。`--output -` で標準出力に出せます。

生成後は対象環境で Paper の起動と Velocity からの接続を確認し、出力ファイルを `CATALOG_FILE` に指定してください。

## クラスタへの配備

既存 MariaDB に `migrations/` を番号順に適用してから API とワーカーを起動します。API とワーカーは同じ DB を使用します。Web API 用 Pod には `PROCESS_MODE=api`、操作ワーカー用 Pod には `PROCESS_MODE=worker` を設定します。既定の `all` は両方を同一プロセスで実行します。ワーカーが強制終了した場合は DB 接続の解放後に別のワーカーが未完了操作を再開します。

バックエンドは `docker build -t <backend-image> .`、ファイル管理と Paper 初期化の補助イメージは `docker build -t <files-image> runtime` でビルドできます。Pod に Terraform が作成した ServiceAccount を指定し、ラベル `app.kubernetes.io/name: azisabacloud` を付けます。フロントエンドを同梱する場合は `/app/dist` にビルド成果物を配置します。

ファイル管理の補助イメージを更新する場合は、ワーカーの `FILES_IMAGE` を新しいタグへ変更します。既存のコンテナにも適用するには、対応する `ct-<ID>-files` Deployment の `files` コンテナを同じイメージに更新します。

| 環境変数 | 内容 |
| --- | --- |
| `CONTAINER_NAMESPACE` | security プロファイル `restricted` のコンテナ（カスタム・プリセット）の配置先。既定値は `containers-azisabacloud`。Pod Security Admission の `restricted` を強制する |
| `MINECRAFT_NAMESPACE` | security プロファイル `minecraft`（Minecraft テンプレート）の配置先。既定値は `minecraft-azisabacloud` |
| `CONTAINER_STORAGE_CLASS` | コンテナのデータ用 RWX StorageClass。既定値は `nfs-client` |
| `VELOCITY_SECRET_NAME`、`VELOCITY_SECRET_KEY` | 各 Minecraft Namespace に配置した既存共有 Secret の名前とキー。キーの既定値は `secret` |
| `VELOCITY_NAME_PREFIX` | Kuvel 登録名の接頭辞。登録名は `<接頭辞><Discordユーザー名>-<サーバーID>` で、Pod の annotation に設定する。既定値は `azcloud-` |
| `KUVEL_DISCOVERY_KEY`、`KUVEL_NAME_KEY` | Kuvel 用 discovery ラベルと登録名キー。仕様書の公開既定値を使用 |
| `KUVEL_NO_SUFFIX_KEY` | 接尾辞を無効化するラベルキー。既定値は `kuvel.azisaba.net/disable-name-suffix` |
| `VELOCITY_ONLINE_MODE` | 既存 Velocity の `online-mode` と同じ値。既定値は `true` |
| `KUVEL_DISCOVERY_VALUE` | discovery ラベルの値。既定値は `true` |
| `KUVEL_INITIAL_SERVER` | 新規 StatefulSet のゲーム Pod に付ける `kuvel.azisaba.net/initial-server` の値。既定値は `false` |
| `FILES_IMAGE` | 補助イメージの参照 |
| `DB_STORAGE_CLASS`、`DB_STORAGE` | 専用 DB の RWO 用 StorageClass と容量。容量の既定値は `5Gi`。新規 opt-in 時の値を保存し、再試行でも使用する |
| `PANEL_PEER`、`VELOCITY_PEER` | 通信を許可する NetworkPolicy peer の JSON。namespaceSelector と podSelector の両方に matchLabels を指定 |
| `DB_ADMIN_PEERS` | 同形式の DB 管理サービス peer の JSON 配列。既定値は空配列 |
| `CLUSTER_DOMAIN` | Service DNS の suffix。既定値は `cluster.local` |
| `OPERATION_TIMEOUT_SECONDS` | readiness・削除待ちの各段階の上限。既定値は 600 秒 |
| `GAME_TERMINATION_GRACE_SECONDS` | ワールド保存を待つ猶予。既定値は 120 秒 |
| `FILE_MAX_BYTES` | 1 ファイルのアップロード・ダウンロード上限。既定値は 64 MiB |
| `WORKER_CONCURRENCY` | ワーカーが並行して実行する操作数。既定値は 4。同じユーザーの操作は同時に 1 つまで |
| `MAX_CONTAINERS_PER_USER` | 1 ユーザーが所有できるコンテナ数。既定値は 3 |
| `MAX_DATABASES_PER_USER` | 1 ユーザーが所有するコンテナ全体の専用 DB 枠数。既定値は 4 |
| `MAX_FILE_OPERATIONS`、`MAX_FILE_OPERATIONS_PER_USER` | API プロセス全体とユーザーごとの同時ファイル操作数。既定値は 8 と 2。超過時は `429` |
| `MAX_LOG_STREAMS`、`MAX_LOG_STREAMS_PER_USER` | 全体とユーザーごとの同時ログ配信数。既定値は 100 と 3。超過時は `429` |
| `LOG_STREAM_MAX_SECONDS` | 1 本のログ配信を閉じるまでの秒数。既定値は 1800。フロントエンドは自動で再接続する |
| `CLIENT_IP_HEADER` | OAuth のレート制限に使うクライアント IP ヘッダー（例: `cf-connecting-ip`）。前段のプロキシが必ず上書きする場合だけ指定する。未指定時は接続元アドレスを使う |
| `FILES_CPU_REQUEST`、`FILES_MEMORY_REQUEST`、`FILES_CPU_LIMIT`、`FILES_MEMORY_LIMIT` | ファイル管理コンテナのリソース。既定値は 50m・64Mi・500m・256Mi |
| `DB_SQL_*`、`DB_REDIS_*` | 専用 DB コンテナのリソース。上と同じ接尾辞で指定する。既定値は SQL が 100m・256Mi・1・1Gi、Redis が 50m・64Mi・500m・256Mi |

NetworkPolicy peer の形式は次のとおりです。

```json
{
  "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "panel"}},
  "podSelector": {"matchLabels": {"app.kubernetes.io/name": "azisabacloud"}}
}
```

Terraform では次の通信を設定します。クラスタの CNI が NetworkPolicy と ipBlock の `except` を適用することを確認してください。

| 変数 | 内容 |
| --- | --- |
| `game_egress` | network プロファイル `game`（Minecraft）の egress。DNS と Minecraft・Paper の取得先 |
| `dns_egress` | network プロファイル `internet`（カスタム・プリセット）で DNS を許可する egress ルール |
| `internet_egress_denied_cidrs`、`internet_egress_extra_denied_cidrs` | `internet` プロファイルで拒否する宛先。既定は RFC1918、`100.64.0.0/10`、`169.254.0.0/16`。ノードや LB がグローバル IP を持つ場合や、クラスタ CIDR がプライベート範囲外の場合は追加する |
| `panel_ingress`、`panel_egress` | Ingress から API への通信と、API・ワーカーから DNS、Kubernetes API、MariaDB、Discord、レジストリ、RCON・ファイル管理への通信 |
| `container_namespaces` | `restricted` プロファイル用 Namespace。Terraform が PSA の `restricted` ラベル付きで作成する |

カタログには既存 Velocity との接続試験を通過した安定版の組み合わせを登録します。NFS provisioner の reclaim policy とアーカイブ設定は実データの削除試験で確認します。データ用 PVC は、Minecraft では UID/GID 1000、それ以外のコンテナでは設定した UID/GID で書き込み可能な設定が必要です。

Terraform に `backend_image` を指定すると API とワーカーの Deployment、および `azisabacloud-api:3000` の ClusterIP Service を作成します。対象 Namespace に環境変数と `catalog.json` を持つ ConfigMap、`DATABASE_URL` と `DISCORD_CLIENT_SECRET` を持つ Secret を事前に作成します。名前は `backend_config_map` と `backend_secret` で指定できます。既存 HTTPS Ingress のバックエンドにはこの Service を指定します。

作成者以外に操作を許可する場合は、管理者が `container_permissions` に対象のコンテナ ID、Discord ユーザー ID、権限を登録します。閲覧には `read`、起動・停止・削除・DB の有効化・設定・秘密 env と操作履歴には `manage`、ログ・ファイル・コンソール・DB 接続情報にはそれぞれ `logs`、`files`、`console`、`database_connection` が必要です。

ファイル操作は DB の行ロックを転送中に保持せず、`container_file_leases` にリース行を登録してから転送します。削除はリースが切れるのを待ってからリソースを消します。

Minecraft コンテナの作成時には、所有者内で一意なサーバーID（英数字・`_`・`-` の 1〜16 文字）を指定します。Velocity の登録名は作成時の Discord ユーザー名とサーバーIDから作り、変更しません。

コンテナの設定（イメージ、command・args、env、Minecraft の `JVM_OPTS` など）と秘密 env は、管理権限を持つ利用者が保存できます。変更は停止後の次回起動で反映されます。ワーカーは起動のたびに Pod テンプレートを組み立て直し、ハッシュが変わっていれば置き換えます。

### 本番クラスタに GHCR イメージでデプロイする

以下はリポジトリのルートから実行する初回配備の例です。クラスタ・Namespace・公開ホスト名は本番の値に置き換えます。Terraform の Kubernetes provider にも kubectl と同じ本番 context を設定してください。

| データ | 本番での配置元 | コンテナ内の参照先 |
| --- | --- | --- |
| `catalog.json` | パネル用 Namespace の ConfigMap の `catalog.json` キー。Terraform の `backend_config_map` で名前を指定 | API とワーカーの `/catalog/catalog.json` |
| プラグインプリセット | パネル用 Namespace の既存 PVC。配布用 NFS などを使い、PVC のルートに公開する JAR を置く | API の `/app/plugin-presets`。Terraform の `plugin_presets_pvc` を指定すると読み取り専用でマウントされ、`PLUGIN_PRESET_DIRECTORY` も設定される |
| 導入済みプラグイン | 各 Minecraft コンテナのデータ PVC | `/data/plugins` |

1. GitHub Actions の成功した `Publish container images` 実行の Summary から、同じ `sha-<コミットの完全な SHA>` が付いた 2 つの参照を取得します。`ghcr.io/azisaba/azisabacloud/backend:sha-…` は API とワーカーで使い、フロントエンドを同梱しています。`ghcr.io/azisaba/azisabacloud/runtime:sha-…` はファイル管理と Paper 初期化で使います。
2. パネル用 Namespace を用意し、本番用 `catalog.json` と環境設定を ConfigMap に登録します。以下の例では Terraform の既定名 `azisabacloud` を使います。`panel.env` には本番の Discord OAuth コールバック・許可ロール、`SESSION_TTL_SECONDS=43200`、`MINECRAFT_NAMESPACE`、通信設定、および `FILES_IMAGE=<runtime の GHCR 参照>` を記載します。`backend.secret.env` には `DATABASE_URL` と `DISCORD_CLIENT_SECRET` を管理し、Git への登録を避けます。

   ```sh
   kubectl --context "$PROD_CONTEXT" -n "$PANEL_NAMESPACE" create configmap azisabacloud \
     --from-env-file=panel.env --from-file=catalog.json=/path/to/production/catalog.json \
     --dry-run=client -o yaml | kubectl --context "$PROD_CONTEXT" -n "$PANEL_NAMESPACE" apply -f -

   kubectl --context "$PROD_CONTEXT" -n "$PANEL_NAMESPACE" create secret generic azisabacloud \
     --from-env-file=backend.secret.env \
     --dry-run=client -o yaml | kubectl --context "$PROD_CONTEXT" -n "$PANEL_NAMESPACE" apply -f -
   ```

3. プリセットを使う場合は、配布用 PVC をパネル用 Namespace に作成し、管理者の書き込み経路からそのルートに確認済みの JAR を配置します。物理的な NFS 上のディレクトリは PV の設定で決まります。プリセットを使わない場合は `plugin_presets_pvc` を省略できます。
4. GHCR パッケージが非公開なら、読み取り権限のある資格情報で `kubernetes.io/dockerconfigjson` Secret を用意します。Secret と Pod は同じ Namespace に置きます。現行コードでは、パネル用 Namespace の `azisabacloud` ServiceAccount（Terraform の既定名）と、Minecraft 用とコンテナ用の各 Namespace の `default` ServiceAccount に `imagePullSecrets` を登録する方法が使えます。後者はゲーム Pod の初期化コンテナとファイル管理 Pod に必要です。既存の Pull Secret は保持し、各 Namespace の管理設定で登録します。初回に ServiceAccount や Minecraft 用 Namespace がまだない場合は、先に `backend_image = null` で Terraform の基盤だけを配備してから登録します。レジストリへの書き込み権限は不要です。[Kubernetes の Pull Secret 手順](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/#add-imagepullsecrets-to-a-service-account)
5. MariaDB へ未適用のマイグレーションを番号順に適用します。Terraform の本番変数に `panel_namespace`、`minecraft_namespaces`、`container_namespaces`、通信ルール、`backend_image=<backend の GHCR 参照>` と、必要なら `plugin_presets_pvc` を設定します。Terraform 管理外で既に作られている Minecraft 用 Namespace は `existing_minecraft_namespaces` で指定します。PVC や Pull Secret の前提を満たし、Terraform の初期化後に `terraform -chdir=backend/terraform plan -var-file=/path/to/production.tfvars` を実行し、対象を確認してから適用します。
6. API とワーカーが Ready になったら、HTTPS Ingress から `azisabacloud-api:3000` に接続します。Discord ログインとテストサーバーの起動・接続、ファイル管理、プリセット導入を確認します。カタログは両プロセスが起動時に読むため、配備後に更新する場合は API とワーカーへの反映が必要です。配布元の JAR は API が一覧取得時に読み直します。

### テスト用 kind にデプロイする

以下は既存のローカルクラスタ `azisabacloud-local` 用の手順です。リポジトリのルートで実行します。更新対象は Namespace `azisabacloud-panel` の `azisabacloud-api` と `azisabacloud-worker` です。両方が起動時にカタログを検証するため、`src/config.ts` の変更は両方に配備します。

```sh
kubectl_local() {
  /tmp/azcloud-kind-local/kubectl \
    --kubeconfig /tmp/azcloud-kind-local/kubeconfig \
    --context kind-azisabacloud-local \
    -n azisabacloud-panel "$@"
}
```

1. フロントエンドをビルドし、バックエンドと同じイメージに同梱します。バックエンドの通常の Docker ビルドでは `dist/` が除外されるため、同梱用に一時ディレクトリを使います。タグはデプロイごとに作り直します。

   ```sh
   tag=$(date -u +%Y%m%d%H%M%S)
   base="azisabacloud-backend:local-base-$tag"
   image="azisabacloud-backend:local-$tag"
   stage=$(mktemp -d)

   pnpm --dir frontend build &&
     docker build -t "$base" backend &&
     cp -a backend/dist "$stage/dist" &&
     printf 'FROM %s\nCOPY dist /app/dist\n' "$base" > "$stage/Dockerfile" &&
     docker build -t "$image" "$stage" &&
     /tmp/azcloud-kind-local/kind load docker-image "$image" --name azisabacloud-local
   ```

2. カタログの内容も変更した場合は、更新後の `catalog.json` を既存の ConfigMap に反映します。以下の例は `backend/catalog.json` を使います。バリデーションのコードだけを変更した場合は、この手順を省略できます。

   ```sh
   kubectl_local create configmap catalog \
     --from-file=catalog.json=backend/catalog.json \
     --dry-run=client -o yaml | kubectl_local apply -f -
   ```

3. イメージをロードしたシェルで続けて実行します。ワーカーのローリング更新が完了してから API を更新します。

   ```sh
   kubectl_local set image deployment/azisabacloud-worker worker="$image" &&
     kubectl_local rollout status deployment/azisabacloud-worker --timeout=120s &&
     kubectl_local set image deployment/azisabacloud-api api="$image" &&
     kubectl_local rollout status deployment/azisabacloud-api --timeout=120s
   ```

   起動に失敗した場合は、`kubectl_local logs deployment/azisabacloud-api --previous` または `kubectl_local logs deployment/azisabacloud-worker --previous` で直前のコンテナのログを確認できます。

ホストから画面を開くには、次のコマンドを実行したままブラウザで `http://127.0.0.1:17300/` にアクセスします。Discord ログインを試す場合は、`DISCORD_CALLBACK_URL` と同じ HTTPS オリジンから、この転送先にアクセスできるようにします。

```sh
kubectl_local port-forward svc/azisabacloud-api 17300:3000
```

#### ワーカーの環境変数だけを変更する

`KUVEL_INITIAL_SERVER` を変更する場合は、`backend/.env.local` に値を記録し、ワーカーの Deployment にも渡します。ファイルの変更だけでは Pod に反映されません。例えば有効にするには、上の `kubectl_local` を使って次を実行します。

```sh
kubectl_local set env deployment/azisabacloud-worker KUVEL_INITIAL_SERVER=true
kubectl_local rollout status deployment/azisabacloud-worker --timeout=120s
```

設定は以降に新規作成される StatefulSet の Pod テンプレートに反映されます。

### プラグインのワンクリック導入
Terraform で API を管理する場合は、パネルと同じ Namespace に配布用 PVC を用意し、`plugin_presets_pvc` に名前を指定します。API にのみ読み取り専用でマウントされます。

API コンテナに管理者が用意した JAR 専用ディレクトリを読み取り専用でマウントし、その絶対パスを `PLUGIN_PRESET_DIRECTORY` に設定します。例として `/app/plugin-presets` に `Vault.jar`、`LuckPerms.jar`、`ViaVersion.jar` を配置すると、ファイル管理のルートと `plugins` で選べます。ファイル名には半角英数字、ピリオド、アンダースコア、ハイフンを使用できます。各 JAR はファイル転送サイズの上限以内にしてください。

プリセットの導入は `minecraft` テンプレートのコンテナ（capability `plugins`）だけで使えます。導入には対象コンテナのファイル操作権限が必要です。選択した JAR は `/data/plugins` にコピーされます。同名のファイルがある場合はエラーになります。Minecraft への読み込みは次回起動時です。既存サーバーで使うには、各ファイルサービスも導入アクション対応のイメージに更新してください。
