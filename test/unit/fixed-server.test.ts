import { describe, expect, it } from 'vitest';
import { fixedServerFor, loadConfig } from '../../src/config.js';
import { guardMailSettings } from '../../src/guard.js';
import { testConfig, testEnv } from '../helpers/config.js';

const env = { MAIL_IMAP_SERVER: 'imap.example.com:993', MAIL_SMTP_SERVER: 'smtp.example.com:465' };
const lookup = async () => [{ address: '93.184.216.34' }];

describe('fixed mail server', () => {
  it('is off by default', () => expect(testConfig().mailServer).toBeNull());

  it.each([
    [{ MAIL_IMAP_SERVER: env.MAIL_IMAP_SERVER }],
    [{ ...env, MAIL_SMTP_SERVER: 'smtp.example.com' }],
    [{ ...env, MAIL_SMTP_SERVER: 'smtp.example.com:70000' }],
    [{ ...env, MAIL_IMAP_SERVER: 'https://x:993' }],
  ])('rejects %o', (bad) => expect(() => loadConfig(testEnv(bad))).toThrow());

  it('accepts exactly the configured server', async () => {
    const config = testConfig(env);
    await expect(guardMailSettings(config, 'a@x.org', config.mailServer!, lookup)).resolves.toEqual({
      imap: '93.184.216.34', smtp: '93.184.216.34',
    });
  });

  it.each([
    [{ smtpHost: 'smtp.attacker.net' }],
    [{ smtpPort: 25 }],
    [{ smtpSecurity: 'starttls' as const }],
    [{ imapHost: 'imap.attacker.net' }],
  ])('refuses to send the password elsewhere: %o', async (change) => {
    const config = testConfig(env);
    await expect(guardMailSettings(config, 'a@x.org', { ...config.mailServer!, ...change }, lookup)).rejects.toThrow('administrator');
  });
});

describe('servers per domain or address', () => {
  const overrides = {
    ...env,
    ALLOWED_EMAIL_DOMAINS: 'example.com,me@other.org',
    ALLOWED_IMAP_HOSTS: 'imap.example.com,imap.other.net',
    MAIL_SERVER_OVERRIDES: 'Me@Other.org imap.other.net:993 smtp.other.net:465, shop.example imap.shop.example:993 smtp.shop.example:465',
  };
  const config = testConfig(overrides);

  it('prefers the address, then the domain, then the default', () => {
    expect(fixedServerFor(config, 'ME@other.org')?.smtpHost).toBe('smtp.other.net');
    expect(fixedServerFor(config, 'a@shop.example')?.imapHost).toBe('imap.shop.example');
    expect(fixedServerFor(config, 'a@example.com')?.imapHost).toBe('imap.example.com');
    expect(fixedServerFor(testConfig(), 'a@example.com')).toBeNull();
  });

  it('never sends a password to the server of another provider', async () => {
    const own = fixedServerFor(config, 'me@other.org')!;
    const standard = config.mailServer!;
    await expect(guardMailSettings(config, 'me@other.org', own, lookup)).resolves.toBeDefined();
    await expect(guardMailSettings(config, 'a@example.com', standard, lookup)).resolves.toBeDefined();
    await expect(guardMailSettings(config, 'me@other.org', standard, lookup)).rejects.toThrow('administrator');
    await expect(guardMailSettings(config, 'a@example.com', own, lookup)).rejects.toThrow('administrator');
    await expect(guardMailSettings(config, 'a@example.com', { ...standard, smtpHost: own.smtpHost }, lookup)).rejects.toThrow('administrator');
    await expect(guardMailSettings(config, 'someone@other.org', own, lookup)).rejects.toThrow('not allowed');
  });

  it.each(['me@other.org', 'me@other.org imap.x.org:993', 'nonsense imap.x.org:993 smtp.x.org:465', 'x.org imap.x.org smtp.x.org:465',
    'x.org imap.x.org:993 smtp.x.org:465, X.org imap.y.org:993 smtp.y.org:465'])('rejects "%s"', (value) => {
    expect(() => loadConfig(testEnv({ MAIL_SERVER_OVERRIDES: value }))).toThrow('MAIL_SERVER_OVERRIDES');
  });
});
