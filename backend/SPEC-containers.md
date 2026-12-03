# AzisabaCloud コンテナ基盤 仕様書 v0.4（第一弾）

## 1. 目的と設計方針

内部利用者が Docker イメージを**コンテナ**として作成・起動・停止・削除できるようにする。Minecraft サーバー、Discord Bot、GitHub Actions のセルフホストランナー、Claude Code の self-hosted environment は、いずれも**コンテナの上に載る用途**であり、**テンプレート**として提供する。

```
コンテナ（すべてのワークロードの基本単位）
│  イメージ、プラン、ストレージ、env、秘密 env、DB 枠、ログ、ファイル、起動・停止
│
├─ テンプレートなし（カスタム）  イメージなどを利用者がすべて指定する
├─ プリセットテンプレート        初期値の組み合わせ。作成後は普通のコンテナと変わらない
│   ├─ discord-bot-node / discord-bot-python
│   └─ github-runner
└─ 管理テンプレート              ドライバが設定を組み立て、機能を足す
    └─ minecraft                イメージとバージョンの選択、Velocity 転送、Kuvel、RCON コンソール
```

- **コンテナ**は、すべてのワークロードに共通する機能を持つ。テンプレートはその上に「初期値」と「追加の機能・制約」を載せるだけで、コンテナの機能を置き換えない。
- **プリセットテンプレート**は宣言的なデータ（カタログの JSON）だけで作る。作成時に値をコンテナへ写し、それ以降はテンプレートに依存しない。
- **管理テンプレート**はコードでドライバを実装する。一部の項目を固定し（Minecraft のイメージなど）、コンソールなどの機能を追加する。
- API・データベース・Kubernetes のラベル・画面の名前は、すべて「サーバー」から「コンテナ」に変える。既存の `SPEC.md` は本書で置き換え、Minecraft 固有の部分は 4章の `minecraft` テンプレートに移す。
- **リリース前で利用者がいないため、旧 API・旧スキーマ・旧ラベルとの互換や、既存データ・既存リソースの移行は考えない。**
- **第一弾の範囲外**：受信通信の公開、DinD、`exec` によるコマンド実行、複数レプリカ、テンプレートごとの利用制限、プランの変更。利用者ごとのコンテナ数と DB 枠数の上限は、旧仕様から引き継いで全コンテナに適用する（`MAX_CONTAINERS_PER_USER`、`MAX_DATABASES_PER_USER`）。12章で拡張点を定める。

## 2. コンテナ

### 2.1 コンテナ仕様（`spec`）

| 項目 | 内容 | 既定値 |
| --- | --- | --- |
| `image` | 許可リポジトリのタグか digest。起動前に digest に固定する | 必須（テンプレートが決める場合を除く） |
| `command`・`args` | ENTRYPOINT と CMD の上書き | イメージの既定 |
| `env` | 環境変数 | なし |
| `mountPath` | 永続ボリュームのマウント先 | `/data` |
| `runAsUser`・`runAsGroup` | 実行する UID・GID（root は不可） | 1000/1000 |
| `planId` | CPU、メモリ、容量 | 必須 |

### 2.2 機能（capability）

API と画面は、テンプレート名ではなく機能の有無で分岐する。

| 機能 | 提供元 | 内容 |
| --- | --- | --- |
| `logs`、`files`、`env`、`secrets`、`databases` | コンテナ（全コンテナ） | ログ、ファイル管理、環境変数、秘密 env、専用 DB 枠 |
| `console` | 管理テンプレート | コマンドの送信（Minecraft では RCON） |
| `velocity` | `minecraft` | Velocity への登録と登録名の表示 |

### 2.3 プロファイル

| プロファイル | 内容 |
| --- | --- |
| security `restricted`（既定） | Namespace `containers-azisabacloud`、PSA `enforce: restricted`、`runAsNonRoot`、`allowPrivilegeEscalation: false`、`capabilities.drop: [ALL]`、`seccompProfile: RuntimeDefault` |
| security `minecraft` | Namespace `minecraft-azisabacloud` と、現行の itzg 用の設定。itzg を非 root で動かせることが確認できたら廃止し、`restricted` に寄せる |
| network `internet`（既定） | DNS と、`0.0.0.0/0` から RFC1918、`100.64.0.0/10`、`169.254.0.0/16`、クラスタ CIDR、管理者が追加した CIDR を除いた範囲 |
| network `game` | 既存の `game_egress`（DNS と、許可済みのダウンロード先） |

**プロファイルを変えられるのは管理テンプレートだけ**とする。プリセットや利用者の入力からは変えられない。

## 3. テンプレート

### 3.1 プリセットテンプレート

カタログの `presets` に、次の形式で登録する。カタログ全体は `{plans, minecraft: {versions}, presets, images: {allowedRepositories}, databases}` とする。

```jsonc
{ "id": "discord-bot-node", "label": "Discord Bot (Node.js)",
  "description": "...", "spec": { "image": "node:22", "command": ["sh", "-c", "cd /data && npm ci && node ."], "mountPath": "/data" },
  "secretEnvNames": ["DISCORD_TOKEN"] }
```

- 作成画面では、テンプレートの値が初期値として入る。利用者はそれを変更できる（イメージは許可リポジトリの範囲内に限る）。
- `secretEnvNames` は「入力を促す秘密 env の名前」で、作成後の画面に未設定の項目として表示する。
- 作成したコンテナにはテンプレート ID を記録するが、テンプレートの定義を後から変えても既存のコンテナには影響しない。
- 第一弾では `discord-bot-node`、`discord-bot-python`、`github-runner` を用意する。中身は実環境の検証で確定する。Claude Code のセルフホスト環境は、使うイメージと要件が決まってから追加する。

### 3.2 管理テンプレート（ドライバ）

バックエンドの `src/templates/<id>.ts` に置き、次のインターフェースを実装する。

```ts
interface TemplateDriver<Config> {
  id: string
  capabilities: Capability[]                       // コンテナの機能に追加するもの
  profile: { security: SecurityProfile; network: NetworkProfile }
  lockedSpec: (keyof ContainerSpec)[]              // 利用者が変えられない spec の項目
  reservedEnv: (name: string) => boolean
  parse(input: unknown, catalog: Catalog): Config  // templateConfig の検証。カタログの値はここで写す
  patch(current: Config, input: unknown, catalog: Catalog): Config
  publicView(config: Config, row: TemplateRow): unknown
  render(ctx: RenderContext, config: Config): Contribution  // イメージ、env、init コンテナ、ラベル、probe など
  ingress(ctx: RenderContext): NetworkRule[]
  console?: ConsoleProvider
  onCreate?(tx: Connection, container: Container, config: Config): Promise<void>  // 専用テーブルへの記録など
}
```

## 4. `minecraft` テンプレート

| 項目 | 内容 |
| --- | --- |
| `templateConfig` | `{version, serverId, jvmOpts?, customServerJar?}`。`serverId` は所有者内で一意な 1〜16 文字（英数字、`_`、`-`）で、作成後は変えられない。Velocity の登録名は `<接頭辞><Discord ユーザー名>-<serverId>` とする。`version` に対応するカタログのエントリ（Java タグ、Paper ビルド）を写して保存する |
| 固定する spec の項目 | `image`（`itzg/minecraft-server:<タグ>`）、`command`、`args`、`mountPath`（`/data`）、`runAsUser`、`runAsGroup` |
| 予約する env | `EULA`、`TYPE`、`VERSION`、`PAPER_*`、`CUSTOM_SERVER`、`RCON_*`、`ENABLE_RCON`、`JVM_OPTS`、`INIT_MEMORY`、`MAX_MEMORY`、`ONLINE_MODE`、`OVERRIDE_SERVER_PROPERTIES`、`SKIP_DOWNLOAD_DEFAULTS`、`AZCLOUD_*` |
| 追加する機能 | `console`（RCON）、`velocity` |
| プロファイル | security `minecraft`、network `game` |
| 組み立てに加えるもの | itzg 用の env、Velocity 転送設定の init コンテナ、Kuvel のラベルと登録名の annotation、ポート 25565 と 25575、`mc-health` probe、RCON の Secret（`<name>-rcon`）と headless Service |
| 受信 | Velocity から 25565、パネルから 25575 |
| 専用テーブル | `minecraft_containers`：`container_id`、`owner_id`、`server_id`、`minecraft_version`、`velocity_name`（UNIQUE）。`(owner_id, server_id)` も UNIQUE |

Paper の採用、対応するバージョンの選び方、Kuvel、modern forwarding の内容は、旧 `SPEC.md` 4章を引き継ぐ。Minecraft でも、利用者は予約名以外の env と秘密 env（プラグインの API キーなど）、DB 枠を使える。

## 5. データモデル

スキーマはコンテナを中心に作り直す。既存の `migrations/001`〜`005` は新しいスキーマに置き換え、開発用の DB とクラスタ上のリソースは作り直す。

| テーブル | 内容 |
| --- | --- |
| `containers` | `id`、`owner_id`、`name`、`template`（`varchar(64)`、NULL はカスタム）、`namespace`、`resource_name`、`storage_class`、`plan`（JSON）、`spec`（JSON、env を含む）、`template_config`（JSON）、`resolved_image`、`desired_state`、`observed_state`、`deleted_at` |
| `minecraft_containers` | `container_id`（主キー）、`owner_id`、`server_id`、`minecraft_version`、`velocity_name`（UNIQUE）。`(owner_id, server_id)` も UNIQUE |
| `container_permissions` | 権限は `read`、`manage`、`logs`、`files`、`console`、`database_connection` |
| `container_file_operations`、`container_file_leases` | ファイル操作のロックとリース。転送中は行ロックを持たず、削除はリースの終了を待つ |
| `database_slots`、`operations` | 外部キーは `container_id` |
| `users`、`sessions`、`idempotency_keys` | 構造は変えない。冪等性のスコープ名は `container:create` などとする |

Kubernetes のリソース名は、テンプレートによらず `ct-<UUID の16進>` とする。

### 5.1 Kubernetes のラベル

| キー | 値 | selector に含めるか |
| --- | --- | --- |
| `azisabacloud.net/container` | コンテナ ID（所有の確認に使う） | 含める |
| `azisabacloud.net/component` | `main`、`files`、`sql`、`redis` | 含める |
| `azisabacloud.net/template` | テンプレート ID。カスタムの場合は `custom` | 含めない |
| `azisabacloud.net/network-profile` | `internet`、`game` | 含めない |
| `app.kubernetes.io/managed-by` | `azisabacloud` | 含めない |

selector には、変わることのない `container` と `component` だけを入れる。テンプレートとプロファイルは Pod テンプレートのラベルにだけ付け、後から変えられるようにする。

## 6. 払い出し

- すべてのコンテナで、**StatefulSet（`replicas` は 0 か 1）、RWX PVC、ファイル管理 Deployment、`<name>-env` Secret、コンテナ単位の NetworkPolicy** を作る。作成直後は停止状態とする。
- Pod は、コンテナ仕様とプロファイルから組み立て、管理テンプレートの追加分を重ねて作る。共通の組み立てで入れるもの：securityContext、`automountServiceAccountToken: false`、`enableServiceLinks: false`、プランのリソース、PVC、`envFrom`（秘密 env）、DB の接続情報、ラベル。
- **起動時の反映**：起動操作では、停止中の StatefulSet について、組み立て直した Pod テンプレートと現在のテンプレートを比べ、差分があればテンプレート全体を置き換えてから scale する（現行の `updateGameEnvironment` はこの仕組みに置き換え、env 以外の変更も同じ方法で反映する）。設定変更は保存しても稼働中のコンテナを再起動せず、次の起動で反映する。
- **イメージの固定**：利用者が指定したイメージは、次の起動前に `crane digest` で digest に解決して保存する。管理テンプレートが決めるイメージはドライバに従う（`minecraft` は従来どおりタグを使う）。
- **状態判定**：起動完了はメインコンテナの Ready で判定する（probe は管理テンプレートだけが設定する）。停止完了は Pod の終了で判定する。`CrashLoopBackOff`、イメージ取得の失敗、設定エラーは `error` とする。
- メインコンテナの名前は、テンプレートによらず `main` とする。env の値、`command`、`args` に含まれる `$` は `$$` にエスケープし、`$(VAR)` が展開されないようにする。ファイル管理サービスは、コンテナと同じ UID・GID で動かす。

## 7. 専用 DB 枠と秘密 env

- **DB 枠**：すべてのコンテナで、SQL 枠と Redis 枠を opt-in できる。DB はコンテナと同じ Namespace に作り、securityContext はプロファイルに従う（`restricted` では UID・GID・fsGroup 999）。接続を許可するのは、自分のメインコンテナ（`component=main`）からだけとする。
- **接続情報の注入**：`AZCLOUD_SQL_HOST`、`AZCLOUD_SQL_PORT`、`AZCLOUD_SQL_DATABASE`、`AZCLOUD_SQL_USER`、`AZCLOUD_SQL_PASSWORD`、`AZCLOUD_REDIS_HOST`、`AZCLOUD_REDIS_PORT`、`AZCLOUD_REDIS_PASSWORD` を、次の起動時に注入する。パスワードは Secret 参照で渡す。
- **秘密 env**：値は `<name>-env` Secret にだけ保存する。API は名前だけを返し、値は応答、ログ、操作履歴に含めない。

## 8. HTTP API

認証のルートを除き、すべて `/api/v1` の配下に置く。

| メソッドとパス | 入出力と動作 |
| --- | --- |
| `GET /catalog` | `plans`、`templates`（プリセットと管理テンプレートの一覧と入力欄の情報）、`images.allowedRepositories`、`databases` |
| `GET /containers`、`GET /containers/{id}` | `id`、`name`、`template`、`capabilities`、`image`（指定値と解決済みの値）、`plan`、希望状態、観測状態、DB 枠、テンプレートの公開情報（例：`minecraft: {version, velocityName}`） |
| `POST /containers` | `{name, planId, template?, spec?, databases?, templateConfig?}`。env は `spec.env` に入れる。`template` を省略するとカスタム。管理テンプレートが固定する項目を指定すると `400`。`Idempotency-Key` が必要 |
| `GET /containers/{id}/settings`、`PATCH …` | `{spec, templateConfig, lockedSpec}` を返し、`{spec?, templateConfig?}` で部分更新する。イメージを変えると解決済みの digest を消す。`manage` 権限が必要。操作の実行中と削除中は `409`。反映は次の起動時 |
| `GET /containers/{id}/secrets` | `{names, missing}`。設定済みの名前と、テンプレートが求める未設定の名前 |
| `PUT /containers/{id}/secrets/{name}`、`DELETE …` | 値の書き込みと削除。Secret の払い出し前は `409` |
| `POST /containers/{id}/start`、`/stop`、`/restart`、`DELETE /containers/{id}` | 従来どおり。`202` と `operationId` を返す |
| `GET /operations/{operationId}` | 従来どおり。`containerId` を返す |
| `GET /containers/{id}/logs` | SSE。メインコンテナのログを返す |
| `POST /containers/{id}/console` | `{command}` を送る。機能 `console` が必要（ない場合は `400 unsupported_capability`）。停止中は `409` |
| `GET/POST/PUT/DELETE /containers/{id}/files?path=…` | 従来どおり。ルートは `mountPath` |
| `GET /containers/{id}/databases`、`POST …/{slot}`、`GET …/{slot}/connection` | 従来どおり |

旧 API の `/servers/*`、`/jvm-opts`、`/custom-server-jar`、`/commands` は削除し、上の API に統合する。

**入力の制限**

| 項目 | 制限 |
| --- | --- |
| `command`・`args` | それぞれ64要素以下で、各要素は4,096文字以下 |
| env・秘密 env の名前 | `^[A-Za-z_][A-Za-z0-9_]*$` に一致し、予約名でないもの。env と秘密 env はそれぞれ100個以下 |
| env の値 | 1つあたり32KiB 以下。秘密 env を合わせた合計は 512KiB 以下 |
| `mountPath` | `/` で始まる絶対パス。`/`、`/proc`、`/sys`、`/dev` とその配下は不可 |
| UID・GID | 1〜65535 |
| `jvmOpts`（`minecraft`） | 旧仕様どおり。制御文字を含まない 4,096 文字以下の 1 行 |

## 9. Kubernetes 権限と Terraform

- Namespace `containers-azisabacloud` を追加し、PSA ラベル（`enforce: restricted`）、default-deny、network プロファイルごとの egress、パネル用の Role と RoleBinding を設定する。
- egress の規則は、Pod のラベル `azisabacloud.net/network-profile` を対象に、プロファイル単位で Terraform が管理する。
- Role では、`secrets` に `patch`（秘密 env の書き込み用）を追加する。`pods/exec` は付けない。
- 設定値：バックエンドの環境変数 `CONTAINER_NAMESPACE`、`MINECRAFT_NAMESPACE`、`CONTAINER_STORAGE_CLASS`。Terraform の変数 `container_namespaces`、`dns_egress`、`internet_egress_denied_cidrs`、`internet_egress_extra_denied_cidrs`。

## 10. フロントエンド

- ルートを `/servers/...` から `/containers/...` に変え、表示上の名前も「コンテナ」にする。
- 作成画面は「テンプレートを選ぶ（カスタムを含む）→ テンプレートの入力欄 → 共通の入力欄（イメージ、プラン、env、秘密 env、DB）」の順にする。管理テンプレートが固定する項目は表示しない。
- 詳細画面のタブとコントロールは、`capabilities` で表示を切り替える。
- 管理テンプレートの入力部品は `src/components/templates/<id>.tsx` に置く。プリセットは部品を足さずに、カタログのデータだけで追加できる。

## 11. 実装内容と工数

| 作業 | 内容 | 工数（人日） |
| --- | --- | --- |
| スキーマの作り直し | マイグレーションの置き換え、store、型 | 1 |
| テンプレートの仕組みと Minecraft の移植 | `src/templates/`、プリセットの展開、Provisioner の共通化、`game()` の分解 | 2.5〜3.5 |
| コンテナの組み立て | 検証、digest の解決、restricted、プロファイル | 1.5〜2 |
| env と秘密 env | API、Secret、予約名 | 1 |
| 起動時のテンプレート置き換え | `updateGameEnvironment` の置き換え | 0.5〜1 |
| API | `/containers` への作り直し、`settings`、`console`、機能による判定 | 1.5〜2 |
| DB 枠の共通化 | プロファイルへの対応、NetworkPolicy、接続情報の注入 | 1.5〜2 |
| Terraform | 新しい Namespace、PSA、RBAC、プロファイル別の egress | 1 |
| フロントエンド | ルートと名前の変更、テンプレートの選択、機能による表示の切り替え、設定画面と秘密 env の画面 | 3〜4 |
| テスト | マニフェスト組み立てのスナップショットテスト（`node:test`）。Minecraft の Pod が、ラベルと名前を除いて現行の実装と同じ内容になることの確認を含む | 1 |
| プリセット、ドキュメント、実環境での検証 | | 2.5〜3 |
| **合計** | | **約17〜22.5（1 人で 3.5〜4.5 週間）** |

## 12. 将来の拡張と拡張点

| 将来の機能 | 拡張点 |
| --- | --- |
| 新しい用途（Web アプリ、各種 Bot など） | まずプリセットとして足す（コード変更なし）。特別な処理が要るときだけ管理テンプレートにする |
| 新しい管理テンプレート（Velocity プロキシ、Bedrock、Fabric/Forge、GitHub ランナーの登録トークン自動更新など） | `src/templates/` と `components/templates/` にドライバを足す |
| Web 公開（Ingress、HTTPRoute） | コンテナ仕様に `exposures[]`、機能 `exposure`、受信用の network プロファイルを足す |
| コンテナ内でのコマンド実行 | コンテナの既定の `ConsoleProvider` として exec を足す |
| 複数レプリカ、サイドカー、複数のボリューム | コンテナ仕様に `replicas`、`sidecars`、`volumes` を足す |
| プランの変更 | `settings` で `planId` を変えられるようにし、次の起動で反映する |
| テンプレートごとの利用制限 | テンプレートと機能の単位でポリシーを判定する層を足す |

## 13. 受け入れ条件

1. `minecraft` テンプレートで作ったコンテナが、現行の実装と同じように動く（起動・停止・Velocity からの接続・RCON・ファイル・DB）。
2. カスタムと各プリセットのコンテナが `restricted` の下で起動し、外部へ接続できる。クラスタ内、プライベートアドレス、メタデータ、他のコンテナ、Kubernetes API には到達できない。自分の DB には接続できる。
3. 許可リポジトリ外のイメージ、root での実行、予約された env 名、管理テンプレートが固定する項目の変更は `400` で拒否される。利用者が指定したイメージは digest に固定され、再起動しても変わらない。
4. 秘密 env の値は、API の応答、ログ、操作履歴のどこにも出ない。テンプレートの種類によらず、次の起動時に反映される。
5. プリセットはカタログへの追加だけで作成画面に現れ、そのまま作成できる。画面の表示は機能の有無だけで切り替わる。

## 14. 実環境で確定する項目

- `nfs-client` で払い出したディレクトリに、非 root の UID が書き込めるか
- CNI が NetworkPolicy と ipBlock の `except` に対応しているか。ノードと LB のアドレス帯
- itzg を非 root で動かせるか（security プロファイル `minecraft` を廃止できるかの判断に使う）
- 公式の DB イメージが、UID 999 と `restricted` の下で正常に起動するか
- 各プリセットの具体的な中身。GitHub ランナーのマウント先と登録トークンの取り直し方。Claude self-hosted env に必要なイメージ、トークン、接続先
