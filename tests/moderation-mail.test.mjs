import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverModerationReminder, notifyModeration } from '../src/worker/moderation-mail.ts';

function mockSmtp(replies) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const commands = [];
  let server;
  let closed = false;
  return {
    commands,
    readable: new ReadableStream({
      start(controller) {
        server = controller;
        server.enqueue(enc.encode('220 SMTP ready\r\n'));
      },
    }),
    writable: new WritableStream({
      write(chunk) {
        const reply = replies[commands.length];
        commands.push(dec.decode(chunk));
        assert.ok(reply, 'unexpected SMTP command');
        for (const part of [].concat(reply)) server.enqueue(enc.encode(part));
      },
    }),
    async close() { closed = true; },
    get closed() { return closed; },
  };
}

const mailbox = { address: '12345@qq.com', authorizationCode: 'fixture-only-code' };

test('sends a UTF-8 reminder to the configured mailbox and waits for acceptance', async () => {
  const server = mockSmtp([
    ['250-hello\r\n250-AUTH LO', 'GIN\r\n250 SIZE 1024\r\n'],
    '334 username\r\n', '334 password\r\n', '235 authenticated\r\n', '250 sender OK\r\n',
    '250 recipient OK\r\n', '354 send message\r\n', '250 message accepted\r\n',
  ]);

  await deliverModerationReminder(server, mailbox, 'reply');
  assert.deepEqual(server.commands.slice(0, 7), [
    'EHLO community.nowen.cn\r\n',
    'AUTH LOGIN\r\n',
    btoa(mailbox.address) + '\r\n',
    btoa(mailbox.authorizationCode) + '\r\n',
    'MAIL FROM:<12345@qq.com>\r\n',
    'RCPT TO:<12345@qq.com>\r\n',
    'DATA\r\n',
  ]);
  const [headers, body] = server.commands[7].split('\r\n\r\n');
  const subject = /Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(headers)?.[1];
  assert.equal(Buffer.from(subject, 'base64').toString('utf8'), '弄文社区有新回复待审核');
  assert.match(Buffer.from(body.split('\r\n.\r\n')[0], 'base64').toString('utf8'), /https:\/\/community\.nowen\.cn\/admin/);
  assert.doesNotMatch(server.commands[7], /fixture-only-code/);
  assert.ok(server.closed);
});

test('stops on rejected authentication without exposing the SMTP reply', async () => {
  const server = mockSmtp([
    '250 ready\r\n', '334 username\r\n', '334 password\r\n', '535 fixture-only-code rejected\r\n',
  ]);
  await assert.rejects(deliverModerationReminder(server, mailbox, 'topic'), { message: 'smtp_535' });
  assert.equal(server.commands.length, 4);
  assert.ok(server.closed);
});

test('an unconfigured environment does not open an SMTP connection', async () => {
  await notifyModeration({}, 'topic');
});
