import type { MailServerSettings } from './types.js';

export interface Config {
  publicUrl: URL;
  encryptionKey: Buffer;
  sessionSecret: string;
  allowedEmailDomains: string[];
  allowedImapHosts: string[];
  /** When set, every account uses exactly this server (implicit TLS) and auto-discovery is never used. */
  mailServer: MailServerSettings | null;
  /** Fixed servers for single domains or addresses (lower case); these win over mailServer. */
  mailServerOverrides: Map<string, MailServerSettings>;
  allowPrivateHosts: boolean;
  defaultSendLimitPerHour: number;
  dataDir: string;
  port: number;
  isProduction: boolean;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function positiveInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`${name} must be a positive integer`);
  return n;
}

function hostPort(name: string, value: string): { host: string; port: number } {
  const match = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?):(\d{1,5})$/i.exec(value.trim());
  const port = Number(match?.[2]);
  if (!match || port < 1 || port > 65535) throw new ConfigError(`${name} must look like mail.example.com:993`);
  return { host: match[1].toLowerCase(), port };
}

function fixedMailServer(env: NodeJS.ProcessEnv): MailServerSettings | null {
  if (!env.MAIL_IMAP_SERVER && !env.MAIL_SMTP_SERVER) return null;
  if (!env.MAIL_IMAP_SERVER || !env.MAIL_SMTP_SERVER) {
    throw new ConfigError('Set MAIL_IMAP_SERVER and MAIL_SMTP_SERVER together');
  }
  return tlsServer(hostPort('MAIL_IMAP_SERVER', env.MAIL_IMAP_SERVER), hostPort('MAIL_SMTP_SERVER', env.MAIL_SMTP_SERVER));
}

/** Entries like "example.org imap.example.org:993 smtp.example.org:465", separated by commas. */
function serverOverrides(value: string | undefined): Map<string, MailServerSettings> {
  const name = 'MAIL_SERVER_OVERRIDES';
  const overrides = new Map<string, MailServerSettings>();
  for (const entry of list(value)) {
    const [who, imap, smtp, ...rest] = entry.split(/\s+/);
    if (!smtp || rest.length) throw new ConfigError(`${name}: each entry needs a domain or address, an IMAP server and an SMTP server`);
    if (!/^([^@\s]+@)?[a-z0-9.-]+\.[a-z0-9-]+$/.test(who)) throw new ConfigError(`${name}: "${who}" is not a domain or email address`);
    if (overrides.has(who)) throw new ConfigError(`${name}: "${who}" is listed twice`);
    overrides.set(who, tlsServer(hostPort(name, imap), hostPort(name, smtp)));
  }
  return overrides;
}

/** The server this address must use: its own entry, its domain's entry, then the default; null means auto-discovery. */
export function fixedServerFor(config: Config, email: string): MailServerSettings | null {
  const address = email.trim().toLowerCase();
  const domain = address.slice(address.lastIndexOf('@') + 1);
  return config.mailServerOverrides.get(address) ?? config.mailServerOverrides.get(domain) ?? config.mailServer;
}

function tlsServer(imap: { host: string; port: number }, smtp: { host: string; port: number }): MailServerSettings {
  return {
    imapHost: imap.host, imapPort: imap.port, imapSecurity: 'tls',
    smtpHost: smtp.host, smtpPort: smtp.port, smtpSecurity: 'tls', autoSavesSent: false,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const nodeEnv = env.NODE_ENV ?? 'production';
  const isProduction = nodeEnv !== 'development' && nodeEnv !== 'test';

  if (!env.PUBLIC_URL) throw new ConfigError('PUBLIC_URL is required');
  let publicUrl: URL;
  try {
    publicUrl = new URL(env.PUBLIC_URL);
  } catch {
    throw new ConfigError('PUBLIC_URL must be a valid URL');
  }
  if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
    throw new ConfigError('PUBLIC_URL must not contain a path (use the origin, e.g. https://mail.example.com)');
  }
  if (isProduction && publicUrl.protocol !== 'https:') {
    throw new ConfigError('PUBLIC_URL must use https:// in production');
  }

  if (!env.ENCRYPTION_KEY) throw new ConfigError('ENCRYPTION_KEY is required (32 random bytes, base64)');
  const encryptionKey = Buffer.from(env.ENCRYPTION_KEY, 'base64');
  if (encryptionKey.length !== 32) throw new ConfigError('ENCRYPTION_KEY must decode to exactly 32 bytes');

  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
    throw new ConfigError('SESSION_SECRET is required (at least 32 characters)');
  }

  const allowedEmailDomains = list(env.ALLOWED_EMAIL_DOMAINS);
  const allowedImapHosts = list(env.ALLOWED_IMAP_HOSTS);
  if (allowedEmailDomains.length === 0 && allowedImapHosts.length === 0) {
    throw new ConfigError(
      'Set ALLOWED_EMAIL_DOMAINS or ALLOWED_IMAP_HOSTS (ALLOWED_IMAP_HOSTS=* allows any public mail server)',
    );
  }

  return {
    publicUrl,
    encryptionKey,
    sessionSecret: env.SESSION_SECRET,
    allowedEmailDomains,
    allowedImapHosts,
    mailServer: fixedMailServer(env),
    mailServerOverrides: serverOverrides(env.MAIL_SERVER_OVERRIDES),
    allowPrivateHosts: env.ALLOW_PRIVATE_HOSTS === 'true',
    defaultSendLimitPerHour: positiveInt('DEFAULT_SEND_LIMIT_PER_HOUR', env.DEFAULT_SEND_LIMIT_PER_HOUR, 20),
    dataDir: env.DATA_DIR || '/data',
    port: positiveInt('PORT', env.PORT, 3000),
    isProduction,
  };
}

export function mcpUrl(config: Config): URL {
  return new URL('/mcp', config.publicUrl);
}

export function signInUrl(config: Config): string {
  return new URL('/login', config.publicUrl).href;
}
