# NOWEN Community · 弄文社区

**正式地址：[community.nowen.cn](https://community.nowen.cn)**

围绕 Nowen Note、Nowen Reader、Nowen Video（弄文影视） 的开源产品交流、问题求助与作品展示社区。免费开放注册，内容审核后公开。

## 当前功能（2026-11-19）

- 分类广场：最新／按全站回复数排序、搜索、分页和响应式布局
- 主题与回复：Markdown + GFM、发帖草稿自动保存、Markdown 工具栏、图片上传并插入正文
- 我的帖子：草稿继续编辑和删除、待审核／已发布／未通过状态、帖子入口
- 登录与设置：密码最少 6 位（允许纯数字，建议更长且避免简单组合）、修改昵称、登录后修改密码；未接入电子邮件找回，不提供不安全的免验证重置
- 互动状态：进入话题读取本人点赞/收藏状态，刷新后保持一致；「我的收藏」集中查看与取消收藏，操作失败时界面自动回滚
- 问题闭环：问题求助板块支持待解决／已解决状态，作者可采纳与取消最佳答案，管理员可辅助处理并写入审计日志；列表与搜索支持按解决状态筛选；最佳答案展示在回复区顶部
- 通知：话题通过审核、回复通过审核、回复被采纳为最佳答案的通知，可跳转帖子及全部标为已读（点赞、收藏、举报暂不产生通知，规划中）
- 管理中心：帖子／回复／图片审核、举报上下文、置顶与隐藏／恢复帖子、普通用户封禁／解封。开启后，新帖与回复进入待审核时会发 QQ 邮箱提醒。
- 内容保护：Cloudflare Turnstile（需要时展示交互）、服务端校验、D1 限流、CSRF Origin 检查、审核与审计日志；R2 附件按状态授权访问

## 技术栈

React 19 + TypeScript + Vite + Hono + Drizzle ORM + Cloudflare Workers/D1/R2 + Tailwind CSS 4。

## 本地开发

需要 Node.js 22+；首次安装后：

```bash
npm install
npm run db:local
npm run dev
npm run check
npm run test:e2e
```

本地完整写接口联调使用 `LOCAL_TEST_TURNSTILE=1` 和本地开发专用的 `PASSWORD_PEPPER`，不要使用生产密钥。

## 发布

合并到 `main` 后自动触发 [Production Auto Deploy](.github/workflows/production-auto-deploy.yml)：

1. 类型、单测、构建和浏览器端测试全部通过
2. 严格校验生产 Worker、D1/R2、ASSETS、Turnstile、PASSWORD_PEPPER
3. 原位部署 `nowen-community` 并验证 `community.nowen.cn`

不会自动修改或重建 D1 数据库，所有结构迁移须另行备份和审查。旧 Staging 工作流作为历史测试手段保留，不再是正式发布路径。

### QQ 邮箱审核提醒

在生产 Worker `nowen-community` 的 Settings → Variables and Secrets 中添加类型为 Secret 的 `MODERATION_QQ_SMTP`。值为包含 `address`（完整 QQ 邮箱地址）和 `authorizationCode`（QQ 邮箱生成的 SMTP 授权码）的 JSON。发件和收件使用同一邮箱，QQ 邮箱需开启 SMTP。

提交新帖或回复后，提醒会在后台投递，邮件只包含提醒和管理中心链接。邮件投递失败时，内容仍进入正常审核队列。此功能无需迁移 D1。

## 仍需完善

- 邮箱验证／安全密码找回、用户主页与头像
- 账号内容申诉、举报处置和图片残留清理
- 生产运营与备案合规核查、移动网络人工验收
- 开源许可证（当前尚未添加 LICENSE，请勿误认为已取得复用授权）

详细方案见 [架构说明](docs/ARCHITECTURE.md)、[路线图](docs/ROADMAP.md)。

## 弄文笔记插件投稿

- `/plugins` 展示经审核、已完成发布回执的社区插件。作者从 `/plugins/submit` 投稿，在 `/plugins/mine` 恢复草稿、查看原因或重提。每个版本都须审批。
- 只有社区 `admin` 可通过管理中心进入 `/plugins/review`。检查作者、版本、权限、域名、截图、源码和新旧文件差异后再批准。静态提示不保证代码安全。紧急下架会撤销该插件及历史版本并发出停用公告，已公开的 GitHub 文件仍可能被下载。
- 上传限制为普通 ZIP 或 .nowen-plugin，压缩前后均不超过 4 MB，最多 200 项。仅处理包含入口的自包含 V2 脚本及零权限声明式资源。社区分配账号专属 ID 和 community 发布者，规范化后重新打包，原始 ZIP 永不公开。
- D1 存储稿件、状态、内容摘要和审计记录。R2 的 `plugins/` 必须保持私有，不能为桶配置公共读取。只允许通过 Worker 的鉴权路由读取文件。审核后只有规范化包会交给发布任务。

### 首次启用和故障处理

1. 合并前备份生产 D1，核对备份可读、检查待执行迁移。在副本验证 `migrations/0006_plugin_market.sql` 后再应用到目标 D1。此迁移重建通知表以扩充类型并保留通知及已读状态。生产自动部署不会代为迁移。
2. 在 Worker 与 `cropflre/nowen-plugin-registry` 的 GitHub Actions 中分别配置同一个随机 Secret `PLUGIN_QUEUE_TOKEN`（建议 32 字节随机值转十六进制）。仅写入密钥管理器，不使用前端变量。按 Registry 的 CONTRIBUTING 配置独立社区签名私钥。邮件提醒沿用 `MODERATION_QQ_SMTP`。
3. 先部署社区，再启用 Registry 的社区工作流。使用自己有权公开的测试稿验收。审批前用匿名会话核对不可见，审批后确认签名索引、扩展中心卡片、安装校验、通知及更新重审。合并社区 main 将触发生产部署。
4. 发布中或下架中如果长期未完成，查看 Registry 的“社区插件发布”和 deploy-pages 两个工作流。系统按任务 ID、包摘要、阶段和重试次数核对回执。修复配置后可从 Actions 手动触发重试，不要手动改成已发布。回滚时先暂停发布任务，再回退 Worker，保留 D1 和 R2 稿件。
