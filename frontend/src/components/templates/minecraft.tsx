import type { MinecraftVersion } from '#/lib/api'
import { Input } from '#/components/ui/input'
import { selectClass } from '#/components/database-fields'

export type MinecraftDraft = {
  version: string
  serverId: string
  jvmOpts: string
  customServerJar: string
}

export const emptyMinecraftDraft: MinecraftDraft = {
  version: '',
  serverId: '',
  jvmOpts: '',
  customServerJar: '',
}

export function minecraftError(draft: MinecraftDraft) {
  if (!/^[a-zA-Z0-9_-]{1,16}$/.test(draft.serverId))
    return 'サーバーIDは半角英数字、ハイフン、アンダースコアで1〜16文字にしてください。'
  const jvm = draft.jvmOpts
  if (
    jvm.length > 4096 ||
    Array.from(jvm).some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    )
  )
    return 'JVM_OPTS は制御文字を含まない4,096文字以下の1行で指定してください。'
  const jar = draft.customServerJar.trim()
  if (
    jar &&
    (!jar.startsWith('/data/') ||
      !jar.endsWith('.jar') ||
      jar
        .slice('/data/'.length)
        .split('/')
        .some((part) => !part || part === '.' || part === '..'))
  )
    return 'カスタムサーバー JAR は /data/ 配下の .jar ファイルを指定してください。'
  return ''
}

/** Inputs owned by the managed "minecraft" template. */
export function MinecraftFields({
  draft,
  versions,
  onChange,
}: {
  draft: MinecraftDraft
  /** Omit to hide the version and server ID inputs (they cannot change after creation). */
  versions?: Array<MinecraftVersion>
  onChange: (draft: MinecraftDraft) => void
}) {
  return (
    <div className="space-y-4">
      {versions && (
        <label className="block space-y-1 text-sm">
          <span>サーバーID</span>
          <Input
            required
            maxLength={16}
            pattern={'[a-zA-Z0-9_\\-]{1,16}'}
            value={draft.serverId}
            onChange={(event) =>
              onChange({ ...draft, serverId: event.target.value })
            }
          />
          <span className="text-muted-foreground">
            半角英数字、ハイフン、アンダースコアで1〜16文字。Velocity
            の登録名に使い、作成後は変更できません
          </span>
        </label>
      )}
      {versions && (
        <label className="block space-y-1 text-sm">
          <span>Minecraft バージョン</span>
          <select
            required
            className={selectClass}
            value={draft.version}
            onChange={(event) =>
              onChange({ ...draft, version: event.target.value })
            }
          >
            <option value="">選択してください</option>
            {versions.map((item) => (
              <option key={item.version}>{item.version}</option>
            ))}
          </select>
        </label>
      )}
      <label className="block space-y-1 text-sm">
        <span>カスタムサーバー JAR の絶対パス（任意）</span>
        <Input
          maxLength={1024}
          placeholder="/data/server.jar"
          value={draft.customServerJar}
          onChange={(event) =>
            onChange({ ...draft, customServerJar: event.target.value })
          }
        />
        <span className="block text-muted-foreground">
          /data/ から始まる絶対パスを指定してください。起動前に指定のパスへ JAR
          をアップロードしてください。空欄の場合は Paper を使用します。
        </span>
      </label>
      <label className="block space-y-1 text-sm">
        <span>JVM_OPTS（任意）</span>
        <Input
          maxLength={4096}
          value={draft.jvmOpts}
          placeholder="-XX:+UseG1GC"
          onChange={(event) =>
            onChange({ ...draft, jvmOpts: event.target.value })
          }
        />
        <span className="block text-muted-foreground">
          JVM 引数を1行で指定します。空欄の場合は既定の設定を使います。
        </span>
      </label>
    </div>
  )
}
