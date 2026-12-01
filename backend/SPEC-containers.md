# AzisabaCloud 任意コンテナ実行 仕様書 v0.1（第一弾）

## 1. 目的と範囲

内部利用者が、管理者の許可したリポジトリにある Docker イメージを、Minecraft サーバーと同じ操作感で作成・起動・停止・削除できるようにする。主な用途は GitHub Actions のセルフホストランナー、Claude Code の self-hosted environment、Discord Bot（Gateway 型）とする。

- 認証・認可、操作キュー、冪等性、エラー形式は `SPEC.md` に従う。本書は差分だけを定める。
- **初版の範囲外**：受信通信（Web 公開、クラスタ内 Service、HTTP Interactions 型の Discord Bot）、コンテナ内での Docker 実行（DinD）、`exec` によるコマンド実行、複数レプリカ、自動スケール、利用者ごとの上限。Web 公開は第二弾で設計する。

## 2. データモデル

既存の `servers` を拡張して、ワークロードの種別を持たせる。認可・操作・ファイル管理・ログは既存の仕組みを共有する。

| 変更 | 内容 |
| --- | --- |
| `servers.kind` | `enum('minecraft','container') NOT NULL DEFAULT 'minecraft'` |
| `servers.minecraft_version`、`servers.velocity_name` | NULL を許可する。`container` では NULL |
| `servers.configuration` | `container` では `{kind, image: {requested, resolved}, plan, storageClass, command?, args?, env, secretEnvNames, mountPath, runAsUser, runAsGroup}` |
| Kubernetes 名 | `ct-<UUID の16進>`。Minecraft の `mc-` と区別する |

マイグレーションは `006_containers.sql` とする。`operations.kind` と `database_slots` は変更しない。

## 3. 管理者設定

| 設定 | 内容 |
| --- | --- |
| `CONTAINER_NAMESPACE` | 既定値 `workloads-azisabacloud`。Minecraft とは別の Namespace に置き、Pod Security Admission の `restricted` を `enforce` する |
| カタログ `containers.allowedRepositories` | 指定を許可するリポジトリの配列。書式は DB 枠と同じ |
| カタログ `containers.presets` | `{id, label, image, mountPath?, command?, args?, env?, secretEnvNames?}` の配列。作成画面の初期値として使う。初版では GitHub ランナー、Claude self-hosted env、Discord Bot（Node.js・Python）を想定し、中身は実環境の検証で確定する |
| プラン | Minecraft と同じ `plans` を使い、CPU・メモリ・容量に適用する |

## 4. 払い出し

- 1つのコンテナサーバーごとに、**StatefulSet（`replicas` は 0 か 1）、RWX PVC、ファイル管理 Deployment、`<name>-env` Secret、NetworkPolicy** を作る。作成直後は停止状態とする。
- イメージ：許可リポジトリのタグか digest を受け付ける。作成時と変更時は解決済みの値を空にし、ワーカーが次の起動前に `crane digest` で digest を解決して `image.resolved` に保存する。それ以降は再起動しても同じ digest を使う。
- コンテナ名は `workload` とする。`command`・`args`・`env` は利用者の指定値をそのまま渡す。`$(VAR)` が展開されないよう、`$` はエスケープする。秘密環境変数は `<name>-env` Secret から `envFrom` で注入する。
- PVC は `mountPath` にマウントする（既定は `/data`）。ファイル管理サービスも同じ `runAsUser`・`runAsGroup` で動かし、ファイルの所有者をそろえる。
- Pod の共通設定：`automountServiceAccountToken: false`、`enableServiceLinks: false`。securityContext は `runAsNonRoot: true`、`runAsUser`・`runAsGroup`（既定は 1000/1000）、`allowPrivilegeEscalation: false`、`capabilities.drop: [ALL]`、`seccompProfile: RuntimeDefault`。Kuvel のラベルと Velocity の設定は付けない。
- 状態判定：起動完了は Pod が Ready になった時点とする（初版では probe を設定しない）。`CrashLoopBackOff`、イメージ取得の失敗、設定エラーは `error` とする。停止完了は Pod の終了で判定し、`terminationGracePeriodSeconds` は Minecraft と同じ設定値を使う。
- 設定変更・イメージ変更・秘密環境変数は、保存しただけでは稼働中のコンテナを再起動しない。次の起動時、ワーカーが StatefulSet をパッチして反映する。

## 5. 専用 DB 枠

- コンテナサーバーでも、SQL 枠と Redis 枠を `SPEC.md` 5章と同じ API で opt-in できる。DB はコンテナと同じ Namespace に作る。
- `restricted` の下で動かすため、DB の Pod には非 root の `runAsUser`・`runAsGroup`・`fsGroup`（公式イメージに合わせて 999）と、4章と同じ securityContext を指定する。
- DB の NetworkPolicy は、自分のコンテナ（`component=container`）からの接続を許可する。コンテナ側の egress にも、自分の DB への通信を許可する規則を加える。
- 接続情報は、次の起動時に環境変数として自動で注入する：`AZCLOUD_SQL_HOST`、`AZCLOUD_SQL_PORT`、`AZCLOUD_SQL_DATABASE`、`AZCLOUD_SQL_USER`、`AZCLOUD_SQL_PASSWORD`、`AZCLOUD_REDIS_HOST`、`AZCLOUD_REDIS_PORT`、`AZCLOUD_REDIS_PASSWORD`。パスワードは Secret 参照で渡す。利用者は `AZCLOUD_` で始まる名前を使えない。

## 6. 通信

| 方向 | 規則 |
| --- | --- |
| ingress | コンテナへの受信はすべて拒否する。ファイル管理と DB は既存の規則に従う |
| egress | DNS と、`0.0.0.0/0` から次を除いた範囲を許可する：`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`100.64.0.0/10`、`169.254.0.0/16`、クラスタの Pod CIDR と Service CIDR、管理者が追加した CIDR。自分の DB への通信は個別に許可する。IPv6 を使う場合も同じ考え方で定める |

egress の規則は、Terraform が Namespace 共通の NetworkPolicy（`component=container` が対象）として管理する。

## 7. HTTP API

`SPEC.md` 6章の API に、次を追加・変更する。

| メソッドとパス | 入出力と動作 |
| --- | --- |
| `GET /catalog` | `containers.allowedRepositories` と `containers.presets` を追加で返す |
| `POST /servers` | `kind: "container"` を指定した場合は、`name`、`planId`、`image` が必須。任意で `command`、`args`、`env`、`mountPath`、`runAsUser`、`runAsGroup`、`databases` を受け取る。`Idempotency-Key` が必要 |
| `GET /servers`、`GET /servers/{id}` | `kind` を返す。`container` では `minecraftVersion` と `velocityName` が `null` になり、`image`（指定値と解決済みの値）を返す |
| `GET /servers/{id}/container` | `manage` 権限を持つ利用者に、秘密値を除いた設定を返す |
| `PATCH /servers/{id}/container` | `image`、`command`、`args`、`env`、`mountPath`、`runAsUser`、`runAsGroup` の一部を更新する。操作の実行中と削除中は `409`。反映は次の起動時 |
| `GET /servers/{id}/secret-env` | 秘密環境変数の名前一覧だけを返す |
| `PUT /servers/{id}/secret-env/{name}`、`DELETE …` | `{value}` を Secret に書き込む、または削除する。値は応答・ログ・操作履歴に含めない。Secret の払い出し前は `409` |
| `GET /servers/{id}/logs`、`/files`、`/start`、`/stop`、`/restart`、`DELETE /servers/{id}`、`/databases` | Minecraft と共通。ログは `workload` コンテナから取得する |
| `/commands`、`/jvm-opts`、`/custom-server-jar` | `container` に対しては `400 unsupported_server_kind` を返す |

**入力の制限**

| 項目 | 制限 |
| --- | --- |
| `command`・`args` | それぞれ64要素以下で、各要素は4,096文字以下 |
| `env`・秘密環境変数の名前 | `^[A-Za-z_][A-Za-z0-9_]*$` に一致し、`AZCLOUD_` で始まらないもの。合計100個以下 |
| `env` の値 | 1つあたり32KiB 以下。秘密環境変数の値も合わせた合計は 512KiB 以下 |
| `mountPath` | `/` で始まる絶対パス。`/`、`/proc`、`/sys`、`/dev` とその配下は不可 |
| `runAsUser`・`runAsGroup` | 1〜65535 |

## 8. Kubernetes 権限と Terraform

- コンテナ用 Namespace を追加し、次を設定する：PSA ラベル（`enforce: restricted`）、default-deny、6章の egress 規則、パネル用の Role と RoleBinding。
- パネル用 Role では、`secrets` に `patch` を追加する（秘密環境変数の書き込みに使う）。`pods/exec` は付けない。

## 9. フロントエンド

- 作成画面で「Minecraft」か「コンテナ」を選べるようにする。コンテナでは、プリセット、許可リポジトリ、タグ、プラン、command・args、env、マウント先、UID・GID、DB 枠を指定する。
- 詳細画面に、コンテナ設定の編集、env の編集、秘密環境変数の編集（値は入力するだけで表示しない）、「次回起動時に反映」の表示を加える。
- コンテナでは、RCON の入力欄、JVM 引数、カスタム JAR、Velocity 名を表示しない。ログ、ファイル管理、DB 画面は共通のものを使う。

## 10. 実装内容

| 対象 | 変更 | 工数（人日） |
| --- | --- | --- |
| `migrations/006_containers.sql`、`server-store.ts` | `kind`、NULL の許可、型、`publicServer` | 0.5〜1 |
| `config.ts`、`catalog.json` | `CONTAINER_NAMESPACE`、カタログの `containers` と検証 | 0.5 |
| `server-routes.ts` | 作成の分岐、`/container`、`/secret-env`、種別による拒否 | 1.5〜2 |
| `provisioner.ts`、`kubernetes.ts`、`worker.ts` | `container()`、digest の解決、起動前のパッチ、状態判定、削除 | 2〜3 |
| `runtime-routes.ts` | ログを取得するコンテナ名の切り替え | 0.25 |
| DB 枠（`provisioner.ts` ほか） | restricted への対応、NetworkPolicy、接続情報の注入、コンテナでの API と UI | 1.5〜2 |
| `terraform/main.tf` | Namespace、PSA、RBAC、egress | 1 |
| フロントエンド | 作成・設定・秘密環境変数・表示の切り替え | 2〜3 |
| プリセット | ランナー、self-hosted env、Discord Bot | 0.5 |
| ドキュメントと実環境での検証 | | 2〜2.5 |
| **合計** | | **約12〜15.5** |

## 11. 受け入れ条件

1. 許可リポジトリ外のイメージ、root での実行、予約された環境変数名は `400` で拒否される。指定したタグは digest に固定され、再起動してもイメージが変わらない。
2. GitHub ランナー、self-hosted env、Discord Bot のプリセットが、`restricted` の下で起動して外部へ接続できる。
3. コンテナから、クラスタ内、プライベートアドレス、メタデータ、他のサーバー、Kubernetes API には到達できない。自分の DB には接続できる。
4. 秘密環境変数の値は、API の応答、ログ、操作履歴のどこにも出ない。次の起動で反映される。
5. 停止中も稼働中もファイル管理が使え、作成したファイルの所有者がコンテナの UID と一致する。削除すると、関連するリソースと PVC がすべて消える。

## 12. 実環境で確定する項目

- `nfs-client` で払い出したディレクトリに、非 root の UID が書き込めるか
- CNI が NetworkPolicy と ipBlock の `except` に対応しているか。ノードと LB のアドレス帯
- 各プリセットの具体的な中身。GitHub ランナーは、マウント先を `/home/runner/_work` などにし、起動のたびに登録トークンを取り直す方式とする。Claude self-hosted env は、必要なイメージ、トークン、接続先
- 公式の DB イメージが、非 root（UID 999）と `restricted` の下で正常に起動するか
