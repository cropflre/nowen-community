import React, { useEffect, useState } from 'react';
import { Blocks, CloudUpload, FileCode2, ArrowUpRight } from 'lucide-react';
import { categories, licenses, statuses, inspect, maxArchive, decode, readFiles, InputError, type Submission } from '../plugins';
import { TurnstileField } from './turnstile';
import './plugins.css';

const endpoint = '/api/v1/plugins';
const scope = location.pathname.split('/')[2] || 'market';
const query = new URLSearchParams(location.search);
const url = (id: string, file: string | number) => endpoint + '/' + encodeURIComponent(id) + '/' + file;
async function request(path: string, options?: RequestInit) {
  const res = await fetch(path, options);
  if (!res.ok)
    throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error || '操作未完成，请刷新重试');
  return res;
}
const message = (e: unknown) => (e instanceof Error ? e.message : '网络异常，请稍后重试');
const permissionNames: Record<string, string> = {
  notes: '笔记',
  notebooks: '笔记本',
  tasks: '任务',
  tags: '标签',
  attachments: '附件',
  mindmaps: '思维导图',
  diary: '日记',
  'plugin-storage': '插件存储',
  editor: '编辑器',
  external: '外部网络',
  secrets: '连接密钥',
  ai: 'AI 模型',
  capture: '网页采集',
};
function Permissions({ data, prior }: { data: Pick<Submission, 'permissions' | 'hosts' | 'warnings'>; prior?: string[] }) {
  return (
    <div className="plugin-permissions">
      {data.permissions.length === 0
        ? '无需数据权限'
        : data.permissions.map((p) => {
            const [type, mode] = p.split(':');
            return (
              <span key={p} title={p}>
                {prior && !prior.includes(p) ? '新增 · ' : ''}
                {mode === 'read' ? '读取' : mode === 'write' ? '写入' : '访问'}
                {permissionNames[type] || p}
              </span>
            );
          })}
      {data.hosts.length > 0 && <p>允许访问 {data.hosts.join('、')}</p>}
      {data.warnings.length > 0 && <p className="plugin-warning">请核查动态执行或网络调用 · {data.warnings.join('、')}</p>}
    </div>
  );
}

async function screenshot(file: File) {
  if (!['image/jpeg', 'image/webp', 'image/png'].includes(file.type) || file.size > 10 * 1024 * 1024)
    throw new Error('请选择 10 MB 以内的 PNG、JPEG 或 WebP 截图');
  if (file.size <= 300000) return file;
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    for (const width of [1920, 1440, 1080, 800, 540]) {
      const ratio = Math.min(1, width / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
      canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.83));
      if (blob && blob.size <= 300000) return new File([blob], 'preview.jpg', { type: blob.type });
    }
    throw new Error('截图压缩失败，请选择更小的图片');
  } finally {
    bitmap.close();
  }
}

function Composer({ author }: { author: string }) {
  const [file, setFile] = useState<File>();
  const [info, setInfo] = useState<ReturnType<typeof inspect>>();
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('productivity');
  const [license, setLicense] = useState('MIT');
  const [images, setImages] = useState<File[]>([]);
  const [previews, setPreviews] = useState<string[]>([]);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [token, setToken] = useState('');
  const [revision, setRevision] = useState(0);
  const [draft, setDraft] = useState('');
  useEffect(() => {
    const urls = images.map((image) => URL.createObjectURL(image));
    setPreviews(urls);
    return () => urls.forEach((u) => URL.revokeObjectURL(u));
  }, [images]);
  async function select(f: File, item?: Submission) {
    setError('');
    setConsent(false);
    setBusy(true);
    setInfo(undefined);
    try {
      if (!/\.(zip|nowen-plugin)$/i.test(f.name) || f.size > maxArchive) throw new InputError('请选择 4 MB 以内的插件包');
      const data = inspect(new Uint8Array(await f.arrayBuffer()));
      setInfo(data);
      setFile(f);
      setDescription(item?.description ?? data.description);
      const c = item?.category ?? data.manifest.categories?.[0];
      setCategory(typeof c === 'string' && Object.hasOwn(categories, c) ? c : 'other');
      setLicense(item?.license ?? (licenses.includes(data.manifest.license) ? data.manifest.license : ''));
    } catch (e) {
      setError(e instanceof InputError ? e.message : '无法解析插件，请检查压缩包和 manifest.json 的 UTF-8 编码');
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    const edit = query.get('edit');
    if (!edit) return;
    setBusy(true);
    (async () => {
      const data = (await (await request(endpoint + '?scope=mine&submission=' + encodeURIComponent(edit))).json()) as {
        items: Submission[];
      };
      const item = data.items.find((x) => x.id === edit);
      if (!item) throw new Error('无法找到这份稿件，请从我的插件重新打开');
      const original = await (await request(url(item.id, 'original'))).blob();
      setImages(
        await Promise.all(
          item.images.map(
            async (_, i) => new File([await (await request(url(item.id, i))).blob()], 'image' + i, { type: item.images[i] }),
          ),
        ),
      );
      setDraft(item.status === 'draft' ? item.id : '');
      await select(new File([original], 'plugin.zip'), item);
    })().catch((e) => {
      setBusy(false);
      setError(message(e));
    });
  }, []);
  async function save(isDraft: boolean) {
    if (!file || busy) return;
    setBusy(true);
    setError('');
    const form = new FormData();
    form.append('file', file);

    for (const [key, value] of Object.entries({
      category,
      license,
      description,
      draft: isDraft ? '1' : '0',
      draftId: draft,
      consent: consent ? 'yes' : 'no',
    }))
      form.append(key, value);
    try {
      if (images.length > 3) throw new Error('最多选择 3 张截图');
      for (const image of images) form.append('image', await screenshot(image));
      await request(endpoint, { method: 'POST', body: form, headers: { 'X-Turnstile-Token': token } });
      location.assign('/plugins/mine?success=' + (isDraft ? 'draft' : 'pending'));
    } catch (e) {
      setError(message(e));
      setBusy(false);
      setRevision((r) => r + 1);
    }
  }
  return (
    <section className="plugin-card">
      <h2>发布我的插件</h2>
      <p>上传自包含的 V2 脚本或零权限声明式插件。每次更新都会重新审核。</p>
      <p>注册满 24 小时可投稿。每人最多存储 30 MiB，保留 3 份草稿和 2 份待审稿，每 24 小时最多投稿 3 次。</p>
      <p>草稿和退回稿保留 7 天，待审稿保留 15 天，拒绝后保留 24 小时。上架归档 24 小时后清理原始文件，请自行保留源码。</p>
      <label
        className="plugin-drop"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (!busy && e.dataTransfer.files.length === 1) void select(e.dataTransfer.files[0]);
          else setError('一次请选择一个插件');
        }}
      >
        <input
          aria-label="选择插件"
          type="file"
          disabled={busy}
          accept=".zip,.nowen-plugin"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void select(f);
            e.target.value = '';
          }}
        />
        <CloudUpload size={30} />
        <strong>{info ? file?.name + ' · 重新选择' : '拖入源码压缩包，或点击选择文件'}</strong>
        <span>ZIP / .nowen-plugin · 解压前后均不超过 4 MB · 包含 manifest.json</span>
      </label>
      {info && (
        <fieldset disabled={busy}>
          <h3>
            {info.manifest.name} · v{info.manifest.version}
          </h3>
          <p>
            {author} · {info.manifest.runtime} · 已识别 {Object.keys(info.files).length} 个文件
          </p>
          <Permissions data={info} />
          <div className="plugin-fields">
            <label>
              插件分类
              <select value={category} onChange={(e) => setCategory(e.target.value)}>
                {Object.entries(categories).map(([id, label]) => (
                  <option value={id} key={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              开源协议
              <select
                value={license}
                onChange={(e) => {
                  setLicense(e.target.value);
                  setConsent(false);
                }}
              >
                <option value="" disabled>
                  请选择开源协议
                </option>
                {licenses.map((l) => (
                  <option key={l}>{l}</option>
                ))}
              </select>
            </label>
          </div>
          <label>
            插件介绍
            <textarea
              value={description}
              rows={5}
              placeholder="描述插件用途和使用方法"
              maxLength={1000}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
          <label>
            截图（最多 3 张，上传前自动压缩至每张 300 KB 以内）
            <input
              type="file"
              multiple
              accept="image/png,image/jpeg,image/webp"
              onChange={(e) => {
                const selected = Array.from(e.target.files || []);
                if (selected.length > 3) {
                  setError('最多选择 3 张截图');
                } else {
                  setImages(selected);
                  setError('');
                  setConsent(false);
                }
                e.target.value = '';
              }}
            />
          </label>
          <div className="plugin-images">
            {previews.map((src, i) => (
              <button key={src} onClick={() => setImages(images.filter((_, n) => n !== i))}>
                <img src={src} alt={'移除截图 ' + (i + 1)} />
                移除
              </button>
            ))}
          </div>
          <label className="plugin-check">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            我有权以 {license || '所选'} 协议公开源码和截图，已移除敏感信息，同意平台分配社区插件 ID、代签并在审核通过后发布到
            GitHub。已发布的文件可能长期保留。
          </label>
          <TurnstileField onToken={setToken} revision={revision} />
          <div className="plugin-actions">
            <button onClick={() => save(true)}>保存草稿</button>
            <button className="plugin-primary" disabled={!consent || !license || !description.trim()} onClick={() => save(false)}>
              提交审核
            </button>
          </div>
        </fieldset>
      )}
      {busy && <p role="status">处理中…</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

async function sources(id: string) {
  const bytes = new Uint8Array(await (await request(url(id, 'package') + '?preview=1')).arrayBuffer());
  return Object.fromEntries(
    Object.entries(readFiles(bytes)).map(([name, data]) => {
      try {
        return [name, decode(data)];
      } catch {
        return [name, '二进制资源 · ' + data.length + ' 字节'];
      }
    }),
  );
}
function Review({ item, reload }: { item: Submission; reload: () => void }) {
  const [source, setSource] = useState<Record<string, string>>();
  const [old, setOld] = useState<Record<string, string>>({});
  const [prior, setPrior] = useState<Submission>();
  const [filename, setFilename] = useState('manifest.json');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function open() {
    setBusy(true);
    setError('');
    try {
      const data = (await (await request(endpoint + '?plugin=' + item.pluginId)).json()) as { items: Submission[] };
      const previous = data.items.find((p) => p.id !== item.id);
      if (previous) {
        setPrior(previous);
        setOld(await sources(previous.id));
      }
      setSource(await sources(item.id));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function act(action: string) {
    if (action === 'approve' && !window.confirm('确认审核通过并公开此版本的全部源码？')) return;
    if (action === 'remove' && !window.confirm('确认下架整个插件，并发布停用公告？')) return;
    setBusy(true);
    setError('');
    try {
      await request(endpoint + '/' + item.id + '/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, reason, digest: item.digest }),
      });
      reload();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      {!source ? (
        <button disabled={busy} onClick={open}>
          <FileCode2 size={16} />
          查看源码与权限
        </button>
      ) : (
        <>
          <Permissions data={item} prior={prior?.permissions} />
          {prior && (
            <p>
              上架版权限 · {prior.permissions.join('、') || '无'} · 访问域名 · {prior.hosts.join('、') || '无'}
            </p>
          )}
          <p>SHA-256 · {item.digest}</p>
          <select aria-label="源码文件" value={filename} onChange={(e) => setFilename(e.target.value)}>
            {[...new Set([...Object.keys(source), ...Object.keys(old)])].map((n) => (
              <option key={n} value={n}>
                {prior ? (old[n] === source[n] ? '未变' : !(n in old) ? '新增' : !(n in source) ? '移除' : '修改') + ' · ' : ''}
                {n}
              </option>
            ))}
          </select>
          <div className="plugin-fields">
            {prior && (
              <div>
                上架版 {prior.version}
                <pre>{old[filename] ?? '无此文件'}</pre>
              </div>
            )}
            <div>
              当前版 {item.version}
              <pre>{source[filename] ?? '无此文件'}</pre>
            </div>
          </div>
        </>
      )}
      {(item.status === 'published' || (item.status === 'pending' && source)) && (
        <>
          <textarea
            aria-label="审核意见"
            placeholder="退回、拒绝或下架时请说明原因"
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="plugin-actions">
            {item.status === 'pending' ? (
              <>
                <button disabled={busy} onClick={() => act('reject')}>
                  拒绝
                </button>
                <button disabled={busy} onClick={() => act('return')}>
                  退回修改
                </button>
                <button disabled={busy} className="plugin-primary" onClick={() => act('approve')}>
                  通过并上架
                </button>
              </>
            ) : (
              <button disabled={busy} onClick={() => act('remove')}>
                紧急下架
              </button>
            )}
          </div>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

function Listing() {
  const [page, setPage] = useState(0);
  const [rev, setRev] = useState(0);
  const [data, setData] = useState<{ items: Submission[]; more: boolean }>();
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setData(undefined);
    setError('');
    const params = new URLSearchParams({ scope, page: String(page) });
    if (query.get('plugin')) params.set('plugin', query.get('plugin')!);
    request(endpoint + '?' + params)
      .then((r) => r.json())
      .then((d) => {
        if (live) setData(d as { items: Submission[]; more: boolean });
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [page, rev]);
  const success = query.get('success');
  return (
    <>
      {scope === 'mine' && success && <p role="status">{success === 'draft' ? '草稿已保存' : '已提交，等待管理员审核。'}</p>}
      {scope === 'market' && <p>这里展示通过审核的社区投稿。请在弄文笔记的「扩展中心 → 发现」搜索插件名安装。</p>}
      {error ? (
        <p role="alert">{error}</p>
      ) : !data ? (
        <p>加载中…</p>
      ) : !data.items.length ? (
        <div className="plugin-card">
          <Blocks />
          <h2>{scope === 'mine' ? '还没有投稿' : '暂无插件'}</h2>
          <p>{scope === 'review' ? '新的投稿会显示在这里。' : '把你的第一个插件分享给社区。'}</p>
        </div>
      ) : null}
      {data?.items.map((item) => (
        <article className="plugin-card" key={item.id}>
          <div className="plugin-row">
            <h2>
              {item.name} <small>v{item.version}</small>
            </h2>
            <strong>{item.expired ? '已过期' : statuses[item.status]}</strong>
          </div>
          <p>
            {item.author} · {categories[item.category]} · {item.license || '待选择协议'} · {item.runtime}
          </p>
          {scope === 'review' && <p>插件 ID · {item.pluginId}</p>}
          <p style={{ whiteSpace: 'pre-wrap' }}>{item.description}</p>
          <div className="plugin-images">
            {!item.expired &&
              item.images.map((_, i) => (
                <a key={i} href={url(item.id, i)} target="_blank" rel="noreferrer">
                  <img loading="lazy" alt={'预览 ' + (i + 1)} src={url(item.id, i)} />
                </a>
              ))}
          </div>
          {scope !== 'review' && <Permissions data={item} />}
          {item.reason && <p className="plugin-warning">审核意见 · {item.reason}</p>}
          {!!item.attempts && <p className="plugin-warning">上次同步失败，等待自动重试（{item.attempts} 次）</p>}
          {item.expiresAt && !item.expired && (
            <p>
              {item.archived ? '原始文件' : '临时文件'}保留至 {new Date(item.expiresAt * 1000).toLocaleString('zh-CN')}
            </p>
          )}
          {item.expired ? (
            <p>临时文件已清理，请重新上传。</p>
          ) : scope === 'review' ? (
            <Review item={item} reload={() => setRev(rev + 1)} />
          ) : (
            <div className="plugin-actions">
              <a href={url(item.id, 'package')}>下载源码包</a>
              {scope === 'mine' && (!item.archived || (item.expiresAt || 0) * 1000 > Date.now()) && (
                <a href={url(item.id, 'original')}>下载原始文件</a>
              )}
              {scope === 'mine' && ['draft', 'returned'].includes(item.status) && (
                <a className="plugin-primary" href={'/plugins/submit?edit=' + item.id}>
                  继续编辑
                </a>
              )}
              {scope === 'mine' && item.status === 'published' && (
                <a href="/plugins/submit">
                  提交新版本 <ArrowUpRight size={14} />
                </a>
              )}
            </div>
          )}
        </article>
      ))}
      <div className="plugin-actions">
        {page > 0 && <button onClick={() => setPage(page - 1)}>上一页</button>}
        {data?.more && <button onClick={() => setPage(page + 1)}>下一页</button>}
      </div>
    </>
  );
}

export default function PluginMarket({
  member,
  login,
}: {
  member: { displayName: string; role: string } | null;
  login: () => void;
}) {
  return (
    <section className="plugins">
      <div className="plugin-row">
        <h1>插件市场</h1>
        <nav className="plugin-actions">
          {[
            ['market', '社区插件'],
            ['mine', '我的插件'],
            ['submit', '发布插件'],
            ...(member?.role === 'admin' ? [['review', '插件审核']] : []),
          ].map(([id, label]) => (
            <a href={id === 'market' ? '/plugins' : '/plugins/' + id} aria-current={scope === id ? 'page' : undefined} key={id}>
              {label}
            </a>
          ))}
        </nav>
      </div>
      {!member && scope !== 'market' ? (
        <div className="plugin-card">
          <h2>登录弄文社区</h2>
          <p>登录后可发布插件、保存草稿和查看审核进度。</p>
          <button className="plugin-primary" onClick={login}>
            登录 / 注册
          </button>
        </div>
      ) : scope === 'submit' && member ? (
        <Composer author={member.displayName} />
      ) : (
        <Listing />
      )}
    </section>
  );
}
