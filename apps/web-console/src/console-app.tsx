'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Activity, ArrowDownLeft, ArrowUpRight, Clipboard, FolderInput, Grid2X2, KeyRound, ListChecks,
  LogOut, Monitor, Signal, Smartphone, TriangleAlert, Workflow,
} from 'lucide-react';
import type { DeviceDescriptor, TakeoverLease } from '@omni-hub/shared-types';
import { DeviceScreen } from './device-screen';
import { Dialog } from './dialog';
import type { ConsoleLease } from './console-state';
import { kindLabels, listCompanionCandidates, needsAttention, sortDevices, stateLabels } from './console-state';
import { useHub, type HubClient } from './hub-client';
import { ClipboardDialog, Notice, Settings } from './policies';

const navigation = [
  { id: 'devices', label: '设备矩阵', Icon: Grid2X2 },
  { id: 'policies', label: '白名单与凭据', Icon: KeyRound },
  { id: 'audit', label: '审计记录', Icon: ListChecks },
] as const;
const connectionLabels = {
  'signed-out': '尚未连接',
  connecting: '连接中',
  connected: 'Hub 已连接',
  retrying: '正在重新连接',
};
const leaseMs = 30_000;
type Tab = typeof navigation[number]['id'];
type Filter = 'all' | 'attention' | 'browser' | 'mobile';
const filters: Array<{ id: Filter; label: string }> = [
  { id: 'all', label: '全部设备' }, { id: 'attention', label: '需要处理' },
  { id: 'browser', label: '浏览器' }, { id: 'mobile', label: '真机' },
];

export function ConsoleApp() {
  const hub = useHub();
  const [tab, setTab] = useState<Tab>('devices');
  const [filter, setFilter] = useState<Filter>('all');
  const [selection, setSelection] = useState<string>();
  const selectedRef = useRef<string | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [detailError, setDetailError] = useState('');
  const { api, onLease } = hub;
  const selected = hub.devices.find((device) => device.deviceId === selection);
  const selectedLease = selected ? hub.leases[selected.deviceId] : undefined;
  const connected = hub.connection === 'connected';
  const signedOut = hub.connection === 'signed-out' || hub.connection === 'connecting';

  useEffect(() => {
    if (!selectedLease?.ready || !connected) return;
    const lease = selectedLease.lease;
    const timer = setInterval(() => {
      void api<{ lease: TakeoverLease }>(leasePath(lease.deviceId, '/renew'), 'POST', { leaseId: lease.leaseId, ttlMs: leaseMs })
        .then(({ lease: renewed }) => onLease({ type: 'granted', lease: renewed }))
        .catch(() => setDetailError('租约未能续期。请在到期后重新申请。'));
    }, 12_000);
    return () => clearInterval(timer);
  }, [api, onLease, connected, selectedLease]);

  function select(deviceId?: string) {
    selectedRef.current = deviceId;
    setSelection(deviceId);
    setDetailError('');
  }

  async function acquire(device: DeviceDescriptor) {
    if (!connected || pending || hub.leases[device.deviceId] ||
        device.state === 'OFFLINE' || device.state === 'PREVIEW_ONLY' || device.state === 'AUTOFILL_IN_FLIGHT') return;
    setPending(true);
    setDetailError('');
    try {
      const { lease } = await api<{ lease: TakeoverLease }>(leasePath(device.deviceId), 'POST', {
        reason: device.state === 'CIRCUIT_BROKEN' ? 'circuit_breaker'
          : device.state === 'NEED_HUMAN_TAKEOVER' ? 'auth_prompt' : 'manual',
        ttlMs: leaseMs,
      });
      if (selectedRef.current !== device.deviceId) {
        await api(leasePath(device.deviceId, '/release'), 'POST', { leaseId: lease.leaseId });
        return;
      }
      onLease({ type: 'granted', lease });
    } catch {
      if (selectedRef.current === device.deviceId) setDetailError('暂时无法取得接管租约。');
    } finally {
      setPending(false);
    }
  }

  async function closeTakeover(resumeAgent = false) {
    if (!selected) return;
    if (selectedLease) {
      try {
        await api(leasePath(selected.deviceId, '/release'), 'POST', { leaseId: selectedLease.lease.leaseId, resumeAgent });
        onLease({ type: 'ended', deviceId: selected.deviceId, leaseId: selectedLease.lease.leaseId });
      } catch {
        if (resumeAgent) {
          setDetailError('未能交还控制权。请确认租约状态后重试。');
          return;
        }
      }
    }
    select();
  }

  function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    hub.signIn(String(data.get('token')));
    event.currentTarget.reset();
  }

  const sorted = sortDevices(hub.devices);
  const visible = sorted.filter((device) => filter === 'all' || (filter === 'attention' && needsAttention(device.state)) ||
    (filter === 'browser' && device.kind === 'cloud-browser') || (filter === 'mobile' && device.kind !== 'cloud-browser'));
  const alerts = sorted.filter((device) => needsAttention(device.state)).length;
  const totals = [
    { label: '在线设备', value: sorted.filter((device) => device.state !== 'OFFLINE').length, Icon: Signal, tone: 'online' },
    { label: '需要处理', value: alerts, Icon: TriangleAlert, tone: 'attention' },
    { label: '人工接管', value: sorted.filter((device) => device.state === 'HUMAN_TAKEOVER').length, Icon: Activity, tone: 'control' },
  ];

  return <div className="shell">
    <aside className="rail">
      <div className="brand">
        <div className="brand__mark"><Workflow size={23} aria-hidden /></div>
        <div><strong>OmniTakeover</strong><span>Hub 操作台</span></div>
      </div>
      <nav aria-label="操作台">
        {navigation.map(({ id, label, Icon }) => <button key={id} type="button"
          className={tab === id ? 'nav-item nav-item--active' : 'nav-item'}
          aria-current={tab === id ? 'page' : undefined} disabled={signedOut && id !== 'devices'}
          onClick={() => setTab(id)}>
          <Icon size={18} aria-hidden /><span>{label}</span>
          {id === 'devices' && alerts > 0 && <span className="nav-count" aria-label={`${alerts} 台设备需要处理`}>{alerts}</span>}
        </button>)}
      </nav>
      <div className="rail__foot">
        <div className={`connection connection--${hub.connection}`} role="status">
          <span className="dot" />{connectionLabels[hub.connection]}
        </div>
        {!signedOut && <button type="button" className="nav-item nav-sign-out" onClick={() => {
          void Promise.allSettled(Object.values(hub.leases).map(({ lease }) =>
            api(leasePath(lease.deviceId, '/release'), 'POST', { leaseId: lease.leaseId }),
          )).then(() => {
            hub.signOut();
            select();
            setTab('devices');
          });
        }}><LogOut size={17} aria-hidden /><span>断开连接</span></button>}
      </div>
    </aside>
    <main className="main">
      {signedOut ? <div className="page-heading"><div><h1>设备矩阵</h1><p>连接 Hub，查看受控浏览器和真机。</p></div></div> : null}
      {signedOut && <section className="sign-in" aria-labelledby="sign-in-title">
        <div className="sign-in__icon"><KeyRound size={22} aria-hidden /></div>
        <h2 id="sign-in-title">连接操作台</h2>
        <form onSubmit={signIn} className="stack">
          <label>操作员令牌<input name="token" type="password" required autoComplete="off" spellCheck={false} /></label>
          <Notice info="" error={hub.signInError} />
          <button className="button button--primary" disabled={hub.connection === 'connecting'}>
            {hub.connection === 'connecting' ? '正在连接' : '连接 Hub'}<ArrowUpRight size={17} aria-hidden />
          </button>
        </form>
      </section>}
      {!signedOut && (tab === 'devices' ? <>
        <div className="page-heading"><div><h1>设备矩阵</h1><p>查看受控设备的实时画面，优先处理异常会话。</p></div></div>
        <div className="overview" aria-label="设备状态总览">
          {totals.map(({ label, value, Icon, tone }) => <div key={label} className="metric">
            <span className={`metric-icon metric-icon--${tone}`}><Icon size={20} aria-hidden /></span>
            <div><span>{label}</span><strong className="mono">{value}</strong></div>
          </div>)}
        </div>
        <div className="section-bar matrix-bar">
          <h2>监控墙</h2>
          <div className="filter" aria-label="筛选设备">
            {filters.map(({ id, label }) => <button key={id} type="button" aria-pressed={filter === id}
              onClick={() => setFilter(id)}>{label}</button>)}
          </div>
        </div>
        <div className="matrix">
          {visible.map((device) => <DeviceTile key={device.deviceId} device={device} hub={hub} onOpen={() => {
            select(device.deviceId);
            void acquire(device);
          }} />)}
        </div>
        {!visible.length && <section className="empty">
          <Monitor size={28} aria-hidden />
          <h3>{sorted.length ? '没有符合筛选条件的设备' : '尚未接入设备'}</h3>
          <p>{sorted.length ? '切换筛选条件可查看其他设备。' : '受控设备与 Hub 建立连接后会显示在这里。'}</p>
        </section>}
      </> : <Settings key={tab} hub={hub} page={tab} />)}
    </main>
    {!signedOut && selected && (selected.state === 'PREVIEW_ONLY' ? (
      <Dialog title={selected.name} onClose={() => select()} wide>
        <div className="dialog__content takeover">
          <div className="section-bar takeover__bar"><Badge state={selected.state} /></div>
          <DeviceScreen device={selected} frames={hub.frames} />
        </div>
      </Dialog>
    ) : <Takeover
      hub={hub} device={selected} lease={selectedLease} pending={pending} error={detailError}
      onAcquire={() => void acquire(selected)} onClose={() => void closeTakeover()}
      onHandback={() => void closeTakeover(true)}
      onSwitchDevice={(targetDevice) => {
        select(targetDevice.deviceId);
        void acquire(targetDevice);
      }}
    />)}
  </div>;
}

function DeviceTile({ device, hub, onOpen }: { device: DeviceDescriptor; hub: HubClient; onOpen: () => void }) {
  const Icon = device.kind === 'cloud-browser' ? Monitor : Smartphone;
  return <article className={`tile ${needsAttention(device.state) ? 'tile--attention' : ''}`}>
    <div className="tile__title">
      <div className="tile__identity"><Icon size={18} aria-hidden /><div><h3>{device.name}</h3><p>{kindLabels[device.kind]}</p></div></div>
      <Badge state={device.state} />
    </div>
    <DeviceScreen device={device} frames={hub.frames} />
    <div className="tile__footer">
      <span className="mono" title={device.currentContext?.targetIdentifier ?? device.deviceId}>
        {device.currentContext?.targetIdentifier ?? device.deviceId}
      </span>
      <button type="button" onClick={onOpen} aria-label={`打开 ${device.name}`}>
        {device.state === 'OFFLINE' || device.state === 'PREVIEW_ONLY' ? '查看' : '接管'}<ArrowUpRight size={16} aria-hidden />
      </button>
    </div>
  </article>;
}

function Badge({ state }: { state: DeviceDescriptor['state'] }) {
  return <span className={`badge badge--${state.toLowerCase()}`}><span className="dot" />{stateLabels[state]}</span>;
}

function Takeover({ device, hub, lease, pending, error, onClose, onAcquire, onHandback, onSwitchDevice }: {
  device: DeviceDescriptor;
  hub: HubClient;
  lease?: ConsoleLease;
  pending: boolean;
  error: string;
  onClose: () => void;
  onAcquire: () => void;
  onHandback: () => void;
  onSwitchDevice: (target: DeviceDescriptor) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState('');
  const [clipboard, setClipboard] = useState(false);
  const [companionId, setCompanionId] = useState('');
  const companions = listCompanionCandidates(hub.devices, device.deviceId);
  const companion = companions.find((item) => item.deviceId === companionId);
  const canControl = Boolean(lease?.ready && hub.connection === 'connected' && Date.parse(lease.lease.expiresAt) > Date.now());
  const trip = hub.interventions.find((event) =>
    event.deviceId === device.deviceId && event.reason === 'circuit_breaker_tripped' && !event.resolvedAt);
  const target = trip?.targetIdentifier ?? device.currentContext?.targetIdentifier;
  const canFill = canControl && device.kind === 'cloud-browser' && Boolean(device.currentContext?.detectedAuthFields?.length);
  async function action(work: () => Promise<string>) {
    setBusy(true);
    setFailure('');
    setMessage('');
    try { setMessage(await work()); }
    catch { setFailure('操作未完成。请核对设备状态、策略或 Hub 本地确认。'); }
    finally { setBusy(false); }
  }
  const primaryScreen = <DeviceScreen device={device} frames={hub.frames} input={canControl && !busy && lease ? (event) => {
    hub.send({ type: 'HUMAN_INPUT_EVENT', deviceId: device.deviceId, leaseId: lease.lease.leaseId, event });
  } : undefined} />;

  return <Dialog title={device.name} onClose={onClose} wide split={Boolean(companion)}>
    <div className="dialog__content takeover">
      <div className="section-bar takeover__bar">
        <div className="actions"><Badge state={device.state} /><span className="mono">{device.currentContext?.targetIdentifier ?? device.deviceId}</span></div>
        <div className="actions">
          {companions.length > 0 && <label className="companion-select">
            <span>同屏伴随</span>
            <select aria-label="选择同屏伴随设备" value={companion?.deviceId ?? ''} onChange={(event) => setCompanionId(event.target.value)}>
              <option value="">单画面</option>
              {companions.map((item) => <option key={item.deviceId} value={item.deviceId}>
                {item.name} ({kindLabels[item.kind]})
              </option>)}
            </select>
          </label>}
          <span role="status" className="takeover__mode">{canControl ? '控制权已确认'
            : lease || pending ? '等待设备暂停确认' : '仅查看'}</span>
        </div>
      </div>
      {companion ? <div className="takeover__split">
        {primaryScreen}
        <aside className="companion-pane" aria-label={`伴随画面 ${companion.name}`}>
          <div className="section-bar">
            <div className="actions"><strong>{companion.name}</strong><Badge state={companion.state} /></div>
            {companion.state !== 'PREVIEW_ONLY' && <button type="button" className="button button--small" onClick={() => onSwitchDevice(companion)}>
              切换接管
            </button>}
          </div>
          <DeviceScreen device={companion} frames={hub.frames} />
        </aside>
      </div> : primaryScreen}
      <Notice info={message} error={error || failure} />
      <div className="actions takeover__actions">
        {!lease && <button className="button button--primary" onClick={onAcquire}
          disabled={pending || hub.connection !== 'connected' || device.state === 'OFFLINE' || device.state === 'AUTOFILL_IN_FLIGHT'}>
          申请接管
        </button>}
        <button type="button" className="button" disabled={!canFill || busy} onClick={() => void action(async () => {
          await hub.api(`/api/devices/${encodeURIComponent(device.deviceId)}/autofill`, 'POST', { leaseId: lease?.lease.leaseId });
          return '受控填密请求已处理。';
        })}><KeyRound size={16} aria-hidden />受控填密</button>
        <button type="button" className="button" disabled={busy} onClick={() => void action(async () => {
          const { imported } = await hub.api<{ imported: number | null }>('/api/credentials/apple/import', 'POST');
          return imported === null ? '已取消导入。' : `已导入 ${imported} 条凭据。`;
        })}><FolderInput size={16} aria-hidden />导入 Apple CSV</button>
        <button type="button" className="button" disabled={busy} onClick={() => setClipboard(true)}><Clipboard size={16} aria-hidden />剪贴板入库</button>
        {(device.state === 'CIRCUIT_BROKEN' || (device.state === 'HUMAN_TAKEOVER' && trip)) && target &&
          <button type="button" className="button button--danger" disabled={busy || (device.state === 'HUMAN_TAKEOVER' && !canControl)}
          onClick={() => void action(async () => {
            if (lease) {
              await hub.api(leasePath(device.deviceId, '/release'), 'POST', { leaseId: lease.lease.leaseId });
              hub.onLease({ type: 'ended', deviceId: device.deviceId, leaseId: lease.lease.leaseId });
            }
            await hub.api(`/api/devices/${encodeURIComponent(device.deviceId)}/circuit/reset`, 'POST', { targetIdentifier: target });
            return '已重置熔断。接管检查后可交还 Agent。';
          })}>重置熔断</button>}
        {lease && <button type="button" className="button button--primary handback" onClick={onHandback} disabled={!canControl || busy}>
          <ArrowDownLeft size={17} aria-hidden />完成并交还 Agent
        </button>}
      </div>
      {canControl && <p className="field-note">点击画面后可用键鼠操作。Tab 可移出画面。</p>}
    </div>
    {clipboard && <ClipboardDialog busy={busy} onClose={() => setClipboard(false)} submit={(body) => {
      setClipboard(false);
      void action(async () => {
        await hub.api('/api/credentials/apple/clipboard', 'POST', body);
        return '凭据已加密入库。';
      });
    }} />}
  </Dialog>;
}

function leasePath(deviceId: string, suffix = ''): string {
  return `/api/devices/${encodeURIComponent(deviceId)}/lease${suffix}`;
}
