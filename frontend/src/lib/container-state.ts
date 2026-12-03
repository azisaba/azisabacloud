import type { Catalog } from './api'

export const stateLabels = {
  provisioning: '作成中',
  stopped: '停止済み',
  starting: '起動中',
  running: '稼働中',
  stopping: '停止中',
  deleting: '削除中',
  error: '異常',
}

export function templateLabel(
  template: string | null,
  catalog?: Pick<Catalog, 'templates'>,
) {
  if (template === null) return 'カスタム'
  return (
    catalog?.templates.find((item) => item.id === template)?.label ??
    (template === 'minecraft' ? 'Minecraft' : template)
  )
}
