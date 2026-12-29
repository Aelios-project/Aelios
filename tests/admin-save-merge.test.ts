import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { ADMIN_APP_SCRIPT } from '../src/api/admin/ui';

const same = (actual: unknown, expected: unknown) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
const helper = (slug: string, models: string[], more: object = {}) => ({ slug, keys: ['CHATBOX_API_KEY'], models, ...more });

/** An /admin page over one stored config that other clients can change behind its back. */
function page(config: any) {
  const server = { config, readFails: false, sent: [] as any[], onRead: () => {} };
  const app = runInNewContext(`${ADMIN_APP_SCRIPT}\nmemoryAdmin()`, {
    localStorage: { getItem: () => null, setItem() {} },
    location: { origin: 'https://aelios.test' }, URLSearchParams,
    document: { documentElement: { dataset: {} } },
    window: { setTimeout() {}, confirm: () => true }
  });
  app.icons = () => {};
  app.apiKey = 'owner';
  app.request = async (path: string, options: any = {}) => {
    if (path === '/api/gateway/env') return { groups: [], secrets: [] };
    if (path !== '/api/gateway/config') return { data: [] };
    if (options.method === 'PATCH') {
      const patch = JSON.parse(options.body);
      server.sent.push(patch);
      server.config = { ...server.config, ...patch };
      return { ok: true, settings: {}, modelList: server.config.modelList || [] };
    }
    server.onRead();
    if (server.readFails) throw new Error('offline');
    return structuredClone(server.config);
  };
  return { app, server };
}

test('gwMerge adds only what appeared elsewhere and leaves its inputs alone', () => {
  const { app } = page({});
  const base = [helper('home', ['a', 'b']), helper('gone', ['x'])];
  const fresh = [helper('home', ['a', 'b', 'new']), helper('gone', ['x', 'y']), helper('zhilai', ['z'], { future: 1 })];
  const mine = [helper('house', ['a', 'mine'])];
  const before = JSON.stringify([base, fresh, mine]);
  const result = app.gwMerge(base, fresh, mine, ['home']);
  same(result.merged, [helper('house', ['a', 'mine', 'new']), helper('zhilai', ['z'], { future: 1 })]);
  assert.equal(JSON.stringify([base, fresh, mine]), before);
  // The same name added on both sides stays one assistant: the page's, with both sides' models.
  same(app.gwMerge([], [helper('n', ['theirs'], { namespace: 'theirs' })], [helper('n', ['mine'], { namespace: 'mine' })], ['']).merged,
    [helper('n', ['mine', 'theirs'], { namespace: 'mine' })]);
  // Merging never pushes a list over the limit that would refuse the whole save.
  const full = Array.from({ length: 63 }, (_, i) => `m${i}`);
  assert.equal(app.gwMerge([helper('n', [])], [helper('n', ['p', 'q'])], [helper('n', full)], ['n']).merged[0].models.length, 64);
});

test('saving a stale page keeps assistants and models added since, and shows them', async () => {
  const { app, server } = page({ identities: [helper('home', ['a', 'b']), helper('old', ['x'])], upstream: { address: 'https://up.test/v1' } });
  await app.gwLoad();
  server.config.identities = [helper('home', ['a', 'b', 'c']), helper('old', ['x', 'y']), helper('zhilai', ['z'], { namespace: 'zhilai', codingFilter: true })];
  app.gwIdentities.splice(1, 1);
  app.gwIdentities[0].modelsText = 'a';
  app.gwIdentities[0].userName = '小南';
  await app.gwSave();
  same(server.config.identities, [helper('home', ['a', 'c'], { userName: '小南' }), helper('zhilai', ['z'], { namespace: 'zhilai', codingFilter: true })]);
  same(app.gwIdentities.map((idn: any) => [idn.slug, idn.modelsText]), [['home', 'a, c'], ['zhilai', 'z']]);
  assert.equal(app.gwDirty(), false);
  // The next save starts from what was just saved: removing the merged ones now sticks.
  app.gwIdentities.splice(1, 1);
  app.gwIdentities[0].modelsText = 'a';
  await app.gwSave();
  same(server.config.identities, [helper('home', ['a'], { userName: '小南' })]);
});

test('a renamed assistant is not added back, before or after the rename is saved', async () => {
  const { app, server } = page({ identities: [helper('home', ['a'])] });
  await app.gwLoad();
  app.gwIdentities[0].slug = 'house';
  server.config.identities[0].models.push('b');
  await app.gwSave();
  same(server.config.identities, [helper('house', ['a', 'b'])]);
  app.gwIdentities[0].slug = 'villa';
  await app.gwSave();
  same(server.config.identities, [helper('villa', ['a', 'b'])]);
});

test('edits typed while a save is running stay unsaved', async () => {
  const { app, server } = page({ identities: [helper('home', ['a'])] });
  await app.gwLoad();
  server.config.identities[0].models.push('b');
  app.gwIdentities[0].userName = '小南';
  let typed = false;
  server.onRead = () => { if (!typed) { typed = true; app.gwIdentities[0].userName = '小南方'; } };
  await app.gwSave();
  assert.equal(server.config.identities[0].userName, '小南');
  assert.equal(app.gwIdentities[0].userName, '小南方');
  assert.equal(app.gwDirty(), true);
});

test('a failed re-read saves the page as it is', async () => {
  const { app, server } = page({ identities: [helper('home', ['a'])], modelList: ['a'] });
  await app.gwLoad();
  server.readFails = true;
  app.gwIdentities[0].modelsText = 'a, b';
  await app.gwSave();
  same(server.sent[0].identities, [helper('home', ['a', 'b'])]);
  await app.modelListAdd(['b']);
  same(server.config.modelList, ['a', 'b']);
});

test('the model list keeps names added elsewhere; an empty one stays empty', async () => {
  const { app, server } = page({ identities: [], modelList: ['a', 'b'] });
  await app.gwLoad();
  server.config.modelList = ['a', 'b', 'c'];
  await app.modelListRemove('a');
  same(server.config.modelList, ['b', 'c']);
  same(app.modelList.items, ['b', 'c']);
  server.config.modelList = ['b', 'c', 'd'];
  await app.modelListClear();
  same(server.config.modelList, []);
  // Saving assistants never writes the list, so "show everything" is not turned into a list.
  await app.gwSave();
  assert.equal('modelList' in server.sent.at(-1), false);
  assert.equal(server.config.modelList.length, 0);
});
