// 2026-12-26：引导页收口：去掉四步进度条与冗余提示，措辞统一为「设备」；「跳过引导」靠左，「下一步」靠右。
// 2026-12-26：引导页按窗口高度铺满，Agent 列表在卡片内自适应滚动，底部按钮始终可见。
// 2026-12-26：步骤标题移到页头作为步骤描述，去掉外层卡片与选 Agent 的冗余说明。
// 2026-12-26：第一页居中重组并去掉外层框；切到后续步骤时页头带位移缩放到左上角。
// 2026-12-26：第一页改用官网同款三端下载入口（真品牌标、无冗余说明），logo 与欢迎语居中。
// 2026-12-26：按审计收口配网与配对：稳定轮询、跨地区就绪、失败可见、预览模式不出真码。
// 2026-12-26：轮询失败保留上一份线路读数、能出码与否以宿主 enabled 为准、票面轮换自动重取；
// 去掉永远进不去的「手机已连接」成功页。
// 2026-12-26：桌面端首次使用的整页引导：下载 App → 选 Agent → 确认网络 → 扫码连接。
// 一次只讲一步，手机接上之后就回控制台；不想看的人底部可以直接跳过。
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@appica/ui-react/button';
import { Spinner } from '@appica/ui-react/spinner';
import { AgentAvatar } from './AgentAvatar';
import { EmptyState } from './EmptyState';
import type { PresetRow } from '../hooks/useAgents';
import type { PairingQr } from '../hooks/usePairingQr';
import { apiGet, type StatusView } from '../panel/lib/api';
import { defaultRegionOf, type NetworkProvider, type NetworkRegion } from '../panel/lib/network-region';
import { lanRouteUsable, onboardingProvidersOf, regionHasReadyRoute } from '../panel/lib/onboarding-providers';
import { PROVIDER_LOOK } from '../panel/components/ProviderLook';
import { DownloadPlatformLinks } from '../panel/components/DownloadAppButton';
import { t } from '../panel/lib/i18n';
import logo from '../panel/assets/ai-hub-logo.png';
import logoDark from '../panel/assets/ai-hub-logo-dark.png';

const STEP_TITLES = [
  '先在手机上装一个 App',
  '选一台要在手机上用的 Agent',
  '手机怎么连到这台设备',
  '用手机扫这张码',
] as const;

type OnboardingPageProps = {
  agents: PresetRow[];
  agentId: string;
  onAgentChange: (id: string) => void;
  qr: PairingQr | null;
  busy: boolean;
  error: string;
  scanning: boolean;
  review?: boolean;
  onScan: () => void;
  onStart: () => void;
  onRefresh: () => void;
  onReload: () => void;
  onDone: () => void;
};

export function OnboardingPage({
  agents,
  agentId,
  onAgentChange,
  qr,
  busy,
  error,
  scanning,
  review = false,
  onScan,
  onStart,
  onRefresh,
  onReload,
  onDone,
}: OnboardingPageProps) {
  const [step, setStep] = useState(0);
  const [status, setStatus] = useState<StatusView | null>(null);
  const [statusError, setStatusError] = useState('');
  const [region, setRegion] = useState<NetworkRegion | null>(null);
  const [providerOpen, setProviderOpen] = useState<NetworkProvider | null>(null);
  const started = useRef(false);
  const statusSeq = useRef(0);
  const statusInflight = useRef(0);
  const reloadedFor = useRef('');
  const selected = agents.find((agent) => agent.id === agentId) ?? agents[0] ?? null;
  const regionValue = region ?? defaultRegionOf('zh-Hans');
  const providers = onboardingProvidersOf(regionValue);
  const lanReady = status?.enabled !== false && lanRouteUsable(status) && status?.lan?.state === 'listening';
  const providerReady = status !== null
    && (regionHasReadyRoute('cn', { status }) || regionHasReadyRoute('global', { status }));
  const frpReady = status?.frp?.running === true && Boolean(status.frp?.remoteAddress);
  /**
   * 宿主只在远程控制开启时才会出码，具体走中转 / 局域网 / 服务商 / FRP 由
   * `/api/relay/pairing` 自己挑；这里不再另写一份「有没有地址」的判断，免得把可用的中转挡在门外。
   */
  const routeReady = status?.enabled === true;
  // 插件宿主还在装载时 /api/relay/* 会先落成核心的 not found；别把英文原文直接显示出来。
  const statusErrorText = statusError === 'not found' ? '本机插件服务还没就绪，请稍后重试' : statusError;
  const ActivePage = providers.find((entry) => entry.provider === providerOpen && entry.Page)?.Page ?? null;

  const loadStatus = useCallback(async (force = false) => {
    // 自动轮询不叠加；手动点「重试」时允许另发一拍，旧请求的结果按 seq 丢掉。
    if (statusInflight.current > 0 && !force) return;
    statusInflight.current += 1;
    const seq = ++statusSeq.current;
    try {
      const next = await apiGet<StatusView>('/api/relay/status');
      if (seq !== statusSeq.current) return;
      setStatus(next);
      setStatusError('');
    } catch (cause) {
      if (seq !== statusSeq.current) return;
      // 一次轮询失败不扔掉上一份读数：二维码和正在填写的服务商页面都不该被一次抖动打断。
      setStatusError(cause instanceof Error && cause.message ? cause.message : '读不到本机状态');
    } finally {
      statusInflight.current = Math.max(0, statusInflight.current - 1);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadStatus();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [loadStatus]);

  // 走到扫码这一步就把二维码取出来；从后面退回来重选 Agent 之后再进来会重新取。
  useEffect(() => {
    if (step !== 3) {
      started.current = false;
      reloadedFor.current = '';
      return;
    }
    if (review || !routeReady || qr || busy || !selected || started.current) return;
    started.current = true;
    onStart();
  }, [step, routeReady, qr, busy, selected, review, onStart]);

  // 宿主配对成功或换身份会换 pairingCode；票面与状态对不上时只重取码，不重新启动 Agent。
  useEffect(() => {
    if (step !== 3 || review || !qr || !status?.pairingCode) return;
    if (qr.code === status.pairingCode || reloadedFor.current === status.pairingCode) return;
    if (busy) return;
    reloadedFor.current = status.pairingCode;
    onReload();
  }, [step, review, qr, status?.pairingCode, onReload, busy]);

  const hero = step === 0;

  return (
    <div className={`relative mx-auto flex h-full w-full max-w-3xl flex-col gap-5 py-2 ${hero ? '' : 'pt-16'}`}>
      <header
        className={`absolute z-10 flex transition-all duration-500 ease-out motion-reduce:transition-none ${
          hero
            ? 'left-1/2 top-[34%] -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-4 text-center'
            : 'left-0 top-0 translate-x-0 translate-y-0 flex-row items-center gap-3 text-left'
        }`}
      >
        <div
          className={`relative flex shrink-0 items-center justify-center transition-all duration-500 ease-out motion-reduce:transition-none ${
            hero ? 'size-20 rounded-2xl border border-border bg-card shadow-sm' : 'size-10 rounded-lg'
          }`}
        >
          <img src={logo} alt="" className={`${hero ? 'size-14' : 'size-10'} rounded-lg dark:hidden`} />
          <img src={logoDark} alt="" className={`hidden ${hero ? 'size-14' : 'size-10'} rounded-lg dark:block`} />
        </div>
        <div className="min-w-0">
          <h1 className={`truncate font-semibold text-foreground ${hero ? 'text-xl' : 'text-lg'}`}>欢迎使用 AI-HUB Server</h1>
          <p
            className={`truncate text-xs text-muted-foreground transition-opacity duration-500 motion-reduce:transition-none ${
              hero ? 'opacity-0' : 'opacity-100'
            }`}
          >
            {STEP_TITLES[step]}
          </p>
        </div>
      </header>

        {step === 0 ? (
          <div className="hvscroll flex min-h-0 flex-1 flex-col">
            <div className="mx-auto mt-[46dvh] flex w-full flex-col items-center gap-6 pb-8">
              <DownloadPlatformLinks />
              <p className="w-full text-center text-sm leading-6 text-muted-foreground">
                下载APP，准备连上这台设备
              </p>
            </div>
          </div>
        ) : step === 1 ? (
          <div className="flex min-h-0 flex-1 flex-col gap-4">
            {agents.length === 0 ? (
              <EmptyState
                title="本机还没有可配对的 Agent"
                error="先扫描本机已安装的 Agent，或先在本机装一个再回来。"
                action={
                  <Button variant="soft" size="sm" disabled={scanning} onClick={onScan}>
                    {scanning ? '扫描中…' : '扫描 Agent'}
                  </Button>
                }
              />
            ) : (
              <div className="hvscroll m-auto grid max-h-full w-full max-w-3xl grid-cols-2 content-start gap-3 pe-1 sm:grid-cols-3 lg:grid-cols-4">
                {agents.map((agent) => {
                  const active = selected ? agent.id === selected.id : false;
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onAgentChange(agent.id)}
                      className={`flex aspect-square min-w-0 flex-col items-center justify-center gap-3 rounded-xl border p-4 text-center transition-colors ${
                        active ? 'border-primary bg-primary-soft' : 'border-border bg-card hover:bg-background-muted'
                      }`}
                    >
                      <span className="flex size-16 items-center justify-center rounded-xl bg-white shadow-sm">
                        <AgentAvatar seed={agent.id} name={agent.name} icon={agent.icon} plain className="size-11" />
                      </span>
                      <span className="w-full truncate text-sm font-medium text-foreground">{agent.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : step === 2 ? (
          <div className="hvscroll m-auto flex max-h-full w-full max-w-2xl flex-col items-center gap-5">
            <div className="text-center text-sm leading-6 text-muted-foreground">
              <p>如果你对网络不熟悉，建议你在这一步配置好外部网络</p>
              <p>以便于在外也可以通过网络访问设备</p>
            </div>
            <div className="flex w-full flex-col gap-4 rounded-xl border border-border bg-card p-6 shadow-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-foreground">外网线路</span>
                <div className="ml-auto inline-flex rounded-md border border-border p-0.5">
                  {(['cn', 'global'] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={regionValue === value}
                      onClick={() => { setRegion(value); setProviderOpen(null); }}
                      className={`rounded px-2.5 py-1 text-xs transition-colors ${regionValue === value ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                    >
                      {value === 'cn' ? '国内' : '国际'}
                    </button>
                  ))}
                </div>
              </div>
              {ActivePage && status && !review ? (
                <ActivePage
                  open
                  onOpenChange={(next) => { if (!next) setProviderOpen(null); }}
                  status={status}
                  onChanged={() => void loadStatus()}
                />
              ) : (
                <div className="flex flex-col gap-2">
                  {providers.map((entry) => {
                    const look = PROVIDER_LOOK[entry.provider];
                    const ready = status !== null && entry.ready({ status });
                    const Quick = entry.Quick;
                    return (
                      <div
                        key={entry.provider}
                        className={`flex min-h-14 flex-wrap items-center gap-2 rounded-lg border border-border px-4 py-3 ${entry.primary ? 'bg-primary-soft' : ''}`}
                      >
                        <span className="flex size-6 items-center justify-center">{look.icon}</span>
                        <span className="text-sm font-medium text-foreground">{t(look.name)}</span>
                        {entry.primary ? (
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">推荐</span>
                        ) : null}
                        <span className={`ml-auto text-xs ${ready ? 'text-success' : 'text-muted-foreground'}`}>
                          {ready ? '已就绪' : status ? '未配置' : '正在读取…'}
                        </span>
                        {ready ? null : Quick ? (
                          <Quick disabled={!status || review} onChanged={() => void loadStatus()} />
                        ) : (
                          <Button
                            variant={entry.primary ? 'primary' : 'outline'}
                            size="sm"
                            disabled={!status || review}
                            onClick={() => setProviderOpen(entry.provider)}
                          >
                            去配置
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            {statusError ? (
              <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-error">
                <span>读取状态失败：{statusErrorText}</span>
                <Button variant="ghost" size="sm" onClick={() => void loadStatus(true)}>重试</Button>
              </div>
            ) : null}
            {!statusError && status && status.enabled === false ? (
              <p className="text-center text-xs text-muted-foreground">
                远程控制当前关闭，配对码无法生成；跳过引导后在「网络配置」里开启。
              </p>
            ) : null}
            {review ? (
              <p className="text-center text-xs text-muted-foreground">
                预览模式只展示流程，不会执行配网、登录或配对动作。
              </p>
            ) : null}
          </div>
        ) : (
          <div className="hvscroll flex min-h-0 flex-1 flex-col gap-4">
            <p className="text-sm leading-6 text-muted-foreground">
              手机上打开 AI-HUB App 扫码，配对时会在这台设备上启动 {selected ? selected.name : '选中的 Agent'}。
            </p>
            {!status && statusError ? (
              <div className="flex min-h-[180px] flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                <p className="text-error">读取状态失败：{statusErrorText}</p>
                <Button variant="soft" size="sm" onClick={() => void loadStatus(true)}>重试</Button>
              </div>
            ) : !status ? (
              <div className="flex min-h-[180px] flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                <Spinner />
                正在读取线路状态…
              </div>
            ) : !routeReady ? (
              <div className="flex min-h-[180px] flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border p-6 text-center">
                <p className="text-sm font-medium text-foreground">远程控制当前关闭</p>
                <p className="text-xs leading-5 text-muted-foreground">跳过引导后在「网络配置」里开启远程控制，再回来生成二维码。</p>
                <Button variant="soft" size="sm" onClick={() => setStep(2)}>回到上一步</Button>
              </div>
            ) : (
            <div className="flex min-h-[260px] flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-background-muted/40 p-5">
              {qr ? (
                <>
                  <div className="rounded-lg bg-white p-3">
                    <img
                      src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(qr.svg)}`}
                      alt="配对二维码"
                      width={220}
                      height={220}
                    />
                  </div>
                  <p className="text-center text-xs text-muted-foreground">扫完码后手机上就会连上，这边会自动回到控制台</p>
                  {lanReady && !providerReady && !frpReady ? (
                    <p className="text-center text-xs text-muted-foreground">当前只有局域网线路，手机需连同一 Wi-Fi；要外网请回上一步配置。</p>
                  ) : null}
                </>
              ) : busy ? (
                <div className="flex flex-col items-center gap-2 text-sm text-muted-foreground">
                  <Spinner />
                  正在启动 Agent 并生成二维码…
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2 text-sm text-muted-foreground">
                  {review ? (
                    <p>预览模式不生成真实配对码</p>
                  ) : (
                    <>
                      <p>二维码还没生成</p>
                      <Button variant="soft" size="sm" onClick={onStart}>生成二维码</Button>
                    </>
                  )}
                </div>
              )}
            </div>
            )}
            {status && statusError ? (
              <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-error">
                <span>读取状态失败：{statusErrorText}（当前显示的是最后一次成功读数）</span>
                <Button variant="ghost" size="sm" onClick={() => void loadStatus(true)}>重试</Button>
              </div>
            ) : null}
            {error ? <p className="text-xs text-error">{error}</p> : null}
            {qr && !review ? (
              <div className="flex justify-end">
                <Button variant="ghost" size="sm" onClick={onRefresh} disabled={busy}>换一张二维码</Button>
              </div>
            ) : null}
          </div>
        )}

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <Button className="rounded-full" onClick={onDone}>跳过引导</Button>
        <div className="flex items-center gap-2">
          {step > 0 ? (
            <Button variant="soft" className="rounded-full" onClick={() => setStep(step - 1)}>上一步</Button>
          ) : null}
          {step < 3 ? (
            <Button
              className="rounded-full"
              onClick={() => setStep(step + 1)}
              disabled={step === 1 && agents.length === 0}
            >
              下一步
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
