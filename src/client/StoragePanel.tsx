import React, { useEffect, useState } from 'react';
import { HardDrive, Pause, Play, RefreshCw } from 'lucide-react';

type Stats = {
  used: number;
  paused: number;
  alerted: number;
  reads: number;
  writes: number;
  pending: number;
  expired: number;
  top: { username: string; bytes: number }[];
};
const endpoint = '/api/v1/admin/storage';
function size(bytes: number) {
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(3) + ' GB';
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(2) + ' MB';
  if (bytes >= 1000) return (bytes / 1000).toFixed(1) + ' KB';
  return bytes + ' B';
}
export function StoragePanel() {
  const [stats, setStats] = useState<Stats>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function load(paused?: boolean) {
    setError('');
    setBusy(true);
    try {
      if (paused !== undefined) {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paused }),
        });
        if (!res.ok) throw Error();
      }
      const response = await fetch(endpoint);
      if (!response.ok) throw Error();
      setStats((await response.json()) as Stats);
    } catch {
      setError('无法确认存储状态，请刷新重试。');
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  return (
    <section className="storage-panel" aria-label="存储管理">
      <div className="storage-heading">
        <h2>
          <HardDrive size={18} />
          存储管理
        </h2>
        <div>
          <button type="button" disabled={busy} aria-label="刷新存储用量" onClick={() => load()}>
            <RefreshCw size={16} />
          </button>
          {stats && (
            <button type="button" disabled={busy} onClick={() => load(!stats.paused)}>
              {stats.paused ? <Play size={15} /> : <Pause size={15} />}
              {stats.paused ? '恢复上传' : '暂停上传'}
            </button>
          )}
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      {stats && (
        <>
          <div className="storage-heading">
            <strong>{size(stats.used)} / 2 GB</strong>
            <span role="status">
              {stats.paused
                ? '上传已暂停'
                : stats.used >= 2e9
                  ? '容量已满'
                  : stats.writes >= 15000
                    ? '今日写入额度已用完'
                    : stats.used >= 1.5e9
                      ? '仅限注册满 7 天的账号上传'
                      : stats.used >= 1e9
                        ? '已达提醒阈值'
                        : '允许上传'}
            </span>
          </div>
          <progress aria-label="社区存储占用" value={Math.min(stats.used, 2e9)} max={2e9} />
          <p>插件与社区图片共用额度，含预留和待删除的文件。达到 1 GB 时尝试发送邮件提醒，达到 2 GB 时自动停止上传。</p>
          <dl>
            {[
              ['待审核插件', size(stats.pending)],
              ['到期或待删除', size(stats.expired)],
              ['今日写入预留', stats.writes + ' / 15,000'],
              ['今日读取', stats.reads + ' / 30,000'],
            ].map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <details>
            <summary>用户占用排行 · 前 10 名</summary>
            {stats.top.length ? (
              stats.top.map((row) => (
                <div className="storage-heading" key={row.username}>
                  <span>{row.username}</span>
                  <b>{size(row.bytes)}</b>
                </div>
              ))
            ) : (
              <p>还没有上传记录</p>
            )}
          </details>
          <small>统计范围仅含本社区管理的 R2 对象。请求额度按 UTC 日重置，每半小时检查过期文件。</small>
        </>
      )}
    </section>
  );
}
