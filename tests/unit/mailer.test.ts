import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { SmtpMailer } from '../../src/integrations/email/mailer.js';

describe('SMTP login', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  it('never sends the password when the server offers no TLS', async () => {
    const received: string[] = [];
    server = createServer((socket: Socket) => {
      socket.on('error', () => undefined);
      socket.write('220 test ESMTP\r\n');
      socket.on('data', (chunk) => {
        received.push(chunk.toString());
        const reply = /^EHLO/i.test(chunk.toString())
          ? '250-test\r\n250 AUTH PLAIN LOGIN'
          : '502 no';
        socket.write(`${reply}\r\n`);
      });
    });
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const mailer = new SmtpMailer(
      { host: '127.0.0.1', port, user: 'me', password: 'hemmelig' },
      'Test <no-reply@example.dk>',
    );
    await expect(
      mailer.send({ to: 'a@example.dk', subject: 'Hej', text: 'Hej' }),
    ).rejects.toThrow();
    expect(received.join('')).toMatch(/EHLO/i);
    expect(received.join('')).not.toMatch(/AUTH|MAIL FROM/i);
  });
});
