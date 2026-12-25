// 2026-12-17：Agent 列表不再分组，也不摆接入状态、启用与详情；每行只留「配对」按钮开二维码。
// 没有适配器的条目（DSH / OpenCode）禁用配对，避免点了之后拉起一个 TUI 卡住。
// 2026-12-20：列表上方挂通用的设备提示卡，读 /api/host-notice，动作后按返回结果更新。
// 2026-12-23：桌面端只用独立身份，不再检测或借用用户本机 DSH。
import { useCallback, useEffect, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { check as checkUpdate } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@appica/ui-react/alert-dialog';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@appica/ui-react/dialog';
import { Button } from '@appica/ui-react/button';
import { ScrollArea } from '@appica/ui-react/scroll-area';
import { useToastManager } from '@appica/ui-react/toast';
import { AgentAvatar } from '../components/AgentAvatar';
import { EmptyState } from '../components/EmptyState';
import { HostNoticeCard } from '../components/HostNoticeCard';
import { PairDialog } from '../components/PairDialog';
import { AuthorizedDevicesSection } from '../components/PairingPanel';
import { PanelTop } from '../panel/PanelTop';
import { Section } from '../components/Section';
import { useAgents, type PresetRow } from '../hooks/useAgents';
import { api, apiUrl } from '../api/client';
import { endpoints } from '../api/endpoints';
import type { HostNotice } from '../api/types';
import { usePairing } from '../hooks/usePairing';

const SOURCE_LABEL: Record<string, string> = { builtin: '内置', custom: '自定义', registry: '注册表', installed: '本机' };

function messageOf(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : '操作失败，请稍后重试';
}

function RemovePresetDialog({ preset, onConfirm }: { preset: PresetRow; onConfirm: (item: PresetRow) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!pending) setOpen(next); }}>
      <AlertDialogTrigger render={<Button variant="outline" size="sm">删除</Button>} />
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>删除预设「{preset.name}」？</AlertDialogTitle>
          <AlertDialogDescription>自定义预设会从本机配置中移除，删除后不可恢复。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose disabled={pending} render={<Button variant="soft">取消</Button>} />
          <Button
            variant="destructive"
            disabled={pending}
            onClick={() => {
              setPending(true);
              void onConfirm(preset).finally(() => { setPending(false); setOpen(false); });
            }}
          >
            {pending ? '删除中…' : '确认删除'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

type RowProps = {
  preset: PresetRow;
  onPair: () => void;
  onRemove: (item: PresetRow) => Promise<void>;
  pairDisabled?: boolean;
};

function AgentRow({ preset, onPair, onRemove, pairDisabled = false }: RowProps) {
  const meta = [
    preset.version ? `版本 ${preset.version}` : null,
    preset.source ? (SOURCE_LABEL[preset.source] || preset.source) : null,
    preset.command ? (preset.installed ? '命令可用' : '命令未找到') : '桌面应用',
  ].filter(Boolean).join(' · ');

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="flex min-w-0 items-center gap-3">
        <AgentAvatar seed={preset.id} name={preset.name} icon={preset.icon} plain className="size-9 shrink-0" />
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground" title={preset.name}>{preset.name}</p>
          <p className="truncate text-xs text-muted-foreground">{meta}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {preset.source === 'custom' ? <RemovePresetDialog preset={preset} onConfirm={onRemove} /> : null}
        <Button
          size="sm"
          onClick={onPair}
          disabled={pairDisabled}
          title={pairDisabled ? '这个 Agent 还没有接入适配器，暂时不能配对' : undefined}
        >
          配对
        </Button>
      </div>
    </div>
  );
}

export function AgentsPage() {
  const { list, scan, remove } = useAgents();
  const pairing = usePairing();
  const toast = useToastManager();
  const [scanning, setScanning] = useState(false);
  const [pairAgent, setPairAgent] = useState<PresetRow | null>(null);
  const [appVersion, setAppVersion] = useState('');
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);
  const [updateVersion, setUpdateVersion] = useState('');
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [notice, setNotice] = useState<HostNotice | null>(null);
  const [noticeBusy, setNoticeBusy] = useState(false);
  const [serviceVersion, setServiceVersion] = useState('');
  // 外壳更新渠道：清单由本机服务按渠道代取，切渠道不用换安装包。
  const [updateChannel, setUpdateChannel] = useState<'stable' | 'beta'>('stable');
  const inDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

  const presets = list.data?.presets ?? list.data?.agents ?? [];

  useEffect(() => {
    let alive = true;
    fetch(apiUrl('/api/update/channel'))
      .then((response) => response.json())
      .then((body) => { if (alive && body && (body.channel === 'beta' || body.channel === 'stable')) setUpdateChannel(body.channel); })
      .catch(() => { /* 读不到就按稳定版处理 */ });
    // 内置服务版本给用户一个读数：核心热更后要跟着变，不能停在挂载时那一版。
    const loadServiceVersion = () => {
      fetch(apiUrl('/api/health'))
        .then((response) => response.json())
        .then((body) => {
          const version = body && body.generation && typeof body.generation.version === 'string' ? body.generation.version : '';
          if (alive && version) setServiceVersion(version);
        })
        .catch(() => { /* 读不到就不写 */ });
    };
    void loadServiceVersion();
    const versionTimer = setInterval(loadServiceVersion, 15_000);
    return () => { alive = false; clearInterval(versionTimer); };
  }, []);

  // 提示只在挂载时读一次；后端连不上或没有提示时整块不渲染。
  useEffect(() => {
    let alive = true;
    api.get<{ notice?: HostNotice | null }>(endpoints.hostNotice)
      .then((body) => { if (alive) setNotice(body.notice ?? null); })
      .catch(() => { /* 读不到就当没有提示 */ });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!inDesktop) return;
    getVersion().then((version) => setAppVersion(version)).catch(() => { /* 拿不到就不显示 */ });
  }, [inDesktop]);

  // 启动时静默查一次外壳更新：查到先告诉用户要重启，用户点了才下载安装，不悄悄重启。
  useEffect(() => {
    if (!inDesktop) return;
    let alive = true;
    void (async () => {
      try {
        const update = await checkUpdate();
        if (!update || !alive) return;
        setUpdateVersion(update.version);
        setUpdateDialogOpen(true);
      } catch {
        // 更新源没配或网络不通时静默，不影响正常使用。
      }
    })();
    return () => { alive = false; };
  }, [inDesktop]);

  /** 外壳自更新：检查 → 用户确认 → 下载安装 → 重启窗口。服务更新是另一条线，不经过这里。 */
  async function handleCheckUpdate() {
    if (!inDesktop) {
      toast.add({ title: '仅在桌面应用内可用' });
      return;
    }
    setUpdateBusy(true);
    try {
      const update = await checkUpdate();
      if (!update) {
        toast.add({ title: '已是最新版本' });
        return;
      }
      setUpdateVersion(update.version);
      setUpdateDialogOpen(true);
    } catch (cause) {
      toast.add({ title: '更新失败', description: messageOf(cause), priority: 'high' });
    } finally {
      setUpdateBusy(false);
    }
  }

  async function installShellUpdate() {
    if (updateInstalling) return;
    setUpdateInstalling(true);
    try {
      const update = await checkUpdate();
      if (!update) {
        setUpdateDialogOpen(false);
        toast.add({ title: '已是最新版本' });
        return;
      }
      await update.downloadAndInstall();
      setUpdateReady(true);
      setUpdateDialogOpen(true);
    } catch (cause) {
      toast.add({ title: '更新失败', description: messageOf(cause), priority: 'high' });
    } finally {
      setUpdateInstalling(false);
    }
  }

  async function handleScan() {
    setScanning(true);
    try {
      const result = await scan();
      if (!result.ok) {
        toast.add({ title: '扫描失败', description: result.error || '请稍后重试', priority: 'high' });
        return;
      }
      const count = result.data?.presets?.length ?? result.data?.agents?.length ?? 0;
      toast.add({ title: '扫描完成', description: `本机找到 ${count} 个可用的 Agent` });
    } catch (cause) {
      toast.add({ title: '扫描失败', description: messageOf(cause), priority: 'high' });
    } finally {
      setScanning(false);
    }
  }

  async function handleRemove(preset: PresetRow) {
    try {
      const result = await remove(preset.id);
      if (!result.ok) {
        toast.add({ title: '删除失败', description: result.error || '请稍后重试', priority: 'high' });
        return;
      }
      toast.add({ title: '预设已删除', description: `“${preset.name}” 已从列表移除` });
    } catch (cause) {
      toast.add({ title: '删除失败', description: messageOf(cause), priority: 'high' });
    }
  }

  async function switchChannel(next: 'stable' | 'beta') {
    if (next === updateChannel) return;
    try {
      const response = await fetch(apiUrl('/api/update/channel'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: next }),
      });
      const body = await response.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!response.ok || !body || body.ok === false) {
        toast.add({ title: '切换失败', description: (body && body.error) || '请稍后重试', priority: 'high' });
        return;
      }
      setUpdateChannel(next);
      setUpdateReady(false);
      toast.add({
        title: next === 'beta' ? '已切到测试版' : '已切到稳定版',
        description: '下次检查更新时按这个渠道取版本',
      });
    } catch (cause) {
      toast.add({ title: '切换失败', description: messageOf(cause), priority: 'high' });
    }
  }

  const handleNoticeAction = useCallback(async (actionId: string) => {
    if (!notice) return null;
    setNoticeBusy(true);
    try {
      const body = await api.post<{ notice?: HostNotice | null }>(endpoints.hostNoticeAction, {
        noticeId: notice.id,
        actionId,
      });
      const next = body.notice ?? null;
      setNotice(next);
      return next;
    } finally {
      setNoticeBusy(false);
    }
  }, [notice]);

  return (
    <div className="flex flex-col gap-4">
      <PanelTop />

      {notice ? <HostNoticeCard notice={notice} busy={noticeBusy} onAction={handleNoticeAction} /> : null}

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Section
          title="Agent 列表"
          actions={
            <Button variant="ghost" size="sm" disabled={scanning} onClick={() => void handleScan()}>
              {scanning ? '扫描中…' : '扫描 Agent'}
            </Button>
          }
        >
          {list.loading ? (
            <p className="py-8 text-center text-sm text-muted-foreground">正在读取 Agent 预设…</p>
          ) : list.error ? (
            <EmptyState
              title="预设读取失败"
              error={list.error}
              action={<Button variant="soft" size="sm" onClick={() => void list.refresh()}>重试</Button>}
            />
          ) : presets.length === 0 ? (
            <EmptyState title="本机还没有可用的 Agent" />
          ) : (
            <ScrollArea orientation="both" className="w-full" viewportProps={{ className: 'max-h-[60vh]' }}>
              <div className="min-w-[32rem] divide-y divide-border">
                {presets.map((preset) => (
                  <AgentRow
                    key={preset.id}
                    preset={preset}
                    onPair={() => setPairAgent(preset)}
                    onRemove={handleRemove}
                    pairDisabled={preset.id === 'dsh' || preset.id === 'opencode'}
                  />
                ))}
              </div>
            </ScrollArea>
          )}
        </Section>

        <AuthorizedDevicesSection pairing={pairing} />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
        <span>AI-HUB Server{appVersion ? ` v${appVersion}` : ''}{serviceVersion ? ` · 服务 v${serviceVersion}` : ''}</span>
        <div className="flex items-center gap-1">
          <span className="me-1">更新渠道</span>
          <Button variant={updateChannel === 'stable' ? 'soft' : 'ghost'} size="sm" onClick={() => void switchChannel('stable')}>稳定版</Button>
          <Button variant={updateChannel === 'beta' ? 'soft' : 'ghost'} size="sm" onClick={() => void switchChannel('beta')}>测试版</Button>
        </div>
        {updateReady ? (
          <Button variant="soft" size="sm" onClick={() => void relaunch()}>重启以完成更新</Button>
        ) : (
          <Button variant="ghost" size="sm" disabled={updateBusy} onClick={() => void handleCheckUpdate()}>
            {updateBusy ? '检查更新中…' : '检查更新'}
          </Button>
        )}
      </div>

      <Dialog
        open={updateDialogOpen}
        onOpenChange={(next) => { if (!updateInstalling) setUpdateDialogOpen(next); }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{updateReady ? '更新已安装' : `发现新版本${updateVersion ? ` v${updateVersion}` : ''}`}</DialogTitle>
            <DialogDescription>
              {updateReady
                ? '重启桌面端后新版本生效。'
                : '桌面端外壳需要更新。更新会下载并安装新版本，之后需要重启桌面端；已配对的设备不会受影响。'}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="text-sm text-muted-foreground">
            {updateInstalling
              ? '正在下载并安装更新，请稍候…'
              : updateReady
                ? '更新已经装好，点“立即重启”即可使用新版本。'
                : `当前版本${appVersion ? ` v${appVersion}` : ''}，新版本${updateVersion ? ` v${updateVersion}` : ''} 已可用。`}
          </DialogBody>
          <DialogFooter>
            <div className="flex w-full justify-center gap-2">
              <Button variant="soft" disabled={updateInstalling} onClick={() => setUpdateDialogOpen(false)}>
                {updateReady ? '稍后重启' : '稍后'}
              </Button>
              {updateReady ? (
                <Button disabled={updateInstalling} onClick={() => void relaunch()}>立即重启</Button>
              ) : (
                <Button disabled={updateInstalling} onClick={() => void installShellUpdate()}>
                  {updateInstalling ? '正在更新…' : '立即更新'}
                </Button>
              )}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <PairDialog
        open={Boolean(pairAgent)}
        onOpenChange={(next) => { if (!next) setPairAgent(null); }}
        agentId={pairAgent?.id}
        agentName={pairAgent?.name}
      />
    </div>
  );
}
