// Native Orca components sidebar panel for Workspace Hygiene (0 Token, pure TS/JSX).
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
  Grid,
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
  type PanelContext,
  type Tone
} from 'orca'
import { formatBytes, sortWorktrees } from './domain.ts'
import type {
  AppDataDirEntry,
  DirtyDetail,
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
const searchQuery = atom<string>('')

const expandedDirtyIds = atom<Record<string, boolean>>({})
const dirtyDetails = atom<Record<string, DirtyDetail>>({})
const dirtyLoadingIds = atom<Record<string, boolean>>({})

const pendingDelete = atom<PendingDelete | null>(null)
const pendingCacheClean = atom<string | null>(null)
const busyAction = atom<boolean>(false)
const notice = atom<BannerNotice | null>(null)

function bucketMeta(bucket: WorktreeBucket): { label: string; tone: Tone } {
  switch (bucket) {
    case 'reclaimable':
      return { label: '可安全回收', tone: 'success' }
    case 'dirty_zombie':
      return { label: 'Dirty 僵尸', tone: 'warning' }
    case 'ahead_branch':
      return { label: '挂起分支', tone: 'accent' }
    case 'active':
      return { label: '活跃占用', tone: 'neutral' }
  }
}

function applySizesUpdate(payload: SizesUpdatedPayload): void {
  const current = read(snapshot)
  if (!current) return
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
    storage: payload.storage
  })
}

async function runScan(forceRefresh = false, showMainRoots?: boolean): Promise<void> {
  set(loading, true)
  set(errorMsg, null)
  try {
    const res = await plugin.request('hygiene.scan', {
      forceRefresh,
      includeMainRoots: showMainRoots ?? read(includeMainRoots)
    })
    set(snapshot, res)
  } catch (err) {
    set(errorMsg, err instanceof Error ? err.message : String(err))
  } finally {
    set(loading, false)
  }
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
  try {
    const detail = await plugin.request('hygiene.dirtyDetail', {
      worktreeId: wt.id,
      path: wt.path
    })
    set(dirtyDetails, { ...read(dirtyDetails), [wt.id]: detail })
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: '读取脏改动失败',
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(dirtyLoadingIds, { ...read(dirtyLoadingIds), [wt.id]: false })
  }
}

async function handleOpenFolder(targetPath: string): Promise<void> {
  try {
    const res = await plugin.request('hygiene.openFolder', { path: targetPath })
    set(notice, {
      tone: res.ok ? 'accent' : 'danger',
      title: res.ok ? '已打开目录' : '打开目录失败',
      detail: res.detail
    })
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
  if (!target || read(busyAction)) return
  set(busyAction, true)
  try {
    const res = await plugin.request('hygiene.deleteWorktree', {
      worktreeId: target.worktreeId,
      path: target.path,
      deleteBranch: target.deleteBranch,
      backupPatchFirst: target.backupPatchFirst
    })
    set(pendingDelete, null)
    set(notice, {
      tone: 'success',
      title: target.backupPatchFirst ? '已备份 .patch 并删除工作区' : '已安全删除工作区',
      detail: res.detail
    })
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: '删除工作区被拦截或失败',
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyAction, false)
  }
}

async function confirmCleanCache(dirName: string): Promise<void> {
  if (read(busyAction)) return
  set(busyAction, true)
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
    set(busyAction, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('hygiene.sizesUpdated', (payload) => applySizesUpdate(payload)),
    plugin.on('hygiene.snapshotUpdated', (next) => set(snapshot, next))
  )
  void runScan(false)
}

function KpiCard(props: { label: string; value: number; tone: Tone; onPress: () => void }) {
  return (
    <Box border padding="xs" radius="md" background="card" gap="xs">
      <Row justify="between" align="center">
        <Text size="xs" muted>
          {props.label}
        </Text>
        <Badge tone={props.tone}>{props.value}</Badge>
      </Row>
      <Button size="xs" variant="ghost" onPress={props.onPress}>
        筛选此桶
      </Button>
    </Box>
  )
}

function WorktreeCard(props: { wt: WorktreeItem }) {
  const { wt } = props
  const meta = bucketMeta(wt.bucket)
  const isExpanded = Boolean(read(expandedDirtyIds)[wt.id])
  const isDirtyLoading = Boolean(read(dirtyLoadingIds)[wt.id])
  const detail = read(dirtyDetails)[wt.id]
  const currentPending = read(pendingDelete)
  const isConfirming = currentPending?.worktreeId === wt.id
  const busy = read(busyAction)

  return (
    <Box
      key={wt.id}
      border={wt.occupancy.conflict ? 'danger' : true}
      padding="sm"
      radius="md"
      background="card"
      gap="xs"
    >
      <Row justify="between" align="center" wrap gap="xs">
        <Text weight="semibold" size="sm" truncate>
          {wt.repoName} / {wt.displayName}
        </Text>
        <Row gap="xs" wrap>
          {wt.isMainWorktree ? <Badge tone="neutral">主仓 Root</Badge> : null}
          <Badge tone={meta.tone}>{meta.label}</Badge>
        </Row>
      </Row>

      <Row gap="xs" wrap align="center">
        <Badge tone="neutral">{wt.branch}</Badge>
        <Text size="xs" muted>
          体积 {formatBytes(wt.sizeBytes)}
        </Text>
        <Text size="xs" muted>
          · 闲置 {wt.idleDays} 天
        </Text>
        {wt.dirtyCount > 0 ? (
          <Badge tone="warning">Dirty {wt.dirtyCount}</Badge>
        ) : (
          <Badge tone="success">Clean</Badge>
        )}
        {wt.aheadCount > 0 ? <Badge tone="accent">Ahead +{wt.aheadCount}</Badge> : null}
      </Row>

      <Row gap="xs" wrap align="center">
        <Text size="xs" muted>
          占用：{wt.occupancy.status} · 活跃会话 {wt.occupancy.activeSessionCount}/
          {wt.occupancy.totalSessionCount} · 终端 {wt.occupancy.liveTerminalCount}
        </Text>
        {wt.occupancy.conflict ? <Badge tone="danger">占用冲突预警</Badge> : null}
      </Row>

      {wt.occupancy.conflict && wt.occupancy.conflictReason ? (
        <Text size="xs" tone="danger">
          {wt.occupancy.conflictReason}
        </Text>
      ) : null}

      <Text size="xs" muted truncate>
        {wt.path}
      </Text>

      <Row gap="xs" wrap align="center">
        <Button size="xs" variant="ghost" icon="folder" onPress={() => handleOpenFolder(wt.path)}>
          打开目录
        </Button>

        {wt.dirtyCount > 0 ? (
          <Button
            size="xs"
            variant="outline"
            icon="file-text"
            onPress={() => toggleDirtyDetail(wt)}
          >
            {isExpanded ? '收起脏改动' : `查看脏改动 (${wt.dirtyCount})`}
          </Button>
        ) : null}

        {wt.canDelete ? (
          <>
            {wt.dirtyCount > 0 ? (
              <Button
                size="xs"
                variant="outline"
                tone="warning"
                icon="download"
                disabled={busy}
                onPress={() =>
                  set(pendingDelete, {
                    worktreeId: wt.id,
                    path: wt.path,
                    displayName: wt.displayName,
                    backupPatchFirst: true,
                    deleteBranch: false
                  })
                }
              >
                备份 .patch 并删除
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              tone="danger"
              icon="delete"
              disabled={busy}
              onPress={() =>
                set(pendingDelete, {
                  worktreeId: wt.id,
                  path: wt.path,
                  displayName: wt.displayName,
                  backupPatchFirst: false,
                  deleteBranch: false
                })
              }
            >
              删除工作区
            </Button>
          </>
        ) : (
          <Text size="xs" muted>
            {wt.deleteBlockedReason}
          </Text>
        )}
      </Row>

      {isExpanded ? (
        <Box border padding="xs" radius="sm" background="muted" gap="xs">
          {isDirtyLoading ? (
            <Spinner label="正在读取脏改动与 diff 摘要..." />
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
            currentPending.backupPatchFirst
              ? `二次确认：先导出 .patch 备份再删除「${wt.displayName}」`
              : `二次确认：删除工作区「${wt.displayName}」`
          }
        >
          <Stack gap="xs">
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
                tone="danger"
                disabled={busy}
                onPress={() => confirmDeleteWorktree()}
              >
                {busy
                  ? '执行中…'
                  : currentPending.backupPatchFirst
                    ? '确认导出并删除'
                    : '确认删除'}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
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
    <Stack gap="sm">
      {occupied.map((wt) => (
        <Box
          key={`radar-${wt.id}`}
          border={wt.occupancy.conflict ? 'danger' : true}
          padding="sm"
          radius="md"
          background="card"
          gap="xs"
        >
          <Row justify="between" align="center" wrap gap="xs">
            <Text weight="semibold" size="sm">
              {wt.repoName} / {wt.displayName}
            </Text>
            <Row gap="xs">
              {wt.occupancy.conflict ? <Badge tone="danger">占用冲突预警</Badge> : null}
              <Badge tone={wt.occupancy.isWorking ? 'accent' : 'neutral'}>
                {wt.occupancy.status}
              </Badge>
            </Row>
          </Row>

          <Row gap="xs" wrap>
            <Badge tone="neutral">{wt.branch}</Badge>
            <Text size="xs" muted>
              活跃会话 {wt.occupancy.activeSessionCount}/{wt.occupancy.totalSessionCount} · 终端{' '}
              {wt.occupancy.liveTerminalCount}
            </Text>
            {wt.dirtyCount > 0 ? <Badge tone="warning">Dirty {wt.dirtyCount}</Badge> : null}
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
                    [{s.agentType}] {s.label}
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
  const busy = read(busyAction)

  return (
    <Stack gap="md">
      <KeyValue
        label="C 盘存储概览"
        items={[
          { label: 'Workspaces 总占用', value: formatBytes(storage.workspacesTotalBytes) },
          { label: 'AppData/orca 总占用', value: formatBytes(storage.appDataTotalBytes) },
          {
            label: '扫描状态',
            value: storage.scanning
              ? '后台渐进计算中…'
              : `已完成（缓存命中 ${storage.cacheHits} / 新算 ${storage.cacheMisses}）`,
            tone: storage.scanning ? 'accent' : 'success'
          }
        ]}
      />

      {storage.scanning ? <Spinner label="后台异步估算目录体积中，列表可立即操作..." /> : null}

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
                <Text size="sm" weight="medium" truncate>
                  {repo.repoName}
                </Text>
                <Row gap="xs" align="center">
                  <Badge tone="neutral">{repo.worktreeCount} wt</Badge>
                  <Badge tone="accent">{formatBytes(repo.sizeBytes)}</Badge>
                  <IconButton
                    icon="folder"
                    label={`打开 ${repo.repoName}`}
                    size="xs"
                    variant="ghost"
                    onPress={() => handleOpenFolder(repo.path)}
                  />
                </Row>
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
          默认只读展示；仅白名单无状态缓存（logs / acp-temp / Cache / Code Cache / GPUCache）支持清理，核心会话与凭证目录永不触碰。
        </Text>

        {storage.appDataTopDirs.map((dir: AppDataDirEntry) => (
          <Box key={dir.path} border padding="xs" radius="sm" background="card" gap="xs">
            <Row justify="between" align="center" gap="xs">
              <Text size="sm" weight="medium" truncate>
                {dir.name}
              </Text>
              <Row gap="xs" align="center">
                <Badge tone={dir.cleanable ? 'warning' : 'neutral'}>
                  {formatBytes(dir.sizeBytes)}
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
                    variant="outline"
                    tone="warning"
                    disabled={busy}
                    onPress={() => set(pendingCacheClean, dir.name)}
                  >
                    安全清理
                  </Button>
                ) : (
                  <Badge tone="neutral">只读保护</Badge>
                )}
              </Row>
            </Row>
            <Text size="xs" muted>
              {dir.note}
            </Text>

            {confirmingDir === dir.name ? (
              <Callout tone="warning" title={`二次确认：清理缓存目录「${dir.name}」`}>
                <Stack gap="xs">
                  <Text size="xs">将清空 {dir.path} 下的无状态缓存文件（运行中锁定的文件会自动跳过）。</Text>
                  <Row gap="xs">
                    <Button
                      size="xs"
                      tone="danger"
                      disabled={busy}
                      onPress={() => confirmCleanCache(dir.name)}
                    >
                      {busy ? '清理中…' : '确认清理缓存'}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onPress={() => set(pendingCacheClean, null)}
                    >
                      取消
                    </Button>
                  </Row>
                </Stack>
              </Callout>
            ) : null}
          </Box>
        ))}
      </Stack>

      <Collapsible title={`操作审计日志 (${logs.length})`} defaultOpen={false}>
        {logs.length === 0 ? (
          <Text size="xs" muted>
            暂无操作记录
          </Text>
        ) : (
          <Stack gap="xs">
            {logs.slice(0, 15).map((entry) => (
              <Box key={entry.id} border padding="xs" radius="sm" background="muted" gap="xs">
                <Row justify="between" align="center">
                  <Badge tone={entry.ok ? 'success' : 'danger'}>{entry.action}</Badge>
                  <Text size="xs" muted>
                    {new Date(entry.at).toLocaleTimeString()}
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
  const query = read(searchQuery).trim().toLowerCase()
  const currentNotice = read(notice)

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
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>Workspace Hygiene</Heading>
          {data ? <Badge tone="neutral">{data.counts.total} wt</Badge> : null}
        </Row>
        <Row gap="xs" align="center">
          {data ? (
            <Text size="xs" muted>
              {data.scanDurationMs}ms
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

      {err ? (
        <Callout tone="danger" title="扫描失败">
          <Text size="xs">{err}</Text>
        </Callout>
      ) : null}

      {currentNotice ? (
        <Callout tone={currentNotice.tone} title={currentNotice.title}>
          <Stack gap="xs">
            <Text size="xs">{currentNotice.detail}</Text>
            <Button size="xs" variant="ghost" onPress={() => set(notice, null)}>
              关闭提示
            </Button>
          </Stack>
        </Callout>
      ) : null}

      {isLoading && !data ? (
        <Spinner label="正在快速扫描 Worktree 与占用雷达..." />
      ) : data ? (
        <Stack gap="sm">
          <Grid columns={2} gap="xs">
            <KpiCard
              label="可安全回收"
              value={data.counts.reclaimable}
              tone="success"
              onPress={() => {
                set(activeTab, 'worktrees')
                set(bucketFilter, 'reclaimable')
              }}
            />
            <KpiCard
              label="Dirty 僵尸"
              value={data.counts.dirtyZombie}
              tone="warning"
              onPress={() => {
                set(activeTab, 'worktrees')
                set(bucketFilter, 'dirty_zombie')
              }}
            />
            <KpiCard
              label="挂起分支"
              value={data.counts.aheadBranch}
              tone="accent"
              onPress={() => {
                set(activeTab, 'worktrees')
                set(bucketFilter, 'ahead_branch')
              }}
            />
            <KpiCard
              label="活跃占用"
              value={data.counts.active}
              tone="neutral"
              onPress={() => {
                set(activeTab, 'worktrees')
                set(bucketFilter, 'active')
              }}
            />
          </Grid>

          {data.counts.conflicts > 0 ? (
            <Callout tone="danger" title={`占用冲突预警：${data.counts.conflicts} 个工作区`}>
              <Row justify="between" align="center" gap="xs">
                <Text size="xs">存在多活跃会话或带脏改动交叉占用。</Text>
                <Button
                  size="xs"
                  variant="outline"
                  tone="danger"
                  onPress={() => set(activeTab, 'radar')}
                >
                  查看雷达
                </Button>
              </Row>
            </Callout>
          ) : null}

          <Tabs
            label="体检模块"
            value={currentTab}
            onChange={(val) => set(activeTab, val as TabKey)}
          >
            <Tab value="worktrees" label={`体检 (${data.counts.total})`} icon="layers">
              <Stack gap="sm">
                <Grid columns={2} gap="xs">
                  <Select
                    label="状态分桶"
                    value={currentBucket}
                    onChange={(v) => set(bucketFilter, v as BucketFilter)}
                    options={[
                      { value: 'all', label: `全部 (${data.counts.total})` },
                      { value: 'reclaimable', label: `可安全回收 (${data.counts.reclaimable})` },
                      { value: 'dirty_zombie', label: `Dirty 僵尸 (${data.counts.dirtyZombie})` },
                      { value: 'ahead_branch', label: `挂起分支 (${data.counts.aheadBranch})` },
                      { value: 'active', label: `活跃占用 (${data.counts.active})` },
                      { value: 'conflict', label: `占用冲突预警 (${data.counts.conflicts})` }
                    ]}
                  />
                  <Select
                    label="排序方式"
                    value={currentSort}
                    onChange={(v) => set(sortBy, v as WorktreeSortBy)}
                    options={[
                      { value: 'size', label: '按体积降序' },
                      { value: 'idleDays', label: '按闲置天数降序' }
                    ]}
                  />
                </Grid>

                <Input
                  label="搜索工作区"
                  labelHidden
                  type="search"
                  placeholder="按仓库、分支或路径筛选..."
                  value={read(searchQuery)}
                  onChange={(v) => set(searchQuery, v)}
                />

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

                {filteredWorktrees.length === 0 ? (
                  <EmptyState
                    icon="search"
                    title="没有匹配的工作区"
                    description="请切换状态分桶或清空搜索关键词。"
                  />
                ) : (
                  <Stack gap="xs">
                    {filteredWorktrees.map((wt) => (
                      <WorktreeCard key={wt.id} wt={wt} />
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
