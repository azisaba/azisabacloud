# AzisabaCloud ワークロード基盤 仕様書 v0.2（第一弾）

## 1. 目的と設計方針

内部利用者が任意の Docker イメージを、Minecraft サーバーと同じ操作感で作成・起動・停止・削除できるようにする。主な用途は GitHub Actions のセルフホストランナー、Claude Code の self-hosted environment、Discord Bot（Gateway 型）とする。

**Minecraft もコンテナの一種として扱う。** 起動・停止、ファイル管理、ログ、環境変数、専用 DB、通信制御は、すべてのワークロードに共通の**コンテナ基盤**が担う。Minecraft に固有の処理（イメージとバージョンの選び方、Velocity 転送の設定、Kuvel への登録、RCON、`mc-health`）は**種別ドライバ**に分ける。新しい種類のワークロードはドライバを追加するだけで足し、共通の機能は全種別にまとめて提供する。

- 認証・認可、操作キュー、冪等性、エラー形式は `SPEC.md` に従う。本書は差分だけを定める。`SPEC.md` 4章と 5章の内容は、本書の種別ドライバと共通基盤に移す。
- **第一弾の範囲外**：受信通信の公開、コンテナ内での Docker 実行（DinD）、`exec` によるコマンド実行、複数レプリカ、利用者ごとの上限、プランの変更。11章で、これらを後から追加できる拡張点を定める。

## 2. 概念モデル

```
ワークロード（API 上の名前は従来どおり server）
├─ 共通コンテナ仕様   プラン、ストレージ、env、秘密 env、DB 枠、状態、操作
├─ 種別 (type)        minecraft | container | 将来追加する種別
│   └─ 種別設定        minecraft: バージョン、jvmOpts、カスタム JAR
│                     container: イメージ、command、args、マウント先、UID・GID
├─ 機能 (capability)  logs、files、databases、env、commands、velocity …
└─ プロファイル        security（restricted | minecraft）、network（internet | game）
```

- **機能**：種別ごとに、どの機能を持つかを宣言する。API とフロントエンドは種別名ではなく機能の有無で分岐する。これにより、新しい種別を足してもフロントエンドを変えずに済むようにする。
- **プロファイル**：種別ごとに、配置先の Namespace、securityContext、egress の規則を選ぶ。プロファイルは Pod のラベル `azisabacloud.net/network-profile` で表し、Terraform がプロファイル単位の NetworkPolicy を管理する。

## 3. 種別ドライバ

バックエンドの `src/types/<種別>.ts` に置き、次のインターフェースを実装する。

```ts
interface WorkloadType<Config> {
  id: string
  capabilities: Capability[]
  profile: { security: SecurityProfile; network: NetworkProfile }
  reservedEnv: (name: string) => boolean           // 利用者が使えない環境変数名
  parse(input: unknown, catalog: Catalog): Config  // 作成時の入力の検証。カタログの値はここで設定に写す
  patch(current: Config, input: unknown, catalog: Catalog): Config  // 設定変更
  publicView(config: Config): unknown              // API で返す内容
  render(ctx: RenderContext, config: Config): TypeContribution  // Pod の組み立てに加える内容
  ingress(ctx: RenderContext): NetworkRule[]       // サーバー単位で許可する受信
  resolve?(config: Config): Promise<Config>        // 起動前の digest 解決など
  commands?: CommandProvider                       // RCON など。capability が commands のときだけ
}
```

`TypeContribution` に含めるもの：メインコンテナのイメージ、名前、command、args、env、ポート、readiness probe、マウント先、init コンテナ、Pod のラベルと annotation、securityContext の上書き（プロファイルの範囲内に限る）。

| 項目 | `minecraft` | `container` |
| --- | --- | --- |
| 機能 | logs、files、databases、env、commands、velocity | logs、files、databases、env |
| プロファイル | security `minecraft`、network `game` | security `restricted`、network `internet` |
| イメージ | カタログのバージョンに対応する `itzg/minecraft-server:<タグ>` | 許可リポジトリのタグか digest。起動前に digest に固定する |
| メインコンテナ | `minecraft`（既存の名前のまま） | `workload` |
| 種別が加えるもの | itzg 用の env、Velocity 転送設定の init コンテナ、Kuvel のラベル、`mc-health` | 利用者が指定した command、args、マウント先、UID・GID |
| 受信 | Velocity から 25565、パネルから 25575 | なし |
| 予約された env | itzg が使う env（`EULA`、`TYPE`、`VERSION`、`RCON_*`、`JVM_OPTS` など）と `AZCLOUD_*` | `AZCLOUD_*` |
| コマンド | RCON | なし |

## 4. データモデル

| 変更 | 内容 |
| --- | --- |
| `servers.type` | `varchar(32) NOT NULL`。既存の行は `minecraft`。種別を増やしても DDL を変えずに済むよう enum にはしない。値の検証はアプリで行う |
| `servers.spec` | 共通コンテナ仕様の JSON：`{plan, storageClass, env, secretEnvNames}` |
| `servers.type_config` | 種別設定の JSON。Minecraft は `{minecraft（カタログの値を写したもの）, jvmOpts?, customServerJar?}`、container は `{image: {requested, resolved}, command?, args?, mountPath, runAsUser, runAsGroup}` |
| `minecraft_servers` | `server_id`（主キー）、`minecraft_version`、`velocity_name`（UNIQUE）を持つ種別専用テーブル。一意制約や検索が必要な種別固有の値は、種別ごとのテーブルに置く |
| Kubernetes 名 | 新しいワークロードは `wl-<UUID の16進>`。既存の `mc-…` は保存済みの名前をそのまま使う |

**既存データの移行は 2 段階で行う。**

1. `006_workloads.sql`：列とテーブルを追加し、`configuration` を `spec` と `type_config` に、`minecraft_version` と `velocity_name` を `minecraft_servers` に写す。新しいコードは新しい列だけを読む。
2. 次のリリースの `007`：旧列（`configuration`、`minecraft_version`、`velocity_name`）を削除する。

## 5. 払い出し

- 全種別で、**StatefulSet（`replicas` は 0 か 1）、RWX PVC、ファイル管理 Deployment、`<name>-env` Secret、サーバー単位の NetworkPolicy（受信と DB）** を作る。作成直後は停止状態とする。
- Pod は、共通の組み立てに種別の追加分を合わせて作る。共通の組み立てでは、プロファイルの securityContext、`automountServiceAccountToken: false`、`enableServiceLinks: false`、プランのリソース、PVC、`envFrom`（秘密 env）、DB の接続情報、所有ラベルとプロファイルのラベルを入れる。
- **起動時の反映を全種別で統一する**：起動操作では、停止中の StatefulSet について、組み立て直した Pod テンプレートと現在のテンプレートを比べ、差分があればテンプレート全体を置き換えてから scale する。既存の `updateGameEnvironment`（env の差分だけをパッチする処理）はこの仕組みに置き換える。設定、env、秘密 env、イメージの変更は、保存しても稼働中のコンテナを再起動せず、次の起動で反映する。
- 状態判定は共通とする。起動完了はメインコンテナの Ready で判定する（probe は種別が決める。`container` は設定しない）。停止完了は Pod の終了で判定する。`CrashLoopBackOff`、イメージ取得の失敗、設定エラーは `error` とする。
- env の値に含まれる `$` はエスケープし、`$(VAR)` が展開されないようにする。
- ファイル管理サービスは、ワークロードと同じ UID・GID で動かす。

## 6. セキュリティと通信のプロファイル

| プロファイル | 内容 |
| --- | --- |
| security `restricted` | Namespace `workloads-azisabacloud` に、Pod Security Admission の `enforce: restricted` を付ける。`runAsNonRoot`、UID・GID（既定は 1000）、`allowPrivilegeEscalation: false`、`capabilities.drop: [ALL]`、`seccompProfile: RuntimeDefault` |
| security `minecraft` | 既存の Namespace `minecraft-azisabacloud` と現行の設定。itzg を非 root で動かせることが実環境で確認できたら、`restricted` に移す |
| network `internet` | DNS と、`0.0.0.0/0` から次を除いた範囲を許可する：RFC1918、`100.64.0.0/10`、`169.254.0.0/16`、クラスタ CIDR、管理者が追加した CIDR |
| network `game` | 既存の `game_egress`（DNS と、許可済みのダウンロード先） |

- Namespace は、`WORKLOAD_NAMESPACES`（プロファイルから Namespace への対応表）で設定する。作成時の Namespace はサーバーごとに保存する（既存どおり）。
- プロファイル単位の egress は Terraform の NetworkPolicy が、サーバー単位の受信と DB への通信はバックエンドが作る。

## 7. 環境変数と専用 DB 枠（全種別共通）

- **env**：機能 `env` を持つ種別では、利用者が env を設定できる。種別の予約名は `400` で拒否する。Minecraft でも、プラグインの API キーなどを渡せるようになる。
- **秘密 env**：値は `<name>-env` Secret にだけ保存する。API は名前だけを返し、値は応答、ログ、操作履歴に含めない。
- **DB 枠**：`SPEC.md` 5章の内容を全種別に広げる。DB はワークロードと同じ Namespace に作り、securityContext はプロファイルに従う（`restricted` では UID・GID・fsGroup 999）。接続を許可するのは、自分のワークロード（`azisabacloud.net/component=main`）からだけとする。
- **接続情報の注入**：`AZCLOUD_SQL_HOST`、`AZCLOUD_SQL_PORT`、`AZCLOUD_SQL_DATABASE`、`AZCLOUD_SQL_USER`、`AZCLOUD_SQL_PASSWORD`、`AZCLOUD_REDIS_HOST`、`AZCLOUD_REDIS_PORT`、`AZCLOUD_REDIS_PASSWORD` を、次の起動時に注入する。パスワードは Secret 参照で渡す。
- 既存のコンポーネントラベル `game` は、新しいワークロードでは `main` にする。既存の Minecraft では、テンプレートを置き換えるとき（5章）に `main` へ移す。DB の NetworkPolicy は移行期間中、両方のラベルを許可する。

## 8. HTTP API

`SPEC.md` 6章の API に、次を追加・変更する。既存のフロントエンドが壊れないよう、互換のための扱いを残す。

| メソッドとパス | 入出力と動作 |
| --- | --- |
| `GET /catalog` | `types.minecraft`（従来の `minecraftVersions`）と `types.container`（`allowedRepositories`、`presets`）を返す。`plans` は共通。互換のため、従来の `minecraftVersions` も当面残す |
| `POST /servers` | `{type, name, planId, env?, databases?, minecraft?: {version, jvmOpts?, customServerJar?}, container?: {image, command?, args?, mountPath?, runAsUser?, runAsGroup?}}`。`type` がなく `minecraftVersion` がある場合は、従来の Minecraft 作成として扱う |
| `GET /servers`、`GET /servers/{id}` | `type`、`capabilities`、種別ごとの公開情報（`minecraft: {version, velocityName}`、`container: {image}`）を返す。従来の `minecraftVersion` と `velocityName` も当面残す |
| `GET /servers/{id}/settings`、`PATCH …` | `{env, minecraft?: {jvmOpts, customServerJar}, container?: {image, command, args, mountPath, runAsUser, runAsGroup}}` を取得・部分更新する。`manage` 権限が必要。操作の実行中と削除中は `409`。反映は次の起動時 |
| `GET /servers/{id}/jvm-opts`、`/custom-server-jar` | `settings` の別名として残す |
| `GET /servers/{id}/secret-env`、`PUT /…/{name}`、`DELETE /…/{name}` | 名前一覧の取得、値の書き込み、削除。Secret の払い出し前は `409` |
| `/commands` | 機能 `commands` を持たない種別には `400 unsupported_capability` を返す。ほかの機能に依存する API も同じ扱いにする |

**入力の制限**

| 項目 | 制限 |
| --- | --- |
| `command`・`args` | それぞれ64要素以下で、各要素は4,096文字以下 |
| env・秘密 env の名前 | `^[A-Za-z_][A-Za-z0-9_]*$` に一致し、予約名でないもの。合計100個以下 |
| env の値 | 1つあたり32KiB 以下。秘密 env を合わせた合計は 512KiB 以下 |
| `mountPath` | `/` で始まる絶対パス。`/`、`/proc`、`/sys`、`/dev` とその配下は不可 |
| UID・GID | 1〜65535 |

## 9. カタログと管理者設定

```jsonc
{
  "plans": [ /* 全種別共通。将来、"types": [...] で使える種別を絞れるようにする */ ],
  "types": {
    "minecraft": { "versions": [ /* 従来の minecraftVersions */ ] },
    "container": {
      "allowedRepositories": ["ghcr.io/actions/actions-runner", "..."],
      "presets": [{ "id": "github-runner", "label": "...", "image": "...", "mountPath": "...", "command": [], "env": {}, "secretEnvNames": [] }]
    }
  },
  "databases": { /* 従来どおり */ }
}
```

- 新しい環境変数：`WORKLOAD_NAMESPACES`、`EGRESS_DENY_EXTRA_CIDRS`（Terraform 側）。
- プリセットは、第一弾では GitHub ランナー、Claude self-hosted env、Discord Bot（Node.js・Python）を想定する。中身は実環境の検証で確定する。

## 10. フロントエンド

- 作成画面は「種別を選ぶ → 種別ごとの入力欄 → 共通の入力欄（プラン、env、DB）」の順にする。
- 詳細画面のタブとコントロール（コンソール入力、DB、Velocity 名など）は、`capabilities` で表示を切り替える。
- 種別ごとの入力欄は、`src/components/types/<種別>.tsx` に分ける。新しい種別はこの部品を足すだけで追加できるようにする。

## 11. 将来の拡張と拡張点

| 将来の機能 | 拡張点 |
| --- | --- |
| Web 公開（Ingress、HTTPRoute） | 共通仕様に `exposures[]`、機能 `exposure`、受信用の network プロファイルを足す |
| コンテナ内でのコマンド実行 | `CommandProvider` に exec の実装を足し、機能 `commands` を付ける |
| 新しい種別（Velocity プロキシ、Bedrock、Fabric/Forge など） | `src/types/` と `components/types/` にドライバを足す。種別固有の一意な値は専用テーブルに置く |
| 複数レプリカ、サイドカー、複数のボリューム | 共通仕様に `replicas`、`sidecars`、`volumes` を足す。状態判定と組み立ては共通部分を広げる |
| プランの変更 | `settings` に `planId` を足し、次の起動で反映する |
| 上限、クォータ、作成できるロールの制限 | 種別と機能の単位でポリシーを判定する層を足す |
| Minecraft の `restricted` 化 | `minecraft` 種別の security プロファイルを変え、Namespace を移す |

## 12. 実装内容と工数

| 作業 | 内容 | 工数（人日） |
| --- | --- | --- |
| 種別ドライバの仕組みと Minecraft の移植 | `src/types/`、Provisioner の共通化、既存 `game()` の分解 | 2〜3 |
| データ移行 | `006`、`007`、store、型 | 1〜1.5 |
| `container` 種別 | 検証、組み立て、digest の解決、プリセット | 1.5〜2 |
| env と秘密 env（全種別） | API、Secret、予約名 | 1 |
| 起動時のテンプレート置き換え | `updateGameEnvironment` の置き換え、ラベルの移行 | 1 |
| API | 作成、`settings`、機能による判定、互換の維持 | 1.5〜2 |
| DB 枠の共通化 | プロファイルへの対応、NetworkPolicy、接続情報の注入 | 1.5〜2 |
| Terraform | 新しい Namespace、PSA、RBAC（`secrets` の `patch`）、プロファイル別の egress | 1 |
| フロントエンド | 機能による表示の切り替え、種別ごとの部品、設定画面と秘密 env の画面 | 2.5〜3.5 |
| テスト | マニフェスト組み立てのスナップショットテスト（`node:test`）。既存の Minecraft のテンプレートが移植の前後で変わらないことの確認を含む | 1 |
| ドキュメントと実環境での検証 | `SPEC.md` の整理、プリセット、検証 | 2.5〜3 |
| **合計** | | **約17〜22（1 人で 3.5〜4.5 週間）** |

## 13. 受け入れ条件

1. **移植の前後で、既存の Minecraft サーバーの起動・停止・Velocity からの接続・RCON・ファイル・DB が同じように動く。** 組み立てた Pod テンプレートは、ラベルの移行以外で差分が出ない。
2. 許可リポジトリ外のイメージ、root での実行、予約された env 名は `400` で拒否される。`container` のイメージは digest に固定され、再起動しても変わらない。
3. GitHub ランナー、self-hosted env、Discord Bot のプリセットが、`restricted` の下で起動して外部へ接続できる。クラスタ内、プライベートアドレス、メタデータ、他のサーバー、Kubernetes API には到達できない。自分の DB には接続できる。
4. 秘密 env の値は、API の応答、ログ、操作履歴のどこにも出ない。両方の種別で、次の起動時に反映される。
5. フロントエンドは、機能の有無だけで表示が切り替わる。種別名で分岐する箇所は、種別ごとの入力部品の中に限られる。

## 14. 実環境で確定する項目

- `nfs-client` で払い出したディレクトリに、非 root の UID が書き込めるか
- CNI が NetworkPolicy と ipBlock の `except` に対応しているか。ノードと LB のアドレス帯
- itzg を非 root で動かせるか（Minecraft の `restricted` 化ができるかの判断に使う）
- 公式の DB イメージが、UID 999 と `restricted` の下で正常に起動するか
- 各プリセットの具体的な中身。GitHub ランナーのマウント先と登録トークンの取り直し方。Claude self-hosted env に必要なイメージ、トークン、接続先
