// Native Orca components sidebar panel for Workspace Hygiene (0 Token, pure TS/JSX).
// Follows narrow-sidebar micro-craft: compact header, single-layer cards, one-color-one-meaning,
// tiered high-impact actions, 5-state data display, and stale-response race protection.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Toolbar,
  type PanelContext,
  type Tone
} from 'orca'
import { formatBytes, formatClockTime, sortWorktrees } from './domain.ts'
import type {
  AppDataDirEntry,
  DailyReminderState,
  DirtyDetail,
  EnvironmentOption,
  HygieneSnapshot,
  SizesUpdatedPayload,
  WorktreeBucket,
  WorktreeItem,
  WorktreeSortBy
} from './protocol.ts'

type BucketFilter = 'all' | WorktreeBucket | 'conflict'
type TabKey = 'worktrees' | 'radar' | 'storage'
type PendingDelete = {
  worktreeId: string
  path: string
  displayName: string
  environment: string
  isRemote: boolean
  backupPatchFirst: boolean
  deleteBranch: boolean
}
type BannerNotice = {
  tone: Tone
  title: string
  detail: string
}

const snapshot = atom<HygieneSnapshot | null>(null)
const loading = atom<boolean>(true)
const errorMsg = atom<string | null>(null)
const activeTab = atom<TabKey>('tab', 'worktrees', { persist: 'plugin' })
const bucketFilter = atom<BucketFilter>('bucketFilter', 'all', { persist: 'plugin' })
const sortBy = atom<WorktreeSortBy>('sortBy', 'size', { persist: 'plugin' })
const includeMainRoots = atom<boolean>('includeMainRoots', false, { persist: 'plugin' })
const selectedEnvironment = atom<string>('environment', 'local', { persist: 'plugin' })
const knownEnvironments = atom<EnvironmentOption[]>([
  { id: 'local', label: '本机', isRemote: false, platform: null }
])
const searchQuery = atom<string>('')

const expandedDirtyIds = atom<Record<string, boolean>>({})
const dirtyDetails = atom<Record<string, DirtyDetail>>({})
const dirtyLoadingIds = atom<Record<string, boolean>>({})
const dirtyErrorIds = atom<Record<string, string>>({})

const pendingDelete = atom<PendingDelete | null>(null)
const pendingCacheClean = atom<string | null>(null)
const busyTargetId = atom<string | null>(null)
const dismissingReminder = atom<boolean>(false)
const notice = atom<BannerNotice | null>(null)

// Monotonic request generation guard: stale async responses never overwrite newer state.
let scanRequestSeq = 0

function bucketMeta(bucket: WorktreeBucket): { label: string; tone: Tone } {
  switch (bucket) {
    case 'reclaimable':
      return { label: '可回收', tone: 'success' }
    case 'dirty_zombie':
      return { label: 'Dirty 僵尸', tone: 'warning' }
    case 'ahead_branch':
      return { label: '挂起分支', tone: 'neutral' }
    case 'remote':
      return { label: '远端工作区', tone: 'neutral' }
    case 'active':
      return { label: '活跃占用', tone: 'neutral' }
  }
}

function applySizesUpdate(payload: SizesUpdatedPayload): void {
  const current = read(snapshot)
  if (!current || current.isRemote) return
  if (
    typeof payload.scanId === 'number' &&
    typeof current.scanId === 'number' &&
    payload.scanId < current.scanId
  ) {
    return
  }
  const nextWorktrees = current.worktrees.map((wt) => {
    const updated = payload.worktreeSizes[wt.id]
    if (!updated) return wt
    return {
      ...wt,
      sizeBytes: updated.sizeBytes,
      sizeCached: updated.cached
    }
  })
  set(snapshot, {
    ...current,
    worktrees: nextWorktrees,
    storage: payload.storage,
    reminder: payload.reminder ?? current.reminder
  })
}

function handleReminderAction(reminder: DailyReminderState): void {
  if (reminder.actionKind === 'reclaimable') {
    set(activeTab, 'worktrees')
    set(bucketFilter, 'reclaimable')
    set(searchQuery, '')
    return
  }
  if (reminder.actionKind === 'dirty_zombie') {
    set(activeTab, 'worktrees')
    set(bucketFilter, 'dirty_zombie')
    set(searchQuery, '')
    return
  }
  set(activeTab, 'storage')
}

async function handleDismissDailyReminder(): Promise<void> {
  if (read(dismissingReminder)) return
  set(dismissingReminder, true)
  try {
    const updated = await plugin.request('hygiene.dismissDailyReminder')
    const current = read(snapshot)
    if (current && !current.isRemote) {
      set(snapshot, { ...current, reminder: updated })
    }
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: '静默提醒失败',
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(dismissingReminder, false)
  }
}

async function runScan(
  forceRefresh = false,
  showMainRoots?: boolean,
  envOverride?: string
): Promise<void> {
  const mySeq = ++scanRequestSeq
  const targetEnv = envOverride ?? read(selectedEnvironment)
  const prevSnap = read(snapshot)
  const switchingEnv = Boolean(prevSnap && prevSnap.environment !== targetEnv)
  if (switchingEnv) {
    // Switching data scope clears previous environment snapshot so old host data is never misread.
    set(snapshot, null)
  }
  set(loading, true)
  set(errorMsg, null)
  try {
    const res = await plugin.request('hygiene.scan', {
      forceRefresh,
      includeMainRoots: showMainRoots ?? read(includeMainRoots),
      environment: targetEnv
    })
    if (mySeq !== scanRequestSeq) return
    if (Array.isArray(res.environments) && res.environments.length > 0) {
      set(knownEnvironments, res.environments)
    }
    set(snapshot, res)
  } catch (err) {
    if (mySeq !== scanRequestSeq) return
    set(errorMsg, err instanceof Error ? err.message : String(err))
  } finally {
    if (mySeq === scanRequestSeq) {
      set(loading, false)
    }
  }
}

function switchEnvironment(nextEnv: string): Promise<void> {
  set(selectedEnvironment, nextEnv)
  set(bucketFilter, 'all')
  set(pendingDelete, null)
  set(pendingCacheClean, null)
  set(expandedDirtyIds, {})
  return runScan(false, undefined, nextEnv)
}

async function toggleDirtyDetail(wt: WorktreeItem): Promise<void> {
  const expanded = read(expandedDirtyIds)
  if (expanded[wt.id]) {
    set(expandedDirtyIds, { ...expanded, [wt.id]: false })
    return
  }
  set(expandedDirtyIds, { ...expanded, [wt.id]: true })
  if (read(dirtyDetails)[wt.id]) return

  set(dirtyLoadingIds, { ...read(dirtyLoadingIds), [wt.id]: true })
  const prevErrors = { ...read(dirtyErrorIds) }
  delete prevErrors[wt.id]
  set(dirtyErrorIds, prevErrors)

  try {
    const detail = await plugin.request('hygiene.dirtyDetail', {
      worktreeId: wt.id,
      path: wt.path
    })
    set(dirtyDetails, { ...read(dirtyDetails), [wt.id]: detail })
  } catch (err) {
    set(dirtyErrorIds, {
      ...read(dirtyErrorIds),
      [wt.id]: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(dirtyLoadingIds, { ...read(dirtyLoadingIds), [wt.id]: false })
  }
}

async function handleOpenFolder(targetPath: string): Promise<void> {
  try {
    const res = await plugin.request('hygiene.openFolder', { path: targetPath })
    if (!res.ok) {
      set(notice, {
        tone: 'danger',
        title: '打开目录失败',
        detail: res.detail
      })
    }
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: '打开目录失败',
      detail: err instanceof Error ? err.message : String(err)
    })
  }
}

async function confirmDeleteWorktree(): Promise<void> {
  const target = read(pendingDelete)
  if (!target || read(busyTargetId) !== null) return
  set(busyTargetId, target.worktreeId)
  try {
    const res = await plugin.request('hygiene.deleteWorktree', {
      worktreeId: target.worktreeId,
      path: target.path,
      environment: target.environment,
      deleteBranch: target.deleteBranch,
      backupPatchFirst: target.backupPatchFirst
    })
    set(pendingDelete, null)
    set(notice, {
      tone: 'success',
      title: target.backupPatchFirst ? '已备份 .patch 并删除' : '已安全删除工作区',
      detail: res.detail
    })
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: '删除未执行或失败',
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyTargetId, null)
  }
}

async function confirmCleanCache(dirName: string): Promise<void> {
  if (read(busyTargetId) !== null) return
  set(busyTargetId, `cache:${dirName}`)
  try {
    const res = await plugin.request('hygiene.cleanAppDataCache', { dirName })
    set(pendingCacheClean, null)
    set(notice, {
      tone: 'success',
      title: `缓存已清理（释放 ${formatBytes(res.freedBytes)}）`,
      detail: res.detail
    })
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: '缓存清理失败',
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyTargetId, null)
  }
}

export function setup(ctx: PanelContext): void {
  scanRequestSeq = 0
  ctx.subscriptions.push(
    plugin.on('hygiene.sizesUpdated', (payload) => applySizesUpdate(payload)),
    plugin.on('hygiene.reminderUpdated', (nextReminder) => {
      const current = read(snapshot)
      if (!current || current.isRemote) return
      set(snapshot, { ...current, reminder: nextReminder })
    }),
    plugin.on('hygiene.snapshotUpdated', (next) => {
      if (next.environment !== read(selectedEnvironment)) {
        return
      }
      const current = read(snapshot)
      if (
        current &&
        typeof next.scanId === 'number' &&
        typeof current.scanId === 'number' &&
        next.scanId < current.scanId
      ) {
        return
      }
      if (Array.isArray(next.environments) && next.environments.length > 0) {
        set(knownEnvironments, next.environments)
      }
      set(snapshot, next)
    })
  )
  void runScan(false)
}

function DailyReminderBanner(props: { reminder: DailyReminderState; busy: boolean }) {
  const { reminder, busy } = props
  return (
    <Box key="daily-reminder-banner" padding="xs" radius="sm" border background="muted">
      <Row justify="between" align="center" gap="xs" wrap>
        <Box grow minWidth={0}>
          <Row gap="xs" align="center" wrap>
            <Badge tone={reminder.tone}>今日提醒</Badge>
            <Text size="xs" truncate>
              {reminder.summary}
            </Text>
          </Row>
        </Box>
        <Box shrink={false}>
          <Row gap="xs" align="center">
            <Button
              size="xs"
              variant="outline"
              tone={reminder.tone}
              onPress={() => handleReminderAction(reminder)}
            >
              {reminder.actionLabel}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onPress={() => void handleDismissDailyReminder()}
            >
              今日不再提醒
            </Button>
          </Row>
        </Box>
      </Row>
    </Box>
  )
}

function BucketChip(props: {
  label: string
  count: number
  selected: boolean
  tone?: Tone
  onPress: () => void
}) {
  return (
    <Button
      size="xs"
      variant={props.selected ? 'solid' : 'ghost'}
      tone={props.selected ? 'accent' : (props.tone ?? 'neutral')}
      onPress={props.onPress}
    >
      {`${props.label} ${props.count}`}
    </Button>
  )
}

function WorktreeCard(props: { wt: WorktreeItem; scanningSizes: boolean }) {
  const { wt, scanningSizes } = props
  const meta = bucketMeta(wt.bucket)
  const isExpanded = Boolean(read(expandedDirtyIds)[wt.id])
  const isDirtyLoading = Boolean(read(dirtyLoadingIds)[wt.id])
  const dirtyErr = read(dirtyErrorIds)[wt.id]
  const detail = read(dirtyDetails)[wt.id]
  const currentPending = read(pendingDelete)
  const isConfirming = currentPending?.worktreeId === wt.id
  const busyId = read(busyTargetId)
  const isThisBusy = busyId === wt.id
  const isAnyBusy = busyId !== null

  const sizeLabel = wt.isRemote
    ? '体积 —'
    : formatBytes(wt.sizeBytes, {
        scanning: scanningSizes && !wt.isMainWorktree
      })
  const dirtyCount = wt.dirtyCount
  const aheadCount = wt.aheadCount

  return (
    <Box
      key={wt.id}
      border={wt.occupancy.conflict ? 'danger' : true}
      padding="sm"
      radius="md"
      background="card"
      gap="xs"
    >
      <Row justify="between" align="center" gap="xs">
        <Box grow minWidth={0}>
          <Text weight="semibold" size="sm" truncate>
            {`${wt.repoName} / ${wt.displayName}`}
          </Text>
        </Box>
        <Box shrink={false}>
          <Row gap="xs" align="center">
            {wt.isMainWorktree ? <Badge tone="neutral">主仓 Root</Badge> : null}
            {!wt.isMainWorktree ? <Badge tone={meta.tone}>{meta.label}</Badge> : null}
            {wt.occupancy.conflict ? <Badge tone="danger">冲突预警</Badge> : null}
          </Row>
        </Box>
      </Row>

      <Row gap="xs" wrap align="center">
        <Badge tone="neutral">{wt.branch}</Badge>
        <Text size="xs" muted>
          {`${sizeLabel} · 闲置 ${wt.idleDays} 天`}
        </Text>
        {wt.isRemote ? (
          <Text size="xs" muted>
            · 脏状态 —
          </Text>
        ) : (
          <>
            {dirtyCount !== null && dirtyCount > 0 ? (
              <Badge tone="warning">{`Dirty ${dirtyCount}`}</Badge>
            ) : null}
            {aheadCount !== null && aheadCount > 0 ? (
              <Badge tone="neutral">{`Ahead +${aheadCount}`}</Badge>
            ) : null}
          </>
        )}
      </Row>

      {wt.occupancy.conflict && wt.occupancy.conflictReason ? (
        <Text size="xs" tone="danger">
          {wt.occupancy.conflictReason}
        </Text>
      ) : wt.occupancy.isWorking || wt.occupancy.totalSessionCount > 0 || wt.occupancy.liveTerminalCount > 0 ? (
        <Text size="xs" muted>
          {`占用：${wt.occupancy.status} · 活跃 ${wt.occupancy.activeSessionCount}/${wt.occupancy.totalSessionCount} · 终端 ${wt.occupancy.liveTerminalCount}`}
        </Text>
      ) : null}

      <Text size="xs" muted truncate>
        {wt.path}
      </Text>

      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" wrap align="center">
          {!wt.isRemote ? (
            <Button
              size="xs"
              variant="ghost"
              icon="folder"
              tooltip="在资源管理器中打开目录"
              onPress={() => handleOpenFolder(wt.path)}
            >
              打开
            </Button>
          ) : null}
          {!wt.isRemote && dirtyCount !== null && dirtyCount > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              icon="file-text"
              tooltip="按需展开脏文件清单与精简 Diff"
              onPress={() => toggleDirtyDetail(wt)}
            >
              {isExpanded ? '收起改动' : `脏改动 (${dirtyCount})`}
            </Button>
          ) : null}
        </Row>

        {wt.canDelete ? (
          <Row gap="xs" wrap align="center">
            {!wt.isRemote && dirtyCount !== null && dirtyCount > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                tone="neutral"
                icon="download"
                tooltip="先导出 .patch 备份到安全目录，再删除工作区"
                disabled={isAnyBusy}
                onPress={() =>
                  set(pendingDelete, {
                    worktreeId: wt.id,
                    path: wt.path,
                    displayName: wt.displayName,
                    environment: wt.environment,
                    isRemote: false,
                    backupPatchFirst: true,
                    deleteBranch: false
                  })
                }
              >
                备份并删
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              tone="danger"
              icon="delete"
              tooltip={
                wt.isRemote
                  ? '通过 Orca 远端移除此子工作区（需二次确认）'
                  : '移除此 Orca 子工作区（需二次确认）'
              }
              disabled={isAnyBusy}
              onPress={() =>
                set(pendingDelete, {
                  worktreeId: wt.id,
                  path: wt.path,
                  displayName: wt.displayName,
                  environment: wt.environment,
                  isRemote: wt.isRemote,
                  backupPatchFirst: false,
                  deleteBranch: false
                })
              }
            >
              删除
            </Button>
          </Row>
        ) : (
          <Text size="xs" muted>
            {wt.deleteBlockedReason}
          </Text>
        )}
      </Row>

      {isExpanded ? (
        <Box padding="xs" radius="sm" background="muted" gap="xs">
          {isDirtyLoading ? (
            <Spinner label="正在读取脏改动与 diff 摘要..." />
          ) : dirtyErr ? (
            <Row justify="between" align="center" gap="xs">
              <Text size="xs" tone="danger">
                {`读取失败：${dirtyErr}`}
              </Text>
              <Button
                size="xs"
                variant="ghost"
                onPress={() => {
                  const nextDetails = { ...read(dirtyDetails) }
                  delete nextDetails[wt.id]
                  set(dirtyDetails, nextDetails)
                  set(expandedDirtyIds, { ...read(expandedDirtyIds), [wt.id]: false })
                  return toggleDirtyDetail(wt)
                }}
              >
                重试
              </Button>
            </Row>
          ) : detail ? (
            <Stack gap="xs">
              <Text size="xs" weight="medium">
                {`脏文件清单（${detail.files.length} 项）`}
              </Text>
              <CodeView
                label="脏文件与 diff 统计"
                language="diff"
                maxHeight="sm"
                code={`${detail.files
                  .slice(0, 20)
                  .map((f) => `${f.status.padEnd(2, ' ')} ${f.filePath}`)
                  .join('\n')}${detail.files.length > 20 ? `\n... 其余 ${detail.files.length - 20} 项` : ''}\n\n${detail.diffStat}`}
              />
              <CodeView
                label="精简 Diff 预览"
                language="diff"
                maxHeight="sm"
                wrap
                code={detail.diffPreview}
              />
            </Stack>
          ) : (
            <Text size="xs" muted>
              暂无脏改动详情
            </Text>
          )}
        </Box>
      ) : null}

      {isConfirming && currentPending ? (
        <Callout
          tone="warning"
          title={
            currentPending.isRemote
              ? `二次确认：远端删除「${wt.displayName}」（${currentPending.environment}）`
              : currentPending.backupPatchFirst
                ? `二次确认：导出 .patch 后删除「${wt.displayName}」`
                : `二次确认：删除工作区「${wt.displayName}」`
          }
        >
          <Stack gap="xs">
            {currentPending.isRemote ? (
              <Text size="xs" tone="warning" weight="medium">
                远端环境未探测本地未提交改动，请确认无未保存工作后再删除
              </Text>
            ) : null}
            <Text size="xs">{`目标路径：${wt.path}`}</Text>
            <Checkbox
              label="同时安全删除已合并本地分支（--delete-branch）"
              checked={currentPending.deleteBranch}
              onChange={(checked) =>
                set(pendingDelete, { ...currentPending, deleteBranch: checked })
              }
            />
            <Row gap="xs">
              <Button
                size="xs"
                variant="solid"
                tone="danger"
                disabled={isAnyBusy}
                onPress={() => confirmDeleteWorktree()}
              >
                {isThisBusy
                  ? '执行中…'
                  : currentPending.backupPatchFirst
                    ? '确认导出并删除'
                    : '确认删除'}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={isThisBusy}
                onPress={() => set(pendingDelete, null)}
              >
                取消
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
    </Box>
  )
}

function RadarTab(props: { worktrees: readonly WorktreeItem[] }) {
  const occupied = props.worktrees
    .filter(
      (wt) =>
        wt.occupancy.conflict ||
        wt.occupancy.isWorking ||
        wt.occupancy.totalSessionCount > 0 ||
        wt.occupancy.liveTerminalCount > 0
    )
    .sort((a, b) => {
      if (a.occupancy.conflict !== b.occupancy.conflict) return a.occupancy.conflict ? -1 : 1
      if (a.occupancy.isWorking !== b.occupancy.isWorking) return a.occupancy.isWorking ? -1 : 1
      return b.occupancy.activeSessionCount - a.occupancy.activeSessionCount
    })

  if (occupied.length === 0) {
    return (
      <EmptyState
        icon="activity"
        title="当前无活跃占用"
        description="所有工作区目前均无运行中的会话或终端。"
      />
    )
  }

  return (
    <Stack gap="xs">
      {occupied.map((wt) => (
        <Box
          key={`radar-${wt.id}`}
          border={wt.occupancy.conflict ? 'danger' : true}
          padding="sm"
          radius="md"
          background="card"
          gap="xs"
        >
          <Row justify="between" align="center" gap="xs">
            <Box grow minWidth={0}>
              <Text weight="semibold" size="sm" truncate>
                {`${wt.repoName} / ${wt.displayName}`}
              </Text>
            </Box>
            <Box shrink={false}>
              <Row gap="xs">
                {wt.isMainWorktree ? <Badge tone="neutral">主仓 Root</Badge> : null}
                {wt.occupancy.conflict ? <Badge tone="danger">占用冲突预警</Badge> : null}
                <Badge tone={wt.occupancy.isWorking ? 'accent' : 'neutral'}>
                  {wt.occupancy.status}
                </Badge>
              </Row>
            </Box>
          </Row>

          <Row gap="xs" wrap align="center">
            <Badge tone="neutral">{wt.branch}</Badge>
            <Text size="xs" muted>
              {`活跃 ${wt.occupancy.activeSessionCount}/${wt.occupancy.totalSessionCount} · 终端 ${wt.occupancy.liveTerminalCount}`}
            </Text>
            {!wt.isRemote && wt.dirtyCount !== null && wt.dirtyCount > 0 ? (
              <Badge tone="warning">{`Dirty ${wt.dirtyCount}`}</Badge>
            ) : null}
          </Row>

          {wt.occupancy.conflictReason ? (
            <Text size="xs" tone="danger">
              {wt.occupancy.conflictReason}
            </Text>
          ) : null}

          {wt.occupancy.sessions.length > 0 ? (
            <Stack gap="xs">
              {wt.occupancy.sessions.slice(0, 6).map((s, idx) => (
                <Row key={`${wt.id}-s-${idx}`} justify="between" align="center" gap="xs">
                  <Text size="xs" truncate>
                    {`[${s.agentType}] ${s.label}`}
                  </Text>
                  <Badge tone={s.state === 'working' || s.state === 'permission' ? 'accent' : 'neutral'}>
                    {s.state}
                  </Badge>
                </Row>
              ))}
            </Stack>
          ) : null}
        </Box>
      ))}
    </Stack>
  )
}

function StorageTab(props: { data: HygieneSnapshot }) {
  const { storage, logs } = props.data
  const confirmingDir = read(pendingCacheClean)
  const busyId = read(busyTargetId)
  const isAnyBusy = busyId !== null

  if (props.data.isRemote) {
    return (
      <Stack gap="sm">
        <KeyValue
          label={`存储概览（远端：${props.data.environment}）`}
          items={[
            { label: 'Workspaces 总占用', value: '—' },
            { label: 'AppData/orca 总占用', value: '—' },
            { label: '说明', value: '远端环境不支持直读远端磁盘' }
          ]}
        />
        <EmptyState
          icon="cloud"
          title="远端环境不支持 C 盘存储体检"
          description="远端环境不支持直读远端磁盘，已提供工作区列表、占用雷达与远端删除。"
        >
          <Button size="xs" variant="outline" onPress={() => switchEnvironment('local')}>
            切回本机查看存储体检
          </Button>
        </EmptyState>
      </Stack>
    )
  }

  return (
    <Stack gap="sm">
      <KeyValue
        label="C 盘存储概览"
        items={[
          {
            label: 'Workspaces 总占用',
            value: formatBytes(storage.workspacesTotalBytes, { scanning: storage.scanning })
          },
          {
            label: 'AppData/orca 总占用',
            value: formatBytes(storage.appDataTotalBytes, { scanning: storage.scanning })
          },
          {
            label: '体积状态',
            value: storage.scanning
              ? '后台渐进计算中…'
              : `已同步 ${formatClockTime(storage.scannedAt)}（命中 ${storage.cacheHits} / 新算 ${storage.cacheMisses}）`,
            tone: storage.scanning ? 'neutral' : 'success'
          }
        ]}
      />

      {storage.scanning ? <Spinner label="后台渐进估算体积中，列表可立即操作..." /> : null}

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading level={3}>Workspaces 按仓体积</Heading>
          <Button
            size="xs"
            variant="ghost"
            icon="folder"
            onPress={() => handleOpenFolder(storage.workspacesRoot)}
          >
            打开根目录
          </Button>
        </Row>
        {storage.workspacesByRepo.length === 0 ? (
          <Text size="xs" muted>
            未检测到子工作区目录
          </Text>
        ) : (
          storage.workspacesByRepo.map((repo) => (
            <Box key={repo.path} border padding="xs" radius="sm" background="card" gap="xs">
              <Row justify="between" align="center" gap="xs">
                <Box grow minWidth={0}>
                  <Text size="sm" weight="medium" truncate>
                    {repo.repoName}
                  </Text>
                </Box>
                <Box shrink={false}>
                  <Row gap="xs" align="center">
                    <Text size="xs" muted>
                      {`${repo.worktreeCount} wt`}
                    </Text>
                    <Badge tone="neutral">
                      {formatBytes(repo.sizeBytes, { scanning: storage.scanning })}
                    </Badge>
                    <IconButton
                      icon="folder"
                      label={`打开 ${repo.repoName}`}
                      size="xs"
                      variant="ghost"
                      onPress={() => handleOpenFolder(repo.path)}
                    />
                  </Row>
                </Box>
              </Row>
            </Box>
          ))
        )}
      </Stack>

      <Separator />

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading level={3}>%APPDATA%\orca Top 目录</Heading>
          <Button
            size="xs"
            variant="ghost"
            icon="folder"
            onPress={() => handleOpenFolder(storage.appDataRoot)}
          >
            打开目录
          </Button>
        </Row>
        <Text size="xs" muted>
          默认只读展示；仅无状态缓存白名单（logs / acp-temp / Cache / Code Cache / GPUCache）支持清理，核心会话与凭证永不触碰。
        </Text>

        {storage.appDataTopDirs.map((dir: AppDataDirEntry) => {
          const isThisBusy = busyId === `cache:${dir.name}`
          return (
            <Box key={dir.path} border padding="xs" radius="sm" background="card" gap="xs">
              <Row justify="between" align="center" gap="xs">
                <Box grow minWidth={0}>
                  <Text size="sm" weight="medium" truncate>
                    {dir.name}
                  </Text>
                </Box>
                <Box shrink={false}>
                  <Row gap="xs" align="center">
                    <Badge tone={dir.cleanable ? 'warning' : 'neutral'}>
                      {formatBytes(dir.sizeBytes, { scanning: storage.scanning })}
                    </Badge>
                    <IconButton
                      icon="folder"
                      label={`打开 ${dir.name}`}
                      size="xs"
                      variant="ghost"
                      onPress={() => handleOpenFolder(dir.path)}
                    />
                    {dir.cleanable ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        tone="warning"
                        disabled={isAnyBusy}
                        onPress={() => set(pendingCacheClean, dir.name)}
                      >
                        安全清理
                      </Button>
                    ) : (
                      <Badge tone="neutral">只读保护</Badge>
                    )}
                  </Row>
                </Box>
              </Row>
              <Text size="xs" muted>
                {dir.note}
              </Text>

              {confirmingDir === dir.name ? (
                <Callout tone="warning" title={`二次确认：清理缓存目录「${dir.name}」`}>
                  <Stack gap="xs">
                    <Text size="xs">{`将清空 ${dir.path} 下的无状态缓存文件（占用中的文件会自动跳过）。`}</Text>
                    <Row gap="xs">
                      <Button
                        size="xs"
                        variant="solid"
                        tone="danger"
                        disabled={isAnyBusy}
                        onPress={() => confirmCleanCache(dir.name)}
                      >
                        {isThisBusy ? '清理中…' : '确认清理缓存'}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={isThisBusy}
                        onPress={() => set(pendingCacheClean, null)}
                      >
                        取消
                      </Button>
                    </Row>
                  </Stack>
                </Callout>
              ) : null}
            </Box>
          )
        })}
      </Stack>

      <Collapsible title={`操作审计日志 (${logs.length})`} defaultOpen={false}>
        {logs.length === 0 ? (
          <Text size="xs" muted>
            暂无操作记录
          </Text>
        ) : (
          <Stack gap="xs">
            {logs.slice(0, 15).map((entry) => (
              <Box key={entry.id} padding="xs" radius="sm" background="muted" gap="xs">
                <Row justify="between" align="center">
                  <Badge tone={entry.ok ? 'success' : 'danger'}>{entry.action}</Badge>
                  <Text size="xs" muted>
                    {formatClockTime(entry.at)}
                  </Text>
                </Row>
                <Text size="xs">{entry.detail}</Text>
              </Box>
            ))}
          </Stack>
        )}
      </Collapsible>
    </Stack>
  )
}

export default function Panel() {
  const data = read(snapshot)
  const isLoading = read(loading)
  const err = read(errorMsg)
  const currentTab = read(activeTab)
  const currentBucket = read(bucketFilter)
  const currentSort = read(sortBy)
  const showMainRoots = read(includeMainRoots)
  const currentEnv = read(selectedEnvironment)
  const envOptions = read(knownEnvironments)
  const rawQuery = read(searchQuery)
  const query = rawQuery.trim().toLowerCase()
  const currentNotice = read(notice)

  const hasActiveFilter = currentBucket !== 'all' || query.length > 0

  const filteredWorktrees = data
    ? sortWorktrees(
        data.worktrees.filter((wt) => {
          if (!showMainRoots && wt.isMainWorktree) return false
          if (currentBucket === 'conflict' && !wt.occupancy.conflict) return false
          if (
            currentBucket !== 'all' &&
            currentBucket !== 'conflict' &&
            wt.bucket !== currentBucket
          ) {
            return false
          }
          if (!query) return true
          return (
            wt.repoName.toLowerCase().includes(query) ||
            wt.displayName.toLowerCase().includes(query) ||
            wt.branch.toLowerCase().includes(query) ||
            wt.path.toLowerCase().includes(query)
          )
        }),
        currentSort
      )
    : []

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>Workspace Hygiene</Heading>
          {data ? <Badge tone="neutral">{`${data.counts.total} 子工作区`}</Badge> : null}
        </Row>
        <Row gap="xs" align="center">
          {data ? (
            <Text size="xs" muted>
              {isLoading
                ? '同步中…'
                : `${formatClockTime(data.scannedAt)} · ${data.scanDurationMs}ms`}
            </Text>
          ) : null}
          <IconButton
            icon="refresh"
            label="刷新体检"
            tooltip="重新扫描 Worktree、占用态与缓存体积"
            size="xs"
            variant="ghost"
            disabled={isLoading}
            onPress={() => runScan(true)}
          />
        </Row>
      </Row>

      {envOptions.length > 1 ? (
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" muted>
            运行环境
          </Text>
          <Box grow minWidth={140}>
            <Select
              label="运行环境"
              labelHidden
              value={currentEnv}
              onChange={(nextEnv) => void switchEnvironment(nextEnv)}
              options={envOptions.map((e) => ({ value: e.id, label: e.label }))}
            />
          </Box>
        </Row>
      ) : null}

      {err ? (
        <Callout tone="danger" title={currentEnv !== 'local' ? `远端环境「${currentEnv}」连接失败` : '扫描失败'}>
          <Stack gap="xs">
            <Text size="xs">{err}</Text>
            <Row gap="xs">
              <Button size="xs" variant="outline" onPress={() => runScan(true)}>
                重试
              </Button>
              {currentEnv !== 'local' ? (
                <Button size="xs" variant="ghost" onPress={() => switchEnvironment('local')}>
                  切回本机
                </Button>
              ) : null}
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {currentNotice ? (
        <Callout tone={currentNotice.tone} title={currentNotice.title}>
          <Row justify="between" align="center" gap="xs">
            <Text size="xs">{currentNotice.detail}</Text>
            <Button size="xs" variant="ghost" onPress={() => set(notice, null)}>
              关闭
            </Button>
          </Row>
        </Callout>
      ) : null}

      {isLoading && !data ? (
        <Spinner label="正在快速扫描 Worktree 与占用雷达..." />
      ) : data ? (
        <Stack gap="sm">
          {data.counts.conflicts > 0 ? (
            <Callout tone="danger" title={`占用冲突预警：${data.counts.conflicts} 个工作区`}>
              <Row justify="between" align="center" gap="xs">
                <Text size="xs">存在多活跃会话或带脏改动交叉占用。</Text>
                <Button
                  size="xs"
                  variant="ghost"
                  tone="danger"
                  onPress={() => set(activeTab, 'radar')}
                >
                  查看雷达
                </Button>
              </Row>
            </Callout>
          ) : null}

          {!err && !data.isRemote && data.reminder?.visible ? (
            <DailyReminderBanner
              reminder={data.reminder}
              busy={read(dismissingReminder)}
            />
          ) : null}

          <Tabs
            label="体检模块"
            value={currentTab}
            onChange={(val) => set(activeTab, val as TabKey)}
          >
            <Tab value="worktrees" label={`体检 (${data.counts.total})`} icon="layers">
              <Stack gap="xs">
                {data.isRemote ? (
                  <Box padding="xs" radius="sm" background="muted">
                    <Text size="xs" muted>
                      {`远端环境（${data.environment}）不支持直读远端磁盘，体积与脏状态显示为 —；已提供工作区列表、占用雷达与远端删除。`}
                    </Text>
                  </Box>
                ) : null}

                <Toolbar label="状态分桶筛选" gap="xs">
                  <BucketChip
                    label="全部"
                    count={data.counts.total}
                    selected={currentBucket === 'all'}
                    onPress={() => set(bucketFilter, 'all')}
                  />
                  {data.isRemote ? (
                    <>
                      <BucketChip
                        label="远端"
                        count={data.counts.remote}
                        selected={currentBucket === 'remote'}
                        onPress={() => set(bucketFilter, 'remote')}
                      />
                      <BucketChip
                        label="活跃"
                        count={data.counts.active}
                        selected={currentBucket === 'active'}
                        onPress={() => set(bucketFilter, 'active')}
                      />
                    </>
                  ) : (
                    <>
                      <BucketChip
                        label="可回收"
                        count={data.counts.reclaimable}
                        selected={currentBucket === 'reclaimable'}
                        tone="success"
                        onPress={() => set(bucketFilter, 'reclaimable')}
                      />
                      <BucketChip
                        label="Dirty"
                        count={data.counts.dirtyZombie}
                        selected={currentBucket === 'dirty_zombie'}
                        tone="warning"
                        onPress={() => set(bucketFilter, 'dirty_zombie')}
                      />
                      <BucketChip
                        label="挂起"
                        count={data.counts.aheadBranch}
                        selected={currentBucket === 'ahead_branch'}
                        onPress={() => set(bucketFilter, 'ahead_branch')}
                      />
                      <BucketChip
                        label="活跃"
                        count={data.counts.active}
                        selected={currentBucket === 'active'}
                        onPress={() => set(bucketFilter, 'active')}
                      />
                    </>
                  )}
                  {data.counts.conflicts > 0 ? (
                    <BucketChip
                      label="冲突"
                      count={data.counts.conflicts}
                      selected={currentBucket === 'conflict'}
                      tone="danger"
                      onPress={() => set(bucketFilter, 'conflict')}
                    />
                  ) : null}
                </Toolbar>

                <Row gap="xs" align="center" wrap>
                  <Box grow minWidth={140}>
                    <Input
                      label="搜索工作区"
                      labelHidden
                      type="search"
                      placeholder="搜索仓库、分支或路径"
                      value={rawQuery}
                      onChange={(v) => set(searchQuery, v)}
                    />
                  </Box>
                  <Box shrink={false}>
                    <Select
                      label="排序方式"
                      labelHidden
                      value={currentSort}
                      onChange={(v) => set(sortBy, v as WorktreeSortBy)}
                      options={[
                        { value: 'size', label: '按体积' },
                        { value: 'idleDays', label: '按闲置' }
                      ]}
                    />
                  </Box>
                </Row>

                <Row justify="between" align="center" gap="xs">
                  <Switch
                    label={`包含主仓 Root (${data.counts.mainRoots})`}
                    checked={showMainRoots}
                    onChange={(checked) => {
                      set(includeMainRoots, checked)
                      if (checked) {
                        void runScan(false, true)
                      }
                    }}
                  />
                  {hasActiveFilter ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onPress={() => {
                        set(bucketFilter, 'all')
                        set(searchQuery, '')
                      }}
                    >
                      重置筛选
                    </Button>
                  ) : null}
                </Row>

                {filteredWorktrees.length === 0 ? (
                  data.counts.total === 0 && !showMainRoots ? (
                    <EmptyState
                      icon="layers"
                      title="当前无 Orca 子工作区"
                      description="所有子工作区已清理完毕，或可开启「包含主仓 Root」查看主仓。"
                    />
                  ) : (
                    <EmptyState
                      icon="search"
                      title="当前筛选无匹配"
                      description="可切换状态分桶或重置搜索条件恢复列表。"
                    >
                      <Button
                        size="xs"
                        variant="outline"
                        onPress={() => {
                          set(bucketFilter, 'all')
                          set(searchQuery, '')
                        }}
                      >
                        重置筛选
                      </Button>
                    </EmptyState>
                  )
                ) : (
                  <Stack gap="xs">
                    {filteredWorktrees.map((wt) => (
                      <WorktreeCard
                        key={wt.id}
                        wt={wt}
                        scanningSizes={data.storage.scanning}
                      />
                    ))}
                  </Stack>
                )}
              </Stack>
            </Tab>

            <Tab
              value="radar"
              label={
                data.counts.conflicts > 0
                  ? `雷达 (${data.counts.conflicts} 冲突)`
                  : '占用雷达'
              }
              icon="activity"
            >
              <RadarTab worktrees={data.worktrees} />
            </Tab>

            <Tab value="storage" label="C 盘体检" icon="database">
              <StorageTab data={data} />
            </Tab>
          </Tabs>
        </Stack>
      ) : null}
    </Stack>
  )
}
