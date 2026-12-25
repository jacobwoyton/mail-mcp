import { promises as dns } from 'node:dns';
import { isIPv4 } from 'node:net';
import ipaddr from 'ipaddr.js';
import { fixedServerFor, type Config } from './config.js';
import { serverSettingsOf, type User } from './db/users.js';
import { PRESETS } from './discovery/presets.js';
import type { MailServerSettings, SettingsSource } from './types.js';

export class GuardError extends Error {
  override name = 'GuardError';
}

export type LookupAll = (host: string) => Promise<{ address: string }[]>;

const defaultLookup: LookupAll = (host) => dns.lookup(host, { all: true });

/**
 * Both allowlists must pass: a set ALLOWED_EMAIL_DOMAINS restricts who may sign in, and a set
 * ALLOWED_IMAP_HOSTS (other than "*") restricts which servers they may use. An empty list does not restrict.
 */
export function isAllowed(config: Config, email: string, imapHost: string): boolean {
  const host = imapHost.toLowerCase();
  const hosts = config.allowedImapHosts;
  const hostOk = hosts.length === 0 || hosts.includes('*') || hosts.includes(host);
  return isEmailAllowed(config, email) && hostOk;
}

/** The ALLOWED_EMAIL_DOMAINS half of isAllowed. An entry containing '@' allows exactly that address. */
export function isEmailAllowed(config: Config, email: string): boolean {
  const domains = config.allowedEmailDomains;
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  return domains.length === 0 || domains.includes(domain) || domains.includes(email.trim().toLowerCase());
}

/** True when ALLOWED_IMAP_HOSTS names this host; the "*" wildcard does not count. */
export function isListedImapHost(config: Config, imapHost: string): boolean {
  return config.allowedImapHosts.includes(imapHost.toLowerCase());
}

/**
 * Whether an account's stored IMAP server may receive the account owner's password. Discovered settings come from
 * the domain itself. Hand-entered ones are trusted only for servers the administrator listed by name: otherwise
 * whoever signs in first with an address decides where its real owner's password is sent. Legacy accounts (created
 * before the source was recorded) are trusted here only when they match a built-in preset or a listed server.
 */
export function isTrustedServer(config: Config, email: string, imapHost: string, source: SettingsSource): boolean {
  if (source === 'discovered' || isListedImapHost(config, imapHost)) return true;
  if (source === 'manual') return false;
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  return Object.hasOwn(PRESETS, domain) && PRESETS[domain].imapHost === imapHost.toLowerCase();
}

export function isPublicAddress(addr: string): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(addr);
  } catch {
    return false;
  }
  if (parsed.kind() === 'ipv6' && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) {
    parsed = (parsed as ipaddr.IPv6).toIPv4Address();
  }
  return parsed.range() === 'unicast';
}

/** Resolves a host, requires every address to be public, and returns the one to connect to (IPv4 preferred). */
async function vetPublicHost(host: string, lookup: LookupAll): Promise<string> {
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new GuardError(`Could not resolve ${host}.`);
  }
  if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) {
    throw new GuardError(`${host} resolves to a private or reserved address, which this instance does not allow.`);
  }
  return (addresses.find((a) => isIPv4(a.address)) ?? addresses[0]).address;
}

/**
 * Addresses the guard vetted. Connections must use these instead of resolving the hostname again: a second DNS
 * answer could point somewhere private (DNS rebinding). Empty when private hosts are allowed and nothing was checked.
 */
export interface PinnedAddresses {
  imap?: string;
  smtp?: string;
}

/** The stored password goes to the IMAP and the SMTP server, so with a fixed server both must match exactly. */
function usesMailServer(fixed: MailServerSettings, s: MailServerSettings): boolean {
  return (
    s.imapHost.toLowerCase() === fixed.imapHost && s.imapPort === fixed.imapPort && s.imapSecurity === fixed.imapSecurity &&
    s.smtpHost.toLowerCase() === fixed.smtpHost && s.smtpPort === fixed.smtpPort && s.smtpSecurity === fixed.smtpSecurity
  );
}

export async function guardMailSettings(
  config: Config,
  email: string,
  settings: MailServerSettings,
  lookup: LookupAll = defaultLookup,
): Promise<PinnedAddresses> {
  if (!isAllowed(config, email, settings.imapHost)) {
    throw new GuardError('This mail server is not allowed on this instance. Ask the administrator.');
  }
  const fixed = fixedServerFor(config, email);
  if (fixed && !usesMailServer(fixed, settings)) {
    throw new GuardError('This address may only use the mail server set by the administrator.');
  }
  if (config.allowPrivateHosts) return {};
  if (settings.imapSecurity === 'none' || settings.smtpSecurity === 'none') {
    throw new GuardError('Unencrypted mail connections are not allowed on this instance.');
  }
  const imap = await vetPublicHost(settings.imapHost, lookup);
  const smtp = settings.smtpHost === settings.imapHost ? imap : await vetPublicHost(settings.smtpHost, lookup);
  return { imap, smtp };
}

/** Checks a stored account before a new mail connection: its server must be trusted and pass guardMailSettings. */
export async function guardStoredUser(config: Config, user: User, lookup: LookupAll = defaultLookup): Promise<PinnedAddresses> {
  if (!isTrustedServer(config, user.email, user.imapHost, user.settingsSource)) {
    throw new GuardError("This account's mail server is not approved on this instance. Ask the user to sign in again.");
  }
  return guardMailSettings(config, user.email, serverSettingsOf(user), lookup);
}
