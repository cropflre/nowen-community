import { unzipSync, zipSync, strToU8 } from 'fflate';

export const categories = {
  editor: '编辑器',
  productivity: '效率',
  workbench: '工作台',
  ai: 'AI',
  appearance: '外观',
  automation: '自动化',
  import: '数据导入',
  other: '其他',
};
export const licenses = [
  'MIT',
  'Apache-2.0',
  'BSD-3-Clause',
  'GPL-3.0-only',
  'GPL-3.0-or-later',
  'AGPL-3.0-only',
  'MPL-2.0',
  'ISC',
  'CC0-1.0',
];
export const statuses = {
  draft: '草稿',
  pending: '待审核',
  returned: '需要修改',
  rejected: '已拒绝',
  publishing: '发布中',
  published: '已上架',
  superseded: '历史版本',
  removing: '下架中',
  removed: '已下架',
};
export type Submission = {
  id: string;
  pluginId: string;
  version: string;
  name: string;
  author: string;
  status: keyof typeof statuses;
  description: string;
  permissions: string[];
  hosts: string[];
  warnings: string[];
  license: string;
  category: keyof typeof categories;
  images: string[];
  archived?: boolean;
  expired?: boolean;
  expiresAt?: number;
  reason?: string;
  attempts?: number;
  digest: string;
  runtime: string;
};
export const maxArchive = 4 * 1024 * 1024;
export class InputError extends Error {}
function check(valid: unknown, message: string): asserts valid {
  if (!valid) throw new InputError(message);
}
export function readFiles(bytes: Uint8Array) {
  check(bytes.length >= 22 && bytes.length <= maxArchive, '请选择 4 MB 以内的 ZIP 或 .nowen-plugin 文件');
  const seen = new Set<string>();
  let total = 0;
  const files = unzipSync(bytes, {
    filter({ name, size, originalSize, compression }) {
      const parts = name.replace(/\/$/, '').split('/');
      check(
        name.length <= 220 &&
          !/[:\\\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(name) &&
          parts.every((s) => s && !['.', '..', '__proto__', 'constructor', 'prototype'].includes(s.toLowerCase())),
        '压缩包路径不合法',
      );
      check(!seen.has(name.toLowerCase()) && seen.size < 200, '文件重名或超过 200 个');
      seen.add(name.toLowerCase());
      total += originalSize;
      check(
        total <= maxArchive && size <= bytes.length && (compression === 8 || (compression === 0 && size === originalSize)),
        '解压后请控制在 4 MB 内，使用普通 ZIP 格式',
      );
      if (name.endsWith('/') || parts.includes('__MACOSX') || parts.at(-1) === '.DS_Store') return false;
      check(
        !parts.some((s) => s.startsWith('.') || s.toLowerCase() === 'node_modules') &&
          !/(^|\/)(install\.js|package-lock\.json)$|\.(pem|key|p12|exe|node|dll|so|dylib|bat|cmd|ps1|sh|com|msi|zip|wasm)$/i.test(
            name,
          ),
        '请移除隐藏文件、密钥、依赖目录和可执行附件',
      );
      return true;
    },
  });
  const names = Object.keys(files);
  const root = names.filter((n) => /(^|\/)manifest\.json$/.test(n));
  check(root.length === 1, '请包含一个 manifest.json，可直接压缩整个插件目录');
  const prefix = root[0].slice(0, -'manifest.json'.length);
  check(
    names.every((n) => n.startsWith(prefix)),
    '请只压缩插件所在的文件夹',
  );
  return Object.fromEntries(names.map((n) => [n.slice(prefix.length), files[n]]));
}
export const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
export function inspect(bytes: Uint8Array) {
  const files = readFiles(bytes);
  check(files['manifest.json'].length <= 128 * 1024, 'manifest.json 不能超过 128 KB');
  const m = JSON.parse(decode(files['manifest.json']));
  check(
    m?.apiVersion === 2 && ['sandbox-js', 'declarative'].includes(m.runtime),
    '目前仅收录 V2 sandbox-js 和零权限 declarative 插件',
  );
  check(
    typeof m.id === 'string' &&
      /^[a-z0-9]+(?:[.-][a-z0-9]+)+$/.test(m.id) &&
      m.id.length <= (/^community\.u[a-f0-9]{16}\./.test(m.id) ? 150 : 122),
    '请填写有效的插件 ID，如 alice.my-plugin',
  );
  check(typeof m.name === 'string' && m.name.trim() && m.name.length <= 100, '请填写插件名称');
  check(
    typeof m.version === 'string' && /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(m.version),
    '请使用正式版本号，例如 1.0.0',
  );
  const permissions: string[] = m.permissions ?? [];
  const hosts: string[] = m.permissionConfig?.externalFetchHosts ?? [];
  check(
    [permissions, hosts].every(
      (a) => Array.isArray(a) && a.length <= 50 && a.every((s) => typeof s === 'string' && s.length <= 253),
    ),
    '权限或域名列表格式有误',
  );
  check(!m.permissionConfig?.allowAnyHost && !m.permissionConfig?.allowLocalHttp, '请明确列出需要访问的公网域名');
  if (m.runtime === 'declarative') {
    check(
      !permissions.length &&
        !m.main &&
        !m.permissionConfig &&
        m.contributes &&
        !Object.keys(files).some((n) => /\.(m?js|cjs|ts|html?)$/i.test(n)),
      '声明式插件需要 contributes，不能包含权限、脚本或入口',
    );
  } else {
    check(
      typeof m.main === 'string' && m.main.endsWith('.js') && files[m.main]?.length && m.actions?.length,
      '请包含已构建的 JS 入口和 actions 声明，投稿不会运行构建命令',
    );
  }
  const warnings: string[] = [];
  check(
    permissions.every((p) => /^[a-z-]+:[a-z-]+$/.test(p)),
    '请检查权限名称',
  );
  check(!hosts.some((h) => /[*\s]/.test(h)), '请明确列出域名，不支持通配符');
  let readme = '';
  for (const [name, data] of Object.entries(files)) {
    if (/\.(png|jpg|jpeg|gif|webp)$/i.test(name)) continue;
    check(
      /\.(js|md|txt|json|css|yaml|yml|csv|ts|map|mjs|cjs)$/i.test(name) || /^(LICENSE|NOTICE|README)$/i.test(name),
      '请仅保留自包含源码、配置、文档和图片资源',
    );
    const text = decode(data);
    check(
      !/-----BEGIN [\w ]*PRIVATE KEY-----|(?:gh[pousr]_|sk-)[\w-]{24,}|(?:password|api[_-]?key|secret|token)["']?\s*[:=]\s*["'][^"'\n]{12,}["']/i.test(
        text,
      ),
      '发现疑似密钥或凭据，请清理后重新打包',
    );
    if (/\b(eval|Function|fetch|WebSocket|XMLHttpRequest|require)\s*\(|\bprocess\.env\b/.test(text)) warnings.push(name);
    if (/^readme(\.md|\.txt)?$/i.test(name)) readme = text.trim();
  }
  return { files, manifest: m, permissions, hosts, warnings, description: (readme || String(m.description ?? '')).slice(0, 1000) };
}
export function pack(input: ReturnType<typeof inspect>, owner: string, category: string, license: string, description: string) {
  const m = input.manifest;
  // 社区账号派生固定命名空间，不采用用户填写的官方发布者身份。
  const prefix = 'community.u' + owner + '.';
  const id = m.id.startsWith(prefix) ? m.id : prefix + m.id;
  check(id.length <= 150, '插件 ID 过长，请缩短后重试');
  const manifest = {
    ...m,
    id,
    publisher: 'community',
    license,
    description,
    categories: [category],
    repository: 'https://community.nowen.cn/plugins?plugin=' + id,
    permissions: input.permissions,
    engines: m.engines ?? { nowen: '>=1.6.0 <2.0.0' },
  };
  const manifestBytes = strToU8(JSON.stringify(manifest, null, 2));
  check(manifestBytes.length <= 128 * 1024, '补全信息后的 manifest.json 超过 128 KB');
  const files = { ...input.files, 'manifest.json': manifestBytes };
  const bytes = zipSync(files, { level: 0, mtime: new Date(2000,0,1) });
  check(bytes.byteLength <= maxArchive, '打包后超过 4 MB，请精简资源文件');
  return { manifest, bytes };
}
