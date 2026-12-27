// 2026-12-26：ACP 注册表 Agent 进入列表后，不再硬编码屏蔽 DSH / OpenCode，只按 installed 判断可配对。
// 2026-12-26：措辞统一为「设备」；折叠卡改叫「添加设备」，配对提示也不再说「电脑」。
// 2026-12-26：可配对列表只留本机真装的条目，同一可执行文件只出现一条。
// 2026-12-26：首屏按已配对设备数分流：0 台给三步引导 + 大配对卡，> 0 台给已授权设备
// + 折叠的「添加手机」；版本与更新交给 VersionCard，页面不再自己读健康状态。
// 2026-12-25：桌面首屏围绕「手机配对」重排：状态头 → 配对卡 + 已授权设备 → Agent 列表
// → 高级设置。配对码只保留一份实现（usePairingQr），Agent 行和首屏卡都用它。
// 2026-12-17：命令未安装或没有适配器的条目禁用配对（OpenCode 后来已接 ACP，按后端 installed 判断）。
// 2026-12-20：列表上方挂通用的设备提示卡，读 /api/host-notice，动作后按返回结果更新。
// 2026-12-23：桌面端只用独立身份，不再检测或借用用户本机 DSH。
// 2026-12-25：外壳不再自更新；界面随核心静默换代自动刷新，不再弹窗要求重启桌面端。
// 2026-12-26：审计收口：配对按钮只认同一份可配对集合；设备提示轮询；配对变化后重取 Agent 列表；
// 首次读设备列表就标记引导已看过；桌面应用未运行共享服务时禁用配对。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { Badge } from '@appica/ui-react/badge';
import { Button } from '@appica/ui-react/button';
import { useToastManager } from '@appica/ui-react/toast';
import { AddPhoneCard } from '../components/AddPhoneCard';
import { AgentAvatar } from '../components/AgentAvatar';
import { AppHeader } from '../components/AppHeader';
import { EmptyState } from '../components/EmptyState';
import { HostNoticeCard } from '../components/HostNoticeCard';
import { OnboardingPage } from '../components/OnboardingPage';
import { AuthorizedDevicesSection } from '../components/PairingPanel';
import { PairingCard } from '../components/PairingCard';
import { Section } from '../components/Section';
import { SettingsSection } from '../components/SettingsSection';
import { StartupCard } from '../components/StartupCard';
import { VersionCard } from '../components/VersionCard';
import { useAgents, type PresetRow } from '../hooks/useAgents';
import { usePairing } from '../hooks/usePairing';
import { usePairingQr } from '../hooks/usePairingQr';
import { api } from '../api/client';
import { endpoints } from '../api/endpoints';
import { isOnboardingDone, markOnboardingDone } from '../lib/onboarding';
import type { HostNotice } from '../api/types';

const SOURCE_LABEL: Record<string, string> = { builtin: '内置', custom: '自定义', registry: '注册表', installed: '本机' };

function messageOf(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : '操作失败，请稍后重试';
}

function clearReviewQuery() {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('onboarding')) return;
    url.searchParams.delete('onboarding');
    window.history.replaceState(null, '', url.toString());
  } catch {
    /* 地址栏改不动不影响退出预览 */
  }
}

/** 没适配器的、命令没装好的、桌面共享服务没在跑的都不让点配对，别等点了才报错。 */
function isPairable(preset: PresetRow): boolean {
  return preset.installed !== false && preset.running !== false;
}

function pairHint(preset: PresetRow): string | undefined {
  if (preset.installed === false) return '本机没有找到这个 Agent，先安装再配对';
  if (preset.running === false) return '先打开对应的桌面端，共享服务起来后再配对';
  return undefined;
}

/** 可配对列表只留本机真装且共享服务就绪的条目，同一可执行文件只出现一条。 */
function pairableOf(rows: PresetRow[]): PresetRow[] {
  const seenCommands = new Set<string>();
  const kept = rows.filter((preset) => {
    if (!isPairable(preset)) return false;
    const command = preset.command ? String(preset.command) : '';
    if (command && seenCommands.has(command)) return false;
    if (command) seenCommands.add(command);
    return true;
  });
  // Codex 桌面端使用面广、接入度高，有就排第一，其余维持后端原顺序。
  return kept.sort((a, b) => Number(b.id === 'codex-desktop') - Number(a.id === 'codex-desktop'));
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
  pairTitle?: string;
};

function AgentRow({ preset, onPair, onRemove, pairDisabled = false, pairTitle }: RowProps) {
  const desktopApp = Boolean(preset.vendor && preset.vendor.endsWith('-desktop'));
  const state = desktopApp
    ? (preset.running === false ? '桌面应用未运行' : '桌面应用')
    : preset.command
      ? (preset.installed ? '命令可用' : '未安装')
      : '未就绪';
  const meta = [
    preset.version ? `版本 ${preset.version}` : null,
    preset.source ? (SOURCE_LABEL[preset.source] || preset.source) : null,
    state,
  ].filter(Boolean).join(' · ');

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="flex min-w-0 items-center gap-3">
        <AgentAvatar seed={preset.id} name={preset.name} icon={preset.icon} plain className="size-9 shrink-0" />
        <div className="min-w-0">
          <p className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-medium text-foreground" title={preset.name}>{preset.name}</span>
            {preset.connectedToApp && !pairDisabled ? <Badge variant="soft" size="xs">设备可用</Badge> : null}
          </p>
          <p className="truncate text-xs text-muted-foreground">{meta}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {preset.source === 'custom' ? <RemovePresetDialog preset={preset} onConfirm={onRemove} /> : null}
        <Button size="sm" onClick={onPair} disabled={pairDisabled} title={pairTitle}>
          配对
        </Button>
      </div>
    </div>
  );
}

export function AgentsPage() {
  const { list, scan, remove } = useAgents();
  const pairing = usePairing();
  const pairingQr = usePairingQr();
  const toast = useToastManager();
  const [scanning, setScanning] = useState(false);
  const [notice, setNotice] = useState<HostNotice | null>(null);
  const [noticeBusy, setNoticeBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [installedOnly, setInstalledOnly] = useState(false);
  const [heroAgentId, setHeroAgentId] = useState('');
  const [addPhoneOpen, setAddPhoneOpen] = useState(false);
  const [onboardingDone, setOnboardingDone] = useState(() => isOnboardingDone());
  const lastDeviceCount = useRef<number | null>(null);
  // 想再看一遍接入流程时用 ?onboarding=1（浏览器里直接看，不动真实配对状态）。
  const [reviewOnboarding, setReviewOnboarding] = useState(
    () => new URLSearchParams(window.location.search).get('onboarding') === '1',
  );

  const presets = list.data?.presets ?? list.data?.agents ?? [];
  const lastPairingData = useRef<typeof pairing.status.data>(null);
  if (pairing.status.data) lastPairingData.current = pairing.status.data;
  // 轮询偶发失败时保留上一次配对读数，避免引导页被卸载、步骤回到第一页。
  const pairingData = pairing.status.data ?? lastPairingData.current;
  const devices = pairingData?.devices ?? [];
  const deviceCount = devices.length;
  const firstRun = deviceCount === 0;
  const pairableAgents = useMemo(() => pairableOf(presets), [presets]);
  const pairableIds = useMemo(() => new Set(pairableAgents.map((agent) => agent.id)), [pairableAgents]);
  const startPairing = pairingQr.start;
  const resetPairing = pairingQr.reset;
  const refreshPairing = pairing.status.refresh;
  const refreshAgents = list.refresh;

  // 选中的 Agent 消失或还没选时，落回第一个可配对的条目。
  useEffect(() => {
    if (pairableAgents.length === 0) {
      if (heroAgentId) setHeroAgentId('');
      return;
    }
    if (!pairableAgents.some((agent) => agent.id === heroAgentId)) {
      setHeroAgentId(pairableAgents[0].id);
      resetPairing();
    }
  }, [heroAgentId, pairableAgents, resetPairing]);

  // 二维码是以哪个 Agent 名义出的，选择框就跟着显示哪一个，别让两边各说各的。
  useEffect(() => {
    const id = pairingQr.agentId;
    if (!id || id === heroAgentId || !pairableIds.has(id)) return;
    setHeroAgentId(id);
  }, [heroAgentId, pairingQr.agentId, pairableIds]);

  // 配对成功后手机侧不会主动通知桌面；设备列表靠轮询和回到窗口时补读。
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') void refreshPairing();
    };
    const timer = window.setInterval(tick, 5000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [refreshPairing]);

  // 第一次读到设备列表只记基线，之后每多一台才提示，避免开页就弹「手机已配对」。
  useEffect(() => {
    if (!pairingData) return;
    if (lastDeviceCount.current === null) {
      lastDeviceCount.current = deviceCount;
      if (deviceCount > 0) {
        // 窗口关着时配上的设备、或升级前的老设备，首次读到就说明这台已经配过对。
        markOnboardingDone();
        setOnboardingDone(true);
      }
      return;
    }
    const previous = lastDeviceCount.current;
    if (deviceCount !== previous) {
      // connectedToApp 是后端按当前设备数现算的，设备增减后重取 Agent 列表才会跟着变。
      void refreshAgents();
    }
    if (deviceCount > previous) {
      toast.add({ title: '设备已配对', description: `新增 ${deviceCount - previous} 台设备` });
      // 配对成功即算看过引导（吊销回 0 台也不该再弹首装引导），同时清掉已一次性失效的旧码。
      markOnboardingDone();
      setOnboardingDone(true);
      resetPairing();
    }
    lastDeviceCount.current = deviceCount;
  }, [deviceCount, pairingData, toast, resetPairing, refreshAgents]);

  // 日常形态里已经出过码时自动展开「添加设备」，让刚配对成功的用户看到继续再配的提示。
  useEffect(() => {
    if (!firstRun && pairingQr.qr) setAddPhoneOpen(true);
  }, [firstRun, pairingQr.qr]);

  // 提示会在激活 Codex / Cursor 桌面端之后才出现，不能只在挂载时读一次；轮询时保留上一条，
  // 读失败不把已经显示的提示抹掉。
  const refreshNotice = useCallback(async () => {
    try {
      const body = await api.get<{ notice?: HostNotice | null }>(endpoints.hostNotice);
      setNotice(body.notice ?? null);
    } catch {
      /* 读不到就等下一拍，保留上一条提示 */
    }
  }, []);

  useEffect(() => {
    void refreshNotice();
    const tick = () => {
      if (document.visibilityState === 'visible') void refreshNotice();
    };
    const timer = window.setInterval(tick, 10_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [refreshNotice]);

  // 二维码出来说明 Agent 刚被激活，适配器可能正好登记了新的设备提示，立即补读一次。
  useEffect(() => {
    if (pairingQr.qr) void refreshNotice();
  }, [pairingQr.qr, refreshNotice]);

  async function handleScan() {
    setScanning(true);
    try {
      const result = await scan();
      if (!result.ok) {
        toast.add({ title: '扫描失败', description: result.error || '请稍后重试', priority: 'high' });
        return;
      }
      const rows = result.data?.presets ?? result.data?.agents ?? [];
      const count = pairableOf(rows).length;
      toast.add({
        title: '扫描完成',
        description: result.warning
          ? `本机找到 ${count} 个可用的 Agent；ACP 注册表暂时读不到，沿用上次结果`
          : `本机找到 ${count} 个可用的 Agent`,
      });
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

  function pairWith(preset: PresetRow) {
    if (!pairableIds.has(preset.id)) return;
    setHeroAgentId(preset.id);
    setAddPhoneOpen(true);
    void startPairing(preset.id);
    // 日常形态里的配对卡在折叠区，等展开后的节点挂上再滚过去。
    window.setTimeout(() => {
      document.getElementById('pairing-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 0);
  }

  function changeAgent(id: string) {
    setHeroAgentId(id);
    resetPairing();
  }

  function startSelected() {
    const agent = pairableAgents.find((item) => item.id === heroAgentId) ?? pairableAgents[0] ?? null;
    if (agent) void startPairing(agent.id);
  }

  const needle = query.trim().toLowerCase();
  const filteredPresets = useMemo(() => presets.filter((preset) => {
    if (installedOnly && preset.installed === false) return false;
    if (!needle) return true;
    return [preset.name, preset.id, preset.command, preset.description, preset.version]
      .some((value) => String(value || '').toLowerCase().includes(needle));
  }), [installedOnly, needle, presets]);

  const pairingCardProps = {
    agents: pairableAgents,
    agentId: heroAgentId,
    onAgentChange: changeAgent,
    qr: pairingQr.qr,
    busy: pairingQr.busy,
    error: pairingQr.error,
    pairedCount: deviceCount,
    scanning,
    onStart: startSelected,
    onRefresh: () => void pairingQr.refresh(),
    onScan: () => void handleScan(),
  };

  // 原生菜单「高级设置…」在引导页也要能用：先退出引导（本会话不写已看过标记），
  // 控制在控制台挂载后按 #settings 自己展开。
  useEffect(() => {
    const openSettings = () => {
      if (reviewOnboarding) {
        clearReviewQuery();
        setReviewOnboarding(false);
        setOnboardingDone(true);
        return;
      }
      if (!onboardingDone && deviceCount === 0) setOnboardingDone(true);
    };
    window.addEventListener('dsh-open-settings', openSettings);
    return () => window.removeEventListener('dsh-open-settings', openSettings);
  }, [reviewOnboarding, onboardingDone, deviceCount]);

  // 首读回来之前别先把控制台画出来，避免首装用户看到一闪而过的空配对页。
  if (!pairingData && pairing.status.loading) {
    return <div className="py-12 text-center text-sm text-muted-foreground">正在读取配对状态…</div>;
  }

  // 还没配过手机、也没点过跳过时，整页走首次引导；配对或跳过后这同一个页面就是控制台。
  if (pairingData && (reviewOnboarding || (!onboardingDone && deviceCount === 0))) {
    return (
      <OnboardingPage
        agents={pairableAgents}
        agentId={heroAgentId}
        onAgentChange={changeAgent}
        qr={pairingQr.qr}
        busy={pairingQr.busy}
        error={pairingQr.error}
        scanning={scanning}
        review={reviewOnboarding}
        onScan={() => void handleScan()}
        onStart={startSelected}
        onRefresh={() => void pairingQr.refresh()}
        onReload={() => void pairingQr.reload()}
        onDone={() => {
          if (reviewOnboarding) clearReviewQuery();
          else markOnboardingDone();
          setOnboardingDone(true);
          setReviewOnboarding(false);
        }}
      />
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <AppHeader />

      {pairing.status.error && !pairingData ? (
        <Section title="配对状态读取失败">
          <EmptyState
            title="读取设备列表失败"
            error={pairing.status.error}
            action={<Button variant="soft" size="sm" onClick={() => void refreshPairing()}>重试</Button>}
          />
        </Section>
      ) : null}

      {notice ? <HostNoticeCard notice={notice} busy={noticeBusy} onAction={handleNoticeAction} /> : null}

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        {firstRun ? (
          <div id="pairing-card" className="min-w-0 scroll-mt-4">
            <PairingCard {...pairingCardProps} />
          </div>
        ) : (
          <div className="min-w-0">
            <AuthorizedDevicesSection pairing={pairing} devices={devices} />
          </div>
        )}

        <div className="min-w-0">
          <VersionCard />
        </div>
      </div>

      {firstRun ? null : (
        <AddPhoneCard open={addPhoneOpen} onOpenChange={setAddPhoneOpen}>
          <div id="pairing-card" className="min-w-0 scroll-mt-4">
            <PairingCard {...pairingCardProps} embedded />
          </div>
        </AddPhoneCard>
      )}

      <Section
        title="Agent 列表"
        actions={
          <Button variant="ghost" size="sm" disabled={scanning} onClick={() => void handleScan()}>
            {scanning ? '扫描中…' : '扫描 Agent'}
          </Button>
        }
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索 Agent 名称、命令或版本"
            aria-label="搜索 Agent"
            className="h-9 min-w-[12rem] flex-1 rounded-md border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          />
          <Button
            variant={installedOnly ? 'soft' : 'ghost'}
            size="sm"
            aria-pressed={installedOnly}
            onClick={() => setInstalledOnly((value) => !value)}
          >
            {installedOnly ? '显示全部' : '只看已安装'}
          </Button>
          <span className="ms-auto text-xs text-muted-foreground">
            {filteredPresets.length} / {presets.length}
          </span>
        </div>

        {list.loading ? (
          <p className="py-8 text-center text-sm text-muted-foreground">正在读取 Agent 预设…</p>
        ) : list.error ? (
          <EmptyState
            title="预设读取失败"
            error={list.error}
            action={<Button variant="soft" size="sm" onClick={() => void list.refresh()}>重试</Button>}
          />
        ) : presets.length === 0 ? (
          <EmptyState
            title="本机还没有可用的 Agent"
            error="先扫描本机已安装的 Agent，或在本机装一个再回来。"
            action={
              <Button variant="soft" size="sm" disabled={scanning} onClick={() => void handleScan()}>
                {scanning ? '扫描中…' : '扫描 Agent'}
              </Button>
            }
          />
        ) : filteredPresets.length === 0 ? (
          <EmptyState
            title="没有匹配的 Agent"
            action={
              <Button
                variant="soft"
                size="sm"
                onClick={() => { setQuery(''); setInstalledOnly(false); }}
              >
                清除筛选
              </Button>
            }
          />
        ) : (
          <div className="divide-y divide-border border-t border-border">
            {filteredPresets.map((preset) => {
              const pairable = pairableIds.has(preset.id);
              return (
                <AgentRow
                  key={preset.id}
                  preset={preset}
                  onPair={() => pairWith(preset)}
                  onRemove={handleRemove}
                  pairDisabled={!pairable}
                  pairTitle={pairable ? undefined : pairHint(preset) ?? '同一命令已经有一个可配对的 Agent，用那一条配对'}
                />
              );
            })}
          </div>
        )}
      </Section>

      {/* 自启与配对无关；0 台设备时也要能先设好，不能等配完才露出来。 */}
      <StartupCard />

      <SettingsSection />
    </div>
  );
}
