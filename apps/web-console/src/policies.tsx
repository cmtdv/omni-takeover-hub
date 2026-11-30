'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Clipboard, FolderInput, Plus, RefreshCw } from 'lucide-react';
import type { AuditRecord, AutofillPolicyRule, CredentialMetadata, InterventionEvent } from '@omni-hub/shared-types';
import { Dialog } from './dialog';
import type { HubClient } from './hub-client';

export function Settings({ hub, page }: { hub: HubClient; page: 'policies' | 'audit' }) {
  const [policies, setPolicies] = useState<AutofillPolicyRule[]>([]);
  const [credentials, setCredentials] = useState<CredentialMetadata[]>([]);
  const [audit, setAudit] = useState<AuditRecord[]>([]);
  const [events, setEvents] = useState<InterventionEvent[]>([]);
  const [editing, setEditing] = useState<AutofillPolicyRule | 'new'>();
  const [capturing, setCapturing] = useState(false);
  const [linking, setLinking] = useState(false);
  const [info, setInfo] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { api } = hub;

  const refresh = useCallback(async () => {
    if (page === 'policies') {
      const [rules, items] = await Promise.all([
        api<{ policies: AutofillPolicyRule[] }>('/api/policies'),
        api<{ credentials: CredentialMetadata[] }>('/api/credentials'),
      ]);
      setPolicies(rules.policies);
      setCredentials(items.credentials);
    } else {
      const [records, interventions] = await Promise.all([
        api<{ records: AuditRecord[] }>('/api/audit'),
        api<{ interventions: InterventionEvent[] }>('/api/interventions'),
      ]);
      setAudit(records.records);
      setEvents(interventions.interventions);
    }
  }, [api, page]);

  useEffect(() => {
    void refresh().catch(() => setError('记录暂时无法加载。'));
  }, [refresh]);

  async function perform(action: () => Promise<string>) {
    setBusy(true);
    setError('');
    setInfo('');
    try {
      setInfo(await action());
      await refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法完成操作。');
    } finally {
      setBusy(false);
    }
  }

  if (page === 'audit') {
    return <>
      <div className="page-heading"><div><h1>审计记录</h1><p>查看接管、填密结果及人工介入事件。</p></div>
        <button className="button" disabled={busy} onClick={() => void perform(async () => '已刷新。')}><RefreshCw size={16} />刷新</button>
      </div>
      <Notice info={info} error={error} />
      <section className="table-block" aria-labelledby="audit-heading">
        <h2 id="audit-heading">操作记录</h2>
        <div className="table-wrap" role="region" tabIndex={0} aria-labelledby="audit-heading">
          <table><thead><tr><th scope="col">时间</th><th scope="col">设备</th><th scope="col">操作</th><th scope="col">结果</th></tr></thead>
            <tbody>{audit.map((row) => <tr key={row.auditId}>
              <td className="mono">{formatDate(row.createdAt)}</td><th scope="row">{row.deviceId}</th>
              <td>{{ autofill: '受控填密', takeover_acquire: '取得租约', takeover_release: '归还租约' }[row.action]}</td>
              <td>{{ succeeded: '成功', denied: '已拒绝', failed: '失败', expired: '租约到期' }[row.outcome]}</td>
            </tr>)}</tbody>
          </table>
          {!audit.length && <p className="table-empty">暂无操作记录</p>}
        </div>
      </section>
      <section className="table-block" aria-labelledby="interventions-heading">
        <h2 id="interventions-heading">人工介入事件</h2>
        <div className="table-wrap" role="region" tabIndex={0} aria-labelledby="interventions-heading">
          <table><thead><tr><th scope="col">目标</th><th scope="col">原因</th><th scope="col">时间</th><th scope="col">状态</th></tr></thead>
            <tbody>{events.map((event) => <tr key={event.eventId}>
              <th scope="row" className="mono">{event.targetIdentifier}</th>
              <td>{{ unknown_credential: '缺少匹配凭据', circuit_breaker_tripped: '连续填密失败', captcha_detected: '需要人工验证', agent_requested: 'Agent 请求介入' }[event.reason]}</td>
              <td className="mono">{formatDate(event.createdAt)}</td><td>{event.resolvedAt ? '已处理' : '待处理'}</td>
            </tr>)}</tbody>
          </table>
          {!events.length && <p className="table-empty">暂无介入事件</p>}
        </div>
      </section>
    </>;
  }

  return <>
    <div className="page-heading">
      <div><h1>白名单与凭据</h1><p>按设备、Agent 和目标限制凭据使用范围。</p></div>
      <button className="button button--primary" disabled={busy || !credentials.length} onClick={() => setEditing('new')}>
        <Plus size={17} aria-hidden />新建规则
      </button>
    </div>
    <Notice info={info} error={error} />
    <section className="table-block" aria-labelledby="policy-heading">
      <h2 id="policy-heading">白名单规则</h2>
      <div className="table-wrap" role="region" tabIndex={0} aria-labelledby="policy-heading">
        <table><thead><tr><th scope="col">目标</th><th scope="col">Agent</th><th scope="col">设备</th><th scope="col">凭据</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
          <tbody>{policies.map((rule) => <tr key={rule.ruleId}>
            <th scope="row" className="mono">{rule.targetIdentifier}</th><td className="mono">{rule.agentPattern}</td>
            <td className="mono">{rule.devicePattern}</td><td>{credentials.find((item) => item.credentialId === rule.credentialId)?.label ?? '不可用'}</td>
            <td>{rule.enabled ? '已启用' : '已停用'}</td>
            <td><button className="button button--small" disabled={busy} onClick={() => setEditing(rule)}>编辑</button></td>
          </tr>)}</tbody>
        </table>
        {!policies.length && <p className="table-empty">暂无规则。登记凭据后即可新建白名单规则。</p>}
      </div>
    </section>
    <section className="table-block" aria-labelledby="credential-heading">
      <div className="section-bar"><h2 id="credential-heading">凭据元数据</h2><div className="actions">
        <button className="button" disabled={busy} onClick={() => setLinking(true)}>登记 1Password</button>
        <button className="button" disabled={busy} onClick={() => {
          setInfo('请在 Hub 的 Windows 桌面选择 Apple 密码导出文件。');
          setError('');
          setBusy(true);
          void api<{ imported: number | null }>('/api/credentials/apple/import', 'POST')
            .then(async ({ imported }) => {
              setInfo(imported === null ? '已取消导入。' : `已导入 ${imported} 条凭据。源文件仍保留于本机。`);
              await refresh();
            }).catch(() => setError('无法打开本地文件选择器。')).finally(() => setBusy(false));
        }}><FolderInput size={16} aria-hidden />导入 Apple CSV</button>
        <button className="button" disabled={busy} onClick={() => setCapturing(true)}><Clipboard size={16} aria-hidden />剪贴板入库</button>
      </div></div>
      <div className="table-wrap" role="region" tabIndex={0} aria-labelledby="credential-heading">
        <table><thead><tr><th scope="col">名称</th><th scope="col">来源</th><th scope="col">允许的目标</th><th scope="col">用户名提示</th><th scope="col">TOTP</th></tr></thead>
          <tbody>{credentials.map((item) => <tr key={item.credentialId}>
            <th scope="row">{item.label}</th><td>{item.source === 'apple-passwords-dpapi' ? 'Apple 密码' : '1Password'}</td>
            <td className="mono">{[...item.allowedOrigins, ...item.allowedAppIds].join(', ')}</td>
            <td>{item.usernameHint || '—'}</td><td>{item.hasTotp ? '已配置' : '无'}</td>
          </tr>)}</tbody>
        </table>
        {!credentials.length && <p className="table-empty">暂无已登记凭据</p>}
      </div>
    </section>
    {editing && <PolicyDialog
      rule={editing === 'new' ? undefined : editing} credentials={credentials} busy={busy} error={error}
      onClose={() => setEditing(undefined)}
      onSave={(policy) => void perform(async () => {
        await api(`/api/policies/${encodeURIComponent(policy.ruleId)}`, 'PUT', policy);
        setEditing(undefined);
        return '已保存白名单规则。';
      })}
      onDelete={(ruleId) => void perform(async () => {
        await api(`/api/policies/${encodeURIComponent(ruleId)}`, 'DELETE');
        setEditing(undefined);
        return '已删除白名单规则。';
      })} />}
    {capturing && <ClipboardDialog busy={busy} onClose={() => setCapturing(false)} submit={(body) => {
      setCapturing(false);
      setInfo('请在 Hub 的 Windows 桌面确认刚复制的密码。');
      setError('');
      setBusy(true);
      void api('/api/credentials/apple/clipboard', 'POST', body)
        .then(async () => { setInfo('凭据已加密入库。'); await refresh(); })
        .catch(() => setError('剪贴板入库未完成。请核对本地确认与剪贴板设置。'))
        .finally(() => setBusy(false));
    }} />}
    {linking && <Dialog title="登记 1Password 凭据" onClose={() => setLinking(false)}>
      <form className="stack dialog__content" onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const target = String(data.get('target')).trim();
        void perform(async () => {
          await api('/api/credentials/onepassword', 'POST', {
            credentialId: String(data.get('id')).trim(),
            target: target.includes('://') ? { kind: 'web', origin: target } : { kind: 'mobile', appId: target },
          });
          setLinking(false);
          return '1Password 凭据已登记。';
        });
      }}>
        <Notice info="" error={error} />
        <label>条目 ID<input name="id" required autoComplete="off" /></label>
        <label>精确 Origin 或 App ID<input name="target" required placeholder="https://example.com" /></label>
        <button className="button button--primary" disabled={busy}>登记凭据</button>
      </form>
    </Dialog>}
  </>;
}

function PolicyDialog({ rule, credentials, busy, error, onClose, onSave, onDelete }: {
  rule?: AutofillPolicyRule;
  credentials: CredentialMetadata[];
  busy: boolean;
  error: string;
  onClose: () => void;
  onSave: (policy: AutofillPolicyRule) => void;
  onDelete: (ruleId: string) => void;
}) {
  const [credentialId, setCredentialId] = useState(rule?.credentialId ?? credentials[0]?.credentialId ?? '');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const item = credentials.find((entry) => entry.credentialId === credentialId);
  const targets = item ? [...item.allowedOrigins, ...item.allowedAppIds] : [];
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    onSave({
      ruleId: rule?.ruleId ?? crypto.randomUUID(),
      credentialId,
      targetIdentifier: String(data.get('target')),
      agentPattern: String(data.get('agent')).trim() || '*',
      devicePattern: String(data.get('device')).trim() || '*',
      maxConsecutiveFailures: Number(data.get('failures')),
      enabled: data.get('enabled') === 'on',
      autoSubmit: data.get('autoSubmit') === 'on',
    });
  }
  return <Dialog title={rule ? '编辑白名单规则' : '新建白名单规则'} onClose={onClose}>
    <form className="stack dialog__content" onSubmit={submit}>
      <Notice info="" error={error} />
      <label>凭据<select value={credentialId} onChange={(event) => setCredentialId(event.target.value)} required>
        {credentials.map((entry) => <option key={entry.credentialId} value={entry.credentialId}>{entry.label}</option>)}
      </select></label>
      <label>授权目标<select key={credentialId} name="target" defaultValue={rule?.targetIdentifier} required>
        {targets.map((target) => <option key={target}>{target}</option>)}
      </select></label>
      <div className="field-pair">
        <label>Agent ID<input name="agent" defaultValue={rule?.agentPattern ?? '*'} /></label>
        <label>设备 ID<input name="device" defaultValue={rule?.devicePattern ?? '*'} /></label>
      </div>
      <p className="field-note">使用 * 允许此角色范围内的任意 ID。</p>
      <label>连续失败后熔断<select name="failures" defaultValue={rule?.maxConsecutiveFailures ?? 2}>
        <option value="1">1 次</option><option value="2">2 次</option>
      </select></label>
      <label className="check"><input type="checkbox" name="enabled" defaultChecked={rule?.enabled ?? true} />启用规则</label>
      <label className="check"><input type="checkbox" name="autoSubmit" defaultChecked={rule?.autoSubmit ?? false} />填密后自动提交</label>
      <div className="actions">
        <button className="button button--primary" disabled={busy || !targets.length}>保存规则</button>
        {rule && <button type="button" className="button button--danger" disabled={busy}
          onClick={() => confirmDelete ? onDelete(rule.ruleId) : setConfirmDelete(true)}>
          {confirmDelete ? '确认删除' : '删除规则'}
        </button>}
      </div>
    </form>
  </Dialog>;
}

export function ClipboardDialog({ busy, onClose, submit }: {
  busy: boolean;
  onClose: () => void;
  submit: (value: { url: string; username: string; label?: string }) => void;
}) {
  return <Dialog title="剪贴板入库" onClose={onClose}>
    <form className="stack dialog__content" onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      submit({ url: new URL(String(data.get('url'))).origin, username: String(data.get('name')), label: String(data.get('label')) || undefined });
    }}>
      <p className="field-note">在 Hub 的 Windows 桌面关闭剪贴板历史和同步，复制密码后确认本地提示。</p>
      <label>精确 Origin<input name="url" type="url" required placeholder="https://example.com" /></label>
      <label>用户名<input name="name" autoComplete="off" /></label>
      <label>凭据名称<input name="label" autoComplete="off" /></label>
      <button className="button button--primary" disabled={busy}>在 Hub 上确认入库</button>
    </form>
  </Dialog>;
}

export function Notice({ info, error }: { info: string; error: string }) {
  return error ? <p className="notice notice--error" role="alert">{error}</p>
    : info ? <p className="notice" role="status">{info}</p> : null;
}

function formatDate(date: string): string {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' }).format(new Date(date));
}
