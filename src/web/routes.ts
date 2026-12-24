import { Router, type Request, type Response } from 'express';
import type { AppDeps } from '../app.js';
import { login, type LoginDeps } from '../auth/login.js';
import { deleteSessionsForUser } from '../auth/session.js';
import { mcpUrl } from '../config.js';
import { encryptSecret } from '../crypto.js';
import { listActiveGrants, revokeUserGrant } from '../db/oauth.js';
import {
  deleteUser, findUserByEmail, mailboxesOf, normalizeEmail, serverSettingsOf, setOwner, setPermissionLevel, updateSmtpSettings, type User,
} from '../db/users.js';
import { GuardError } from '../guard.js';
import { log } from '../log.js';
import type { MailServerSettings, PermissionLevel, Security } from '../types.js';
import { csrfToken, verifyCsrf } from './csrf.js';
import { LEVELS } from './levels.js';
import { requireUser, safeNext } from './middleware.js';

type Body = Record<string, string | undefined>;
const SECURITIES: Security[] = ['tls', 'starttls', 'none'];

const MAX_MAILBOXES = 10;

const isPort = (n: number) => Number.isInteger(n) && n > 0 && n < 65536;
const isSecurity = (s: string | undefined): s is Security => SECURITIES.includes(s as Security);

function parseManual(b: Body): MailServerSettings | undefined {
  const imapPort = Number(b.imap_port);
  const smtpPort = Number(b.smtp_port);
  if (!b.imap_host?.trim() || !b.smtp_host?.trim() || !isPort(imapPort) || !isPort(smtpPort)) return undefined;
  if (!isSecurity(b.imap_security) || !isSecurity(b.smtp_security)) return undefined;
  return {
    imapHost: b.imap_host.trim(),
    imapPort,
    imapSecurity: b.imap_security,
    smtpHost: b.smtp_host.trim(),
    smtpPort,
    smtpSecurity: b.smtp_security,
    autoSavesSent: false,
  };
}

interface LoginView {
  email?: string;
  error?: string | null;
  needsSettings?: boolean;
  manual?: Body;
  next?: unknown;
  status?: number;
}

function renderLogin(req: Request, res: Response, view: LoginView): void {
  res.status(view.status ?? 200).render('login', {
    title: 'Sign in',
    csrf: csrfToken(req),
    next: safeNext(view.next ?? req.query.next, ''),
    email: view.email ?? '',
    error: view.error ?? null,
    needsSettings: view.needsSettings ?? false,
    manual: view.manual ?? {},
    deleted: req.query.deleted === '1',
  });
}

function renderSettings(deps: AppDeps, req: Request, res: Response, error: string | null = null, status = 200): void {
  const user = res.locals.user as User;
  res.status(status).render('settings', {
    title: 'Settings',
    user,
    csrf: csrfToken(req),
    connectorUrl: mcpUrl(deps.config).href,
    grants: listActiveGrants(deps.db, user.id, Date.now()),
    levels: LEVELS,
    mailboxes: mailboxesOf(deps.db, user.id).filter((m) => m.id !== user.id),
    saved: typeof req.query.saved === 'string' ? req.query.saved : null,
    welcome: req.query.welcome === '1',
    error,
  });
}

export function webRouter(deps: AppDeps): Router {
  const router = Router();
  const auth = requireUser(deps.db);
  const loginDeps: LoginDeps = {
    db: deps.db,
    config: deps.config,
    discover: deps.discover,
    verifyImap: deps.verifyImap,
    guard: deps.guard,
  };

  router.get('/', (req, res) => res.redirect(req.session.userId ? '/settings' : '/login'));

  router.get('/login', (req, res) => renderLogin(req, res, {}));

  router.post('/login', verifyCsrf, async (req, res) => {
    const body = req.body as Body;
    const manual = body.imap_host !== undefined ? parseManual(body) : undefined;
    if (body.imap_host !== undefined && !manual) {
      return renderLogin(req, res, { email: body.email, error: 'Check the server settings.', needsSettings: true, manual: body, next: body.next, status: 400 });
    }
    const result = await login(loginDeps, { email: body.email ?? '', password: body.password ?? '', ip: req.ip ?? 'unknown', manual });
    if (result.status === 'needs_settings') {
      return renderLogin(req, res, { email: body.email, error: result.message, needsSettings: true, next: body.next });
    }
    if (result.status === 'error') {
      return renderLogin(req, res, { email: body.email, error: result.message, needsSettings: Boolean(manual), manual: body, next: body.next, status: 400 });
    }
    const fallback = result.isNew ? '/settings?welcome=1' : '/settings';
    const next = safeNext(body.next, fallback);
    try {
      await deps.pool.close(result.user.id);
    } catch (err) {
      log('warn', 'closing cached mail connection failed', {
        userId: result.user.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await new Promise<void>((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
    req.session.userId = result.user.id;
    res.redirect(next);
  });

  router.post('/logout', verifyCsrf, (req, res, next) => {
    req.session.destroy((err) => (err ? next(err) : res.redirect('/login')));
  });

  router.get('/settings', auth, (req, res) => renderSettings(deps, req, res));

  router.post('/settings/permission', auth, verifyCsrf, (req, res) => {
    const level = (req.body as Body).level as PermissionLevel;
    if (!LEVELS.some((l) => l.value === level)) return renderSettings(deps, req, res, 'Choose a valid permission level.', 400);
    const user = res.locals.user as User;
    const requested = (req.body as Body).mailbox_id;
    const mailbox = requested === undefined ? user : mailboxesOf(deps.db, user.id).find((m) => String(m.id) === requested);
    if (!mailbox) return renderSettings(deps, req, res, 'That mailbox is not connected.', 400);
    setPermissionLevel(deps.db, mailbox.id, level);
    res.redirect('/settings?saved=permission');
  });

  router.post('/settings/smtp', auth, verifyCsrf, async (req, res) => {
    const user = res.locals.user as User;
    const b = req.body as Body;
    const smtpPort = Number(b.smtp_port);
    if (!b.smtp_host?.trim() || !isPort(smtpPort) || !isSecurity(b.smtp_security) || !b.smtp_username?.trim()) {
      return renderSettings(deps, req, res, 'Check the SMTP settings.', 400);
    }
    const smtp = { smtpHost: b.smtp_host.trim(), smtpPort, smtpSecurity: b.smtp_security };
    try {
      await deps.guard(user.email, { ...serverSettingsOf(user), ...smtp });
    } catch (err) {
      if (err instanceof GuardError) return renderSettings(deps, req, res, err.message, 400);
      throw err;
    }
    const smtpPasswordEnc =
      b.use_imap_password === 'on'
        ? null
        : b.smtp_password
          ? encryptSecret(deps.config.encryptionKey, b.smtp_password)
          : user.smtpPasswordEnc;
    updateSmtpSettings(deps.db, user.id, { ...smtp, smtpUsername: b.smtp_username.trim(), smtpPasswordEnc });
    res.redirect('/settings?saved=smtp');
  });

  router.post('/settings/mailboxes/add', auth, verifyCsrf, async (req, res) => {
    const owner = res.locals.user as User;
    const body = req.body as Body;
    const fail = (message: string) => renderSettings(deps, req, res, message, 400);
    const email = normalizeEmail(body.email ?? '');
    const level = body.level as PermissionLevel;
    if (!LEVELS.some((l) => l.value === level)) return fail('Choose a valid permission level.');
    if (owner.ownerId !== null) return fail('This mailbox was itself added to another account. Add mailboxes there.');
    if (email === owner.email) return fail('This is the mailbox you are signed in with.');
    const mine = mailboxesOf(deps.db, owner.id);
    const alreadyMine = mine.some((m) => m.email === email);
    if (!alreadyMine && mine.length >= MAX_MAILBOXES) return fail(`At most ${MAX_MAILBOXES} mailboxes per account.`);

    // Same checks and rate limits as a sign-in: only someone who knows the mailbox password can add it.
    const result = await login(loginDeps, { email, password: body.password ?? '', ip: req.ip ?? 'unknown' });
    if (result.status !== 'ok') return fail(result.message);
    await deps.pool.close(result.user.id).catch(() => undefined);
    if (!alreadyMine) {
      // Read again: another request may have linked it while the password was being checked.
      const mailbox = findUserByEmail(deps.db, email)!;
      const linkedElsewhere = mailbox.ownerId !== null && mailbox.ownerId !== owner.id;
      if (linkedElsewhere || mailboxesOf(deps.db, mailbox.id).length > 1) {
        return fail('This mailbox already belongs to another account here, or has mailboxes of its own.');
      }
      setOwner(deps.db, mailbox.id, owner.id);
      setPermissionLevel(deps.db, mailbox.id, level);
    }
    res.redirect('/settings?saved=mailbox');
  });

  router.post('/settings/mailboxes/remove', auth, verifyCsrf, async (req, res) => {
    const owner = res.locals.user as User;
    const mailbox = mailboxesOf(deps.db, owner.id).find((m) => m.id !== owner.id && String(m.id) === (req.body as Body).mailbox_id);
    if (!mailbox) return renderSettings(deps, req, res, 'That mailbox is not connected.', 400);
    await deps.pool.close(mailbox.id);
    if (listActiveGrants(deps.db, mailbox.id, Date.now()).length > 0) {
      setOwner(deps.db, mailbox.id, null); // It also has AI connections of its own, so keep it as a separate account.
    } else {
      deleteUser(deps.db, mailbox.id);
      deleteSessionsForUser(deps.db, mailbox.id);
    }
    res.redirect('/settings?saved=mailbox');
  });

  router.post('/settings/revoke', auth, verifyCsrf, (req, res) => {
    const grantId = (req.body as Body).grant_id;
    if (grantId) revokeUserGrant(deps.db, (res.locals.user as User).id, grantId, Date.now());
    res.redirect('/settings?saved=revoked');
  });

  router.post('/settings/delete', auth, verifyCsrf, async (req, res, next) => {
    const user = res.locals.user as User;
    const mailboxes = mailboxesOf(deps.db, user.id);
    await Promise.all(mailboxes.map((m) => deps.pool.close(m.id)));
    deleteUser(deps.db, user.id); // Also deletes the mailboxes added to it.
    mailboxes.forEach((m) => deleteSessionsForUser(deps.db, m.id));
    req.session.destroy((err) => (err ? next(err) : res.redirect('/login?deleted=1')));
  });

  return router;
}
