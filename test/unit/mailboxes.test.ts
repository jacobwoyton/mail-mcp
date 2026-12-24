import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { insertClient, insertToken } from '../../src/db/oauth.js';
import { findUserByEmail, findUserById, mailboxesOf, setOwner, setPermissionLevel } from '../../src/db/users.js';
import type { MailPool } from '../../src/mail/pool.js';
import { defaultSmtpFactory } from '../../src/mail/smtp.js';
import { registerTools } from '../../src/mcp/tools.js';
import { csrfFrom, signIn, testApp, type Agent } from '../helpers/app.js';
import { testConfig } from '../helpers/config.js';
import { createTestUser, testDb } from '../helpers/db.js';

async function post(agent: Agent, path: string, fields: Record<string, string>) {
  const page = await agent.get('/settings');
  return agent.post(path).type('form').send({ _csrf: csrfFrom(page.text), ...fields });
}
const add = (agent: Agent, email: string, password = 'right', level = 'read') =>
  post(agent, '/settings/mailboxes/add', { email, password, level });

async function setup() {
  const { app, deps } = testApp();
  const agent = request.agent(app);
  await signIn(agent);
  return { app, db: deps.db, agent, alice: findUserByEmail(deps.db, 'alice@x.org')! };
}

describe('adding mailboxes', () => {
  it('links a mailbox with its own permission level', async () => {
    const { db, agent, alice } = await setup();
    expect((await add(agent, 'Info@x.org')).headers.location).toBe('/settings?saved=mailbox');
    expect(mailboxesOf(db, alice.id).map((m) => [m.email, m.permissionLevel])).toEqual([['alice@x.org', 'draft'], ['info@x.org', 'read']]);
    expect((await agent.get('/settings')).text).toContain('info@x.org');
  });

  it('needs the mailbox password, a CSRF token and a session', async () => {
    const { app, db, agent, alice } = await setup();
    expect((await add(agent, 'info@x.org', 'wrong')).status).toBe(400);
    expect((await agent.post('/settings/mailboxes/add').type('form').send({ email: 'info@x.org', password: 'right', level: 'read' })).status).toBe(403);
    expect((await request(app).post('/settings/mailboxes/add').type('form').send({ email: 'info@x.org' })).headers.location).toMatch(/^\/login/);
    expect(mailboxesOf(db, alice.id)).toHaveLength(1);
    expect(findUserByEmail(db, 'info@x.org')).toBeUndefined();
  });

  it('cannot take a mailbox from another account, nest accounts or add itself', async () => {
    const { app, db, agent, alice } = await setup();
    const bob = request.agent(app);
    await signIn(bob, 'bob@x.org');
    await add(bob, 'info@x.org');
    expect((await add(agent, 'info@x.org')).status).toBe(400);
    expect((await add(agent, 'bob@x.org')).status).toBe(400);
    expect((await add(agent, 'alice@x.org')).status).toBe(400);
    const info = request.agent(app);
    await signIn(info, 'info@x.org');
    expect((await add(info, 'new@x.org')).status).toBe(400);
    expect(mailboxesOf(db, alice.id)).toHaveLength(1);
  });

  it('adding it again refreshes the password but keeps the level', async () => {
    const { db, agent } = await setup();
    await add(agent, 'info@x.org', 'right', 'read');
    await add(agent, 'info@x.org', 'right', 'full');
    expect(findUserByEmail(db, 'info@x.org')?.permissionLevel).toBe('read');
  });

  it('changes levels only for own mailboxes', async () => {
    const { db, agent } = await setup();
    await add(agent, 'info@x.org');
    const stranger = createTestUser(db);
    const info = findUserByEmail(db, 'info@x.org')!;
    expect((await post(agent, '/settings/permission', { mailbox_id: String(stranger.id), level: 'full' })).status).toBe(400);
    expect((await post(agent, '/settings/mailboxes/remove', { mailbox_id: String(stranger.id) })).status).toBe(400);
    await post(agent, '/settings/permission', { mailbox_id: String(info.id), level: 'full' });
    expect(findUserById(db, stranger.id)?.permissionLevel).toBe('draft');
    expect(findUserById(db, info.id)?.permissionLevel).toBe('full');
    expect(findUserByEmail(db, 'alice@x.org')?.permissionLevel).toBe('draft');
  });

  it('removing deletes the credentials, unless the mailbox has AI connections of its own', async () => {
    const { db, agent } = await setup();
    await add(agent, 'info@x.org');
    await add(agent, 'shop@x.org');
    const shop = findUserByEmail(db, 'shop@x.org')!;
    insertClient(db, { client_id: 'c', redirect_uris: ['https://claude.ai/cb'] });
    insertToken(db, { tokenHash: 'h', kind: 'refresh', grantId: 'g', clientId: 'c', userId: shop.id, scopes: [], createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
    await post(agent, '/settings/mailboxes/remove', { mailbox_id: String(findUserByEmail(db, 'info@x.org')!.id) });
    await post(agent, '/settings/mailboxes/remove', { mailbox_id: String(shop.id) });
    expect(findUserByEmail(db, 'info@x.org')).toBeUndefined();
    expect(findUserById(db, shop.id)?.ownerId).toBeNull();
  });

  it('deleting the main account deletes the added credentials too', async () => {
    const { db, agent } = await setup();
    await add(agent, 'info@x.org');
    await post(agent, '/settings/delete', {});
    expect(db.prepare('SELECT count(*) AS n FROM users').get()).toEqual({ n: 0 });
  });
});

describe('tools with several mailboxes', () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;

  function tools() {
    const db = testDb();
    const main = createTestUser(db, { email: 'main@x.org', permissionLevel: 'full' });
    const second = createTestUser(db, { email: 'second@x.org', permissionLevel: 'read' });
    const stranger = createTestUser(db, { email: 'stranger@x.org' });
    setOwner(db, second.id, main.id);
    const used: string[] = [];
    const pool = {
      withImap: async (user: { email: string }) => {
        used.push(user.email);
        if (user.email === 'second@x.org') throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
        return { folder: 'INBOX', messages: [], nextCursor: null };
      },
    } as unknown as MailPool;
    const handlers = new Map<string, Handler>();
    const fake = { registerTool: (name: string, _c: unknown, cb: Handler) => handlers.set(name, cb) } as unknown as McpServer;
    registerTools(fake, { db, config: testConfig(), pool, smtpFactory: defaultSmtpFactory, userId: main.id }, 'full');
    const call = async (name: string, args: Record<string, unknown> = {}) => (await handlers.get(name)!(args)).content[0].text;
    return { db, main, second, stranger, used, call };
  }

  it('lists only the own mailboxes', async () => {
    const text = await tools().call('list_accounts');
    expect(JSON.parse(text).map((a: { account: string }) => a.account)).toEqual(['main@x.org', 'second@x.org']);
  });

  it('never guesses a mailbox outside of search and never reaches a stranger', async () => {
    const t = tools();
    for (const name of ['list_folders', 'get_message', 'move_messages', 'send_email', 'delete_messages', 'create_draft', 'set_flags']) {
      expect(await t.call(name)).toMatch(/^INVALID_INPUT: Several mailboxes.*main@x\.org, second@x\.org/);
      const other = await t.call(name, { account: 'stranger@x.org' });
      expect(other).toMatch(/^INVALID_INPUT: That mailbox is not connected/);
    }
    expect(await t.call('search_messages', { account: 'stranger@x.org' })).toMatch(/^INVALID_INPUT/);
    expect(t.used).toEqual([]);
  });

  it('applies the level of the chosen mailbox, not the highest one', async () => {
    const t = tools();
    for (const name of ['send_email', 'delete_messages', 'move_messages', 'create_draft', 'set_flags']) {
      expect(await t.call(name, { account: 'second@x.org' })).toMatch(/^PERMISSION_DENIED.*second@x\.org is "read"/);
    }
    setPermissionLevel(t.db, t.main.id, 'read');
    expect(await t.call('send_email', { account: 'main@x.org' })).toMatch(/^PERMISSION_DENIED/);
    expect(t.used).toEqual([]);
  });

  it('searches all mailboxes and reports a failing one next to the others', async () => {
    const t = tools();
    const text = await t.call('search_messages');
    expect(t.used).toEqual(['main@x.org', 'second@x.org']);
    expect(text).toContain('"next_cursor": null');
    expect(text).toContain('UPSTREAM_UNAVAILABLE');
    expect(await t.call('search_messages', { cursor: '5' })).toMatch(/^INVALID_INPUT/);
  });
});
