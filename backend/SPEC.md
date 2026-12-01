# AzisabaCloud Minecraft テストサーバー管理バックエンド仕様書 v0.3

## 1. 目的と範囲

既存の Kubernetes クラスタ上で、内部利用者が Minecraft Java Edition のテストサーバーをブラウザから作成・起動・停止・削除できるようにする。Web コンソール、停止中も使えるファイル管理、サーバー専用のオプション DB を提供する。バックアップ・復元と、Web 管理 UI の画面設計は対象外。バックエンドの API と UI が必要とする接続情報は本仕様で定義する。

## 2. 認証・認可

- **Discord OAuth2 の認可コードフロー**を使う。バックエンドが `state` を検証し、`identify` と `guilds.members.read` で Discord ユーザー ID と指定 Guild 内の所属ロールを取得する。管理者が設定した許可ロール ID のうち、少なくとも1つを持つユーザーにログインを許可する。Guild 非所属、許可ロールなし、所属確認失敗の場合はセッションを発行しない。Discord の ID は文字列として扱う。[Discord OAuth2](https://docs.discord.com/developers/topics/oauth2)
- `GET /auth/discord` が認証を開始し、`GET /auth/discord/callback` がセッションを発行する。`GET /api/v1/me` がログイン中のユーザーを返し、`POST /auth/logout` がセッションを破棄する。セッション Cookie は `Secure`、`HttpOnly`、`SameSite=Lax` とし、変更系 API には CSRF 対策を入れる。
- ログイン許可とサーバー操作権限を分ける。初版では作成者を所有者とし、各 API で所有権または明示的に付与された権限を検証する。操作の進捗、ログ、ファイル、DB 接続情報も同じ認可の対象とする。ロールを外された利用者のアクセスは、短いセッションの有効期限と再認証で失効させる。期限切れ後は既存のログ配信も閉じる。

## 3. デプロイと管理者設定

Web API と操作ワーカーをクラスタ内で稼働させる。ブラウザは Web API に接続し、バックエンドは専用 ServiceAccount で Kubernetes API に接続する。Terraform は Namespace、RBAC、NetworkPolicy などの共通基盤を管理し、バックエンドはサーバー単位のリソースとレプリカ数を管理する。

| 設定 | 内容 |
| --- | --- |
| Discord | OAuth Client ID・Secret、Callback URL、対象 Guild ID、ログイン許可ロール ID の配列、セッション有効期限 |
| Minecraft Namespace | 既定値 `minecraft-azisabacloud`。管理者が変更可能。Kuvel の監視先と RoleBinding も同じ Namespace に合わせる |
| StorageClass | 既定値 `nfs-client`。Minecraft の PVC は `ReadWriteMany` で要求する |
| アプリ用 DB | 既存 MariaDB の接続情報を設定ファイルまたは環境変数から取得する。アプリ起動時に DB インスタンスを払い出す処理は不要。アプリのスキーマはマイグレーションで管理する |
| Velocity | 既存の modern forwarding 用共有シークレットの参照先と Kuvel 登録名の接頭辞 |
| カタログ | Minecraft 対応バージョンとイメージタグ、CPU・メモリ・容量プラン、専用 DB の既定イメージと選択可能なイメージ |

作成時の Namespace と Kubernetes リソース名はサーバーごとに保存する。設定で Namespace を変更した場合は新規作成先に適用し、既存サーバーの移行は別操作とする。既存サーバーがある間は旧 Namespace の監視と操作権限も必要になる。OAuth Secret、DB 接続情報、Velocity 共有シークレットは Secret 経由で渡し、API 応答やログに含めない。

## 4. Minecraft 払い出しと Velocity 接続

- サーバーごとに **StatefulSet、独立した NFS RWX PVC、内部 RCON 用 Service、RCON 用 Secret** を作る。ゲームデータは ` /data `（添付不可・添付対象外） にマウントする。新規作成は `replicas: 0`、起動は `1`、停止は `0`。ファイル管理サービスは対象 PVC を参照し、ゲーム Pod が停止していても利用できる。
- イメージは `itzg/minecraft-server`、サーバー種別は **Paper** とする。ユーザーが選んだ Minecraft バージョンを `VERSION` に指定し、バックエンドのカタログから適合する Java ランタイムのイメージタグを選ぶ。Paper のビルドもカタログで管理する。たとえば `1.21.11` は `VERSION=1.21.11` と `java21` の組み合わせを使う。[itzg の Java タグ](https://github.com/itzg/docker-minecraft-server/blob/master/docs/versions/java.md)
- **modern forwarding に対応する各安定版系列の最終パッチのみを掲載する。** `1.x` 系列の対象は `1.13.2`、`1.14.4`、`1.15.2`、`1.16.5`、`1.17.1`、`1.18.2`、`1.19.4`、`1.20.6`、`1.21.11`。`1.13.2` は Paper build 377 以上を使う。新しい命名体系は `26.1.x` のように先頭2要素を系列とし、系列内の最新安定パッチを採る。Paper ビルドの取得・起動と既存 Velocity からの接続を確認した組み合わせをカタログに登録する。候補版やスナップショットは掲載対象外とし、カタログ更新で既存インスタンスのバージョンを自動変更しない。[Velocity の対応範囲と転送設定](https://docs.papermc.io/velocity/player-information-forwarding/)・[Minecraft のリリース一覧](https://feedback.minecraft.net/hc/en-us/sections/360001186971-Release-Changelogs)
- **Kuvel `3.1.0-alpha.5`** で既存 Velocity に動的登録する。StatefulSet の Pod テンプレートに、導入済み Kuvel が監視する discovery ラベルと登録名のラベルまたは annotation を付ける。登録名は表示名と分け、サーバー ID 由来の一意な名前を保存する。`velocity.toml` の編集は不要。公開 README では `kuvel.azisaba.net/enable-server-discovery` と `kuvel.azisaba.net/preferred-server-name` が既定として案内されている。指定版固有のキー、接尾辞、登録・解除のタイミングは実環境の受け入れテストで確認する。[Kuvel の公開仕様](https://github.com/AzisabaNetwork/Kuvel#enable-service-discovery-on-the-minecraft-servers)
- Paper 側で modern forwarding を有効にし、既存 Velocity と共有シークレットを一致させる。Paper の設定ファイルの形式は対象バージョンに合わせる。ゲームポートへの接続元は既存 Velocity に限定し、RCON はパネルのバックエンドに限定する。共有シークレットはファイル管理の公開範囲から除外する。ゲーム側から共有シークレットを読み取れるため、初版のプラグイン実行は信頼済みの内部利用者を前提とする。

- サーバー作成時の `jvmOpts` は、制御文字を含まない4,096文字以下の1行の文字列とする。`manage` 権限だけでコマンド実行やコード読み込みができないよう、許可リストに一致するオプションだけを受け付ける（`-Xms`・`-Xmx`・`-Xss`・`-Xmn`、`-XX:+/-フラグ`、数値を値に取る `-XX:名前=値`、Paper・Minecraft・文字コード向けの一部の `-D` プロパティ、`--add-opens`・`--add-exports`）。`-XX:OnOutOfMemoryError`、`-XX:OnError`、`-javaagent`、`-agentpath`、`@引数ファイル` などは拒否する。保存済みの値も起動時に再検証し、許可されない場合は起動を失敗させる。前後の空白を除いて設定を保存し、ゲームコンテナの `JVM_OPTS` に渡す。省略または空欄の場合はコンテナの既定値を使用する。作成済みサーバーでは管理権限を持つ利用者が変更でき、停止後の次回起動時に反映する。保存時に稼働中のゲームを再起動しない。

## 5. 専用 DB

- サーバーごとに **SQL 枠1つと Redis 枠1つ**を設ける。SQL 枠は MySQL または MariaDB を選択し、Redis と同時に利用できる。各枠は既定で無効。作成時または作成後の opt-in で、その枠のワークロード・PVC・内部 Service・Secret をKubernetes に作る。
- イメージ省略時は選択した製品の `latest` を既定とし、ユーザーは製品に対応するイメージのタグまたは digest を指定できる。初版では管理者が許可した製品別リポジトリの範囲で指定を受け付ける。払い出し時の解決結果を記録し、再起動や払い出し再試行で意図しないバージョン変更が起きないようにする。
- 枠の状態は `disabled`、`provisioning`、`ready`、`error`。opt-in を受理した時点で有効化を記録し、失敗時は同じ枠を再試行する。**opt-out、DB 単体削除、払い出し後の製品・イメージ変更は初版の API に含めない。** 無効に戻すには Minecraft サーバーを削除して作り直す。
- DB はゲーム停止中も稼働し、Minecraft サーバーの削除時に専用リソースとストレージを削除する。DB ポートはクラスタ内に限定し、対象ゲームと認可された DB 管理サービスからの通信を許可する。接続情報を返す API は専用の権限を要求し、秘密値を URL や操作ログに含めない。**SQL・Redis の Web 管理 UI とその接続方式は別途設計する。**

## 6. HTTP API

認証ルートを除き ` /api/v1 `（添付不可・添付対象外） 配下。`{id}` はアプリのサーバー ID で、接続先 Namespace や Pod 名はバックエンドが決定する。

| メソッドとパス | 入出力と動作 |
| --- | --- |
| `GET /catalog` | 作成可能な Minecraft バージョン、リソースプラン、DB 製品とイメージ指定ルール |
| `GET /servers`、`GET /servers/{id}` | 認可済みのサーバーを取得。ID、表示名、Minecraft バージョン、希望状態、観測状態、Velocity 登録名、DB 枠の状態を返す |
| `POST /servers` | `name`、`minecraftVersion`、`planId`、任意の `jvmOpts` と `databases` を受け取り、停止状態で払い出す。例 `{"databases":{"sql":{"engine":"mariadb"},"redis":{"image":"redis:latest"}}}` |
| `GET /servers/{id}/jvm-opts` | 管理権限を持つ利用者に保存済みの `{jvmOpts}` を返す。未設定時は空文字列 |
| `PATCH /servers/{id}/jvm-opts` | 管理権限を持つ利用者が `{jvmOpts}` を保存する。空文字列で既定に戻す。操作実行中や削除中は `409` |
| `POST /servers/{id}/start`、`POST /servers/{id}/stop` | 希望状態を更新し、StatefulSet の `scale` を変更する |
| `POST /servers/{id}/restart` | 稼働中のサーバーを停止して Pod の終了を待ち、起動する。単一の操作として処理し、停止に失敗した場合は起動しない |
| `DELETE /servers/{id}` | ゲーム、ファイル管理、専用 DB と関連データを削除する |
| `GET /operations/{operationId}` | 操作種別、対象、状態、時刻、失敗理由を返す |
| `GET /servers/{id}/logs` | 現存 Pod の直近ログと後続ログを SSE で返す。停止後や Pod 置換後の履歴は保証範囲外。同時接続数はユーザーごと・全体で上限を設け、超過時は `429`。1本の配信は設定時間（既定30分）で終了し、ログアウト・セッション失効・権限剥奪・削除を定期的に確認して配信を閉じる |
| `POST /servers/{id}/commands` | `command` を内部 RCON に送り、結果を返す。停止中は `409` |
| `GET /servers/{id}/files?path=…` | ディレクトリ一覧またはファイル内容を返す |
| `POST /servers/{id}/files?path=…` | 既存フォルダの直下にフォルダを作る。`action=copy` または `action=move` と `destination` を指定すると、ファイルやフォルダをコピー・移動する。名前変更は同じ親フォルダへの移動。成功は `204`、宛先に同名の項目がある場合は `409` |
| `PUT /servers/{id}/files?path=…`、`DELETE /servers/{id}/files?path=…` | 相対パスでファイルの追加・上書き・削除を行う。削除に `recursive=true` を指定するとフォルダの中身も削除する |
| `GET /servers/{id}/databases` | SQL 枠・Redis 枠の状態を返す |
| `POST /servers/{id}/databases/{slot}` | `sql` または `redis` を opt-in する。SQL は `engine` が必須。`image` は省略可 |
| `GET /servers/{id}/databases/{slot}/connection` | 権限のある利用者に接続情報を返す |

作成・起動・停止・再起動・削除・DB 払い出しは `202 Accepted` と `operationId` を返す。サーバー作成と DB opt-in は `Idempotency-Key`を要求し、同じユーザー・操作・キーの同一内容は同じ操作 ID を返す。内容が違えば `409`。常に同じ形式のエラー `{"code":"...","message":"..."}` を返す。入力不正は `400`、未認証は `401`、権限不足は `403`、対象が存在しない場合は `404`、操作競合は `409` とする。

## 7. 状態管理・ファイル操作・障害復旧

- 既存 MariaDB に `users`、`servers`、`server_permissions`、`database_slots`、`operations`、`sessions` 相当の情報を保存する。サーバー所有者、作成時 Namespace、Kubernetes 名、希望状態、DB 枠の opt-in とイメージ、操作履歴を永続化する。
- ゲーム状態は `provisioning`、`stopped`、`starting`、`running`、`stopping`、`deleting`、`error`。起動完了は Minecraft の応答を確認する readiness、停止完了はゲーム Pod の終了で判定する。観測状態は Kubernetes の実状態から更新する。停止時はワールド保存を伴う正常終了と猶予時間を確保する。
- 希望状態と操作レコードを同一トランザクションで確定し、ワーカーが処理する。同じサーバーの変更操作は直列化する。ワーカー再起動時は未完了操作を再開し、決定的なリソース名と所有ラベルで二重作成を防ぐ。完了と失敗を記録し、失敗後は残存リソースから再試行できるようにする。
- **ファイルは稼働中・停止中ともに書き込み可能。稼働中の書き込み許可リストは設けない。** 編集操作は対象 PVC 内に限定し、パスの逸脱やシンボリックリンク経由のアクセスを防止する。ゲームと Web 編集が同じファイルを変更した場合の整合性は保証範囲外。アップロードは完了してから対象ファイルへ反映し、中断した転送で元のファイルを切り詰めない。
- 削除を受理したら新規操作を閉じ、処理中のファイル操作を終えてからゲーム・ファイル管理・DB を停止する。その後、各 Service、Secret、PVC を削除する。`nfs-client` で PVC 削除後に実データが消えるかは、reclaim policy と NFS provisioner のアーカイブ設定で確認する。

## 8. Kubernetes 権限と通信

パネル用 ServiceAccount は対象 Namespace の必要なリソースに絞る。状態・ログ参照には `pods` と `pods/log`、起動時の JVM 引数反映には `statefulsets` の変更権限、起動停止には `statefulsets/scale`、払い出しには固定テンプレートで生成するリソースへの権限を付ける。ゲーム・DB・ファイル管理 Pod の ServiceAccount トークン自動マウントは無効にする。ゲームと DB のテンプレートはユーザーが直接書き換えられないようにする。

対象 Namespace は ingress・egress のデフォルト拒否を基本とする。既存 Velocity → ゲーム、Web API → RCON・ファイル管理・Kubernetes API、ゲームと DB 管理サービス → 対象 DB、必要な DNS とアプリ用 DB の通信を個別に許可する。`itzg/minecraft-server` の初回起動に必要な Minecraft・Paper の取得先も、クラスタで採用する egress 制御に合わせて許可する。実機試験では管理 LAN、同居ノード、他のテストサーバーへの到達性を確認する。[Kubernetes NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/)

## 9. 受け入れ条件と実環境で確定する項目

1. 許可ロールのユーザーがログインでき、許可外ユーザーは拒否される。別ユーザーのサーバー、ログ、ファイル、操作結果、DB 接続情報にアクセスできない。
2. 対応系列ごとに、指定版 Minecraft が起動して既存 Velocity から modern forwarding で参加できる。Kuvel が期待した名前で登録・解除し、停止後の再起動でも同じ接続名と PVC を使う。
3. ゲームの稼働中と停止中にファイルを編集できる。ログと RCON が稼働中に使え、別サーバーのファイルや共有シークレットにはアクセスできない。
4. DB を選ばずに作成した場合は DB リソースが生成されない。SQL と Redis を個別または同時に有効化でき、ゲーム停止中も接続できる。再送で重複生成せず、サーバー削除で関連リソースを後片付けできる。
5. ワーカーの再起動と途中失敗を挟んでも、同じ操作を再開できる。削除試験では Kubernetes オブジェクトに加え、NFS 側の実データの扱いも確認する。

**初版の設計判断**として、Paper を採用し、許可ロールは OR 条件、専用 DB はゲーム停止中も稼働、任意イメージ指定は許可済みリポジトリ内のタグ・digest とした。実装・導入時に確定するのは、Discord の Guild ID・許可ロール ID、既存アプリ用 MariaDB の接続設定、各系列の Paper ビルドと Java タグ、Kuvel `3.1.0-alpha.5` の実際の登録挙動、`nfs-client` の削除時の挙動、DB 用ストレージと Web 管理 UI の接続方式。
