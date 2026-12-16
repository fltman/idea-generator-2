import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('ChatGPT panel translations cover both locales and unknown browser/stored locales fall back safely', async () => {
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => 'fr-FR', setItem() {} } });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language: 'de-DE' } });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: {} } });
    const { t, setLang, getLang, errorText } = await import('../public/js/i18n.js');
    assert.equal(getLang(), 'en'); assert.equal(t('chatgptCancel'), 'Cancel sign-in');
    const panel = readFileSync(new URL('../public/js/chatgpt.js', import.meta.url), 'utf8');
    const keys = [...panel.matchAll(/t\('(chatgpt\w+)'\)/g)].map(m => m[1]);
    for (const locale of ['sv-SE', 'en-US']) {
      setLang(locale); for (const key of keys) assert.notEqual(t(key), key);
      assert.ok(t('chatgptAutopilotNote').includes('USD'));
      assert.notEqual(errorText({ code: 'chatgpt_popup_blocked', message: 'popup_blocked' }), 'popup_blocked');
    }
    setLang('sv-SE'); assert.equal(t('chatgptCancel'), 'Avbryt inloggning');
    setLang('unsupported'); assert.equal(getLang(), 'en'); assert.equal(t('missing_key'), 'missing_key');
  } finally {
    for (const [name, descriptor] of [['localStorage',oldStorage],['navigator',oldNavigator],['document',oldDocument]] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete (globalThis as any)[name];
    }
  }
});

test('browser JSON helper supplies a JSON content type for bodyless actions', async () => {
  const original = globalThis.fetch;
  let seen: RequestInit | undefined;
  globalThis.fetch = (async (_url, init) => { seen = init; return Response.json({ ok: true }); }) as typeof fetch;
  try {
    const { api } = await import('../public/js/api.js');
    await api('POST', '/api/ideas/1/expand');
    assert.equal((seen!.headers as any)['Content-Type'], 'application/json'); assert.equal(seen!.body, '{}');
  } finally { globalThis.fetch = original; }
});
