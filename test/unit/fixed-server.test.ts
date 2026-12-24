import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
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
