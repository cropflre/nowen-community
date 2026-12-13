import type { CommunityBindings } from './security';

type PendingContent = 'topic' | 'reply' | 'plugin' | 'storage';
type Mailbox = { address: string; authorizationCode: string };
type SmtpSocket = {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
};

const encoder = new TextEncoder();

function parseMailbox(secret: string): Mailbox {
  const config = JSON.parse(secret) as Partial<Mailbox> | null;
  const address = typeof config?.address === 'string' ? config.address.trim() : '';
  const authorizationCode = typeof config?.authorizationCode === 'string' ? config.authorizationCode.trim() : '';
  if (!/^[a-z\d][a-z\d._-]{0,63}@(qq\.com|foxmail\.com)$/i.test(address) || !authorizationCode) {
    throw new Error('invalid_moderation_mailbox');
  }
  return { address, authorizationCode };
}

function base64(value: string) {
  return btoa(Array.from(encoder.encode(value), byte => String.fromCharCode(byte)).join(''));
}

function formatReminder(address: string, kind: PendingContent) {
  const label = kind === 'topic' ? '帖子' : kind === 'plugin' ? '插件' : '回复';
  const subject = base64(kind === 'storage' ? '弄文社区存储已达到 1 GB' : '弄文社区有新' + label + '待审核');
  const body = base64(kind === 'storage' ? '社区文件占用达到 1 GB，请登录管理中心检查存储用量。\r\nhttps://community.nowen.cn/admin' : '弄文社区收到一条需要审核的' + label + '。\r\n\r\n登录管理中心处理：https://community.nowen.cn/admin\r\n');
  return [
    'From: ' + address,
    'To: ' + address,
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <' + crypto.randomUUID() + '@community.nowen.cn>',
    'Subject: =?UTF-8?B?' + subject + '?=',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    ...(body.match(/.{1,76}/g) ?? []),
    '.',
  ].join('\r\n') + '\r\n';
}

export async function deliverModerationReminder(socket: SmtpSocket, mailbox: Mailbox, kind: PendingContent) {
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const decoder = new TextDecoder();
  let buffer = '';
  let timeout: ReturnType<typeof setTimeout> | undefined;

  async function expectReply(...expected: number[]) {
    let bytesRead = 0;
    for (;;) {
      const lineEnd = buffer.indexOf('\r\n');
      if (lineEnd === -1) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('smtp_disconnected');
        bytesRead += chunk.value.byteLength;
        if (bytesRead > 16384) throw new Error('smtp_reply_too_large');
        buffer += decoder.decode(chunk.value, { stream: true });
        continue;
      }
      const line = buffer.slice(0, lineEnd);
      buffer = buffer.slice(lineEnd + 2);
      const match = /^(\d{3})([ -]|$)/.exec(line);
      if (!match) throw new Error('smtp_invalid_reply');
      const status = Number(match[1]);
      if (!expected.includes(status)) throw new Error('smtp_' + status);
      if (match[2] !== '-') return;
    }
  }

  async function command(line: string, ...expected: number[]) {
    await writer.write(encoder.encode(line + '\r\n'));
    await expectReply(...expected);
  }

  async function deliver() {
    await expectReply(220);
    await command('EHLO community.nowen.cn', 250);
    await command('AUTH LOGIN', 334);
    await command(base64(mailbox.address), 334);
    await command(base64(mailbox.authorizationCode), 235);
    await command('MAIL FROM:<' + mailbox.address + '>', 250);
    await command('RCPT TO:<' + mailbox.address + '>', 250, 251);
    await command('DATA', 354);
    await writer.write(encoder.encode(formatReminder(mailbox.address, kind)));
    await expectReply(250);
  }

  try {
    // 给 Worker 的后台执行窗口留出余量，避免 SMTP 卡住。
    await Promise.race([
      deliver(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('smtp_timeout')), 12000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    writer.releaseLock();
    reader.releaseLock();
    void socket.close().catch(() => {});
  }
}

export async function notifyModeration(env: CommunityBindings, kind: PendingContent) {
  if (!env.MODERATION_QQ_SMTP) return;
  try {
    const mailbox = parseMailbox(env.MODERATION_QQ_SMTP);
    const { connect } = await import('cloudflare:sockets');
    const socket = connect({ hostname: 'smtp.qq.com', port: 465 }, { secureTransport: 'on', allowHalfOpen: false });
    void socket.opened.catch(() => {});
    void socket.closed.catch(() => {});
    await deliverModerationReminder(socket, mailbox, kind);
    console.info('community_moderation_mail_accepted', kind);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const reason = /^(?:invalid_moderation_mailbox|smtp_(?:\d{3}|disconnected|invalid_reply|reply_too_large|timeout))$/.test(message)
      ? message : 'smtp_connection_failed';
    console.error('community_moderation_mail_failed', kind, reason);
  }
}
