import nodemailer, { type Transporter } from 'nodemailer';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface Mailer {
  send(message: EmailMessage): Promise<void>;
}

/** The login a mail provider gives out. */
export interface SmtpLogin {
  host: string;
  port: number;
  user: string;
  password: string;
}

/** A provider that does not answer must not hold up the queue: the job is retried later. */
const TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000 };

/** SMTP mailer: SendPulse in production, Mailpit in development. */
export class SmtpMailer implements Mailer {
  private readonly transporter: Transporter;

  constructor(
    smtp: string | SmtpLogin,
    private readonly from: string,
  ) {
    this.transporter = nodemailer.createTransport(
      typeof smtp === 'string'
        ? { url: smtp, ...TIMEOUTS }
        : {
            host: smtp.host,
            port: smtp.port,
            // 465 is encrypted from the first byte; elsewhere the login waits for STARTTLS.
            secure: smtp.port === 465,
            requireTLS: smtp.port !== 465,
            auth: { user: smtp.user, pass: smtp.password },
            ...TIMEOUTS,
          },
    );
  }

  /** Connects and signs in without sending anything. */
  async verify(): Promise<void> {
    await this.transporter.verify();
  }

  async send(message: EmailMessage): Promise<void> {
    await this.transporter.sendMail({ from: this.from, ...message });
  }
}

/** Test double that keeps messages in memory. */
export class MemoryMailer implements Mailer {
  readonly sent: EmailMessage[] = [];

  async send(message: EmailMessage): Promise<void> {
    this.sent.push(message);
  }
}
