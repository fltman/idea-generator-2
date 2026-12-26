import { h, clear } from './dom.js';
import { api } from './api.js';
import { t, errorText } from './i18n.js';
import { signInFlow } from './chatgpt-flow.js';

export function chatgptPanel(onModels) {
  const root = h('div', { class: 'provider' });
  const account = h('select', { 'aria-label': t('chatgptAccount') });
  const message = h('p', { class: 'small', role: 'status' });
  const controls = h('div', { class: 'row' });
  const welcome = h('div', { role: 'status' });
  let state = { accounts: [], pending: false }, closed = false, timer, running = false, statusSignature = '';
  const flow = signInFlow(api, () => window.open('about:blank', '_blank'), () => render());
  const report = e => { if (!closed) message.textContent = errorText(e); };
  const action = (text, fn, disabled = false, independent = false) => h('button', { type: 'button', class: 'btn small', disabled,
    onclick: async () => { if (running && !independent) return; if (!independent) running = true; render(); try { await fn(); await refresh(); } catch (e) { try { await refresh(); } catch {} report(e); } finally { if (!independent) running = false; render(); } } }, text);
  function render() {
    if (closed) return;
    const selected = state.accounts.find(a => a.id === account.value);
    clear(controls,
      action(t('chatgptContinue'), () => flow.start(account.value || undefined), running || flow.busy || state.pending),
      action(t('chatgptCancel'), () => flow.cancel(state.pendingId), !state.pending && !flow.busy, true),
      selected?.connected && action(t('chatgptUseAccount'), async () => { await api('POST', '/api/chatgpt/select', { accountId: selected.id }); onModels([]); }, running || state.pending),
      selected && action(t('chatgptSignOut'), async () => { await api('POST', '/api/chatgpt/signout', { accountId: selected.id }); onModels([]); }, running || state.pending),
      selected?.connected && !selected.planEnabled && action(t('chatgptEnablePlan'), () => flow.start(selected.id, true), running || state.pending),
      action(t('chatgptLoadModels'), async () => { const data = await api('POST', '/api/chatgpt/models', {}); onModels(data.models); }, running || !state.active || state.pending),
      state.accounts.some(a => a.id === state.active && a.paused) && action(t('chatgptResume'), () => api('POST', '/api/chatgpt/resume', {}), running),
    );
    clear(welcome, state.welcome ? [h('strong', {}, t('chatgptWelcome')),
      h('p', {}, t('chatgptWelcomeNote')),
      action(t('chatgptGotIt'), () => api('POST', '/api/chatgpt/welcome', {}))] : []);
  }
  async function refresh() {
    const next = await api('GET', '/api/chatgpt/status');
    if (closed) return;
    const signature = JSON.stringify(next);
    if (signature !== statusSignature) {
      statusSignature = signature;
      if (next.active !== state.active) onModels([]);
      const previous = account.value;
      state = next;
      clear(account, h('option', { value: '' }, t('chatgptAddAccount')),
        state.accounts.map(a => h('option', { value: a.id }, `${a.label}${a.id === state.active ? t('chatgptActive') : ''}${a.connected ? '' : t('chatgptSignedOut')}`)));
      account.value = state.accounts.some(a => a.id === previous) ? previous : (state.active ?? '');
      message.textContent = state.pending ? t('chatgptPending') : state.message;
      render();
    }
    clearTimeout(timer);
    if (state.pending) timer = setTimeout(async () => {
      try { if (flow.popupClosed()) await flow.cancel(state.pendingId); await refresh(); } catch (e) { report(e); }
    }, 1000);
  }
  account.addEventListener('change', render);
  clear(root, h('strong', {}, t('chatgptPlan')), h('p', { class: 'small muted' }, t('chatgptNote')),
    location.hostname !== '127.0.0.1' ? h('a', { href: `http://127.0.0.1:${location.port}` }, t('chatgptOpenLoopback')) : null,
    account, controls, message, welcome,
    h('a', { href: 'https://chatgpt.com/settings/usage', target: '_blank', rel: 'noopener noreferrer' }, t('chatgptManageUsage')));
  refresh().catch(report);
  return { element: root, close() { closed = true; clearTimeout(timer); if (state.pending || flow.busy) flow.cancel(state.pendingId).catch(() => {}); } };
}
