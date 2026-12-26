// HTTP: routes onto the engine, live events (SSE), static files.
// createHandler() takes its dependencies so the tests can run it against an
// in-memory database and a fake LLM.

import { ChatGPTError, type ChatGPT } from './chatgpt.ts';
import { localRequest } from './local-request.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { Repo, Idea, Board } from './db.ts';
import { AppError, type Engine } from './engine.ts';
import type { Autopilot } from './autopilot.ts';
import { PROVIDERS, keySource, listModels, mergeAppSettings, type AppSettings, type ProviderId } from './providers.ts';
import { fitness, medal, scoreSum } from '../public/js/score.js';

export type Runtime = {
  get(): AppSettings;
  set(s: AppSettings): void;
  /** Has a browser pushed its settings since the server started? */
  received(): boolean;
};

type Deps = {
  repo: Repo; engine: Engine; autopilot: Autopilot; runtime: Runtime; publicDir: string; chatgpt?: ChatGPT;
  /** Extra host names to answer to, besides loopback (for `HOST=0.0.0.0`, port forwards and proxies). */
  allowedHosts?: string[];
};

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
/** `Host` or `Origin` host without its port, lower-cased: "LocalHost:8300" → "localhost", "[::1]:8300" → "[::1]". */
const hostName = (host: string) => host.trim().toLowerCase().replace(/:\d+$/, '');

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const daysOf = (url: URL) => Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 30));

async function readJson(req: IncomingMessage): Promise<any> {
  const isJson = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    if (c.length && !isJson) throw new AppError(415, 'unsupported_media_type', 'Content-Type must be application/json');
    size += c.length;
    if (size > 1_000_000) throw new AppError(413, 'too_large', 'Request body too large');
    chunks.push(c);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError(400, 'bad_json', 'Invalid JSON');
  }
}

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8') {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': res.getHeader('Cache-Control') ?? 'no-cache' });
  res.end(payload);
}

const LABELS = {
  sv: {
    flow: 'Flöde', ideas: 'idéer', exported: 'Exporterad', seed: 'Frö', source: 'Källa', parents: 'Föräldrar',
    originality: 'Originalitet', feasibility: 'Genomförbarhet', impact: 'Effekt', unjudged: 'Ej bedömd',
    handset: 'satt för hand', guest: 'Gäst från tavlan', project: 'Claude Code-projekt',
    summary: 'Sammanfattning', strongest: 'Starkast', gaps: 'Luckor', next: 'Nästa steg', stale: 'Sammanfattningen är äldre än tavlan',
    ranking: 'Rangordning', idea: 'Idé', score: 'Poäng', goal: 'Mål', medals: ['', 'Brons', 'Silver', 'Guld'],
  },
  en: {
    flow: 'Flow', ideas: 'ideas', exported: 'Exported', seed: 'Seed', source: 'Source', parents: 'Parents',
    originality: 'Originality', feasibility: 'Feasibility', impact: 'Impact', unjudged: 'Not judged',
    handset: 'set by hand', guest: 'Guest from board', project: 'Claude Code project',
    summary: 'Summary', strongest: 'Strongest', gaps: 'Gaps', next: 'Next steps', stale: 'The summary is older than the board',
    ranking: 'Ranking', idea: 'Idea', score: 'Score', goal: 'Goal', medals: ['', 'Bronze', 'Silver', 'Gold'],
  },
};
const MEDAL_ICON = ['', '🥉 ', '🥈 ', '🥇 '];

export function boardMarkdown(board: Board, ideas: Idea[], edges: { from: number; to: number }[], lang: 'sv' | 'en') {
  const L = LABELS[lang];
  const byId = new Map(ideas.map((i) => [i.id, i]));
  const parents = new Map<number, Idea[]>();
  for (const e of edges) {
    const p = byId.get(e.from);
    if (!p) continue;
    if (!parents.has(e.to)) parents.set(e.to, []);
    parents.get(e.to)!.push(p);
  }
  const sorted = [...ideas].sort((a, b) => (fitness(b) ?? -1) - (fitness(a) ?? -1) || a.id - b.id);
  const out = [`# ${board.title}`, ''];
  if (board.goal) out.push(`> ${board.goal}`, '');
  out.push(`${L.flow}: ${board.config.flowName} · ${ideas.length} ${L.ideas} · ${L.exported} ${new Date().toISOString().slice(0, 10)}`, '');
  const s = board.summary;
  if (s) {
    out.push(`## ${L.summary}`, '', s.headline, '');
    for (const t of s.themes) out.push(`**${t.name}.** ${t.insight}`, '');
    if (s.strongest.length) out.push(`**${L.strongest}:**`, ...s.strongest.map((x) => `- ${x.title}: ${x.why}`), '');
    if (s.gaps.length) out.push(`**${L.gaps}:**`, ...s.gaps.map((x) => `- ${x}`), '');
    if (s.nextSteps.length) out.push(`**${L.next}:**`, ...s.nextSteps.map((x) => `- ${x}`), '');
    if (s.ideaCount !== ideas.length) out.push(`*${L.stale} (${s.ideaCount} → ${ideas.length} ${L.ideas})*`, '');
    out.push('---', '');
  }
  for (const i of sorted) {
    const m = medal(i);
    const sum = scoreSum(i);
    out.push(`## ${m ? MEDAL_ICON[m] : ''}${i.title}${sum != null ? ` — ${sum}/15` : ''}`, '');
    if (i.pitch) out.push(i.pitch, '');
    if (sum != null) {
      out.push(`*${L.originality} ${i.originality} · ${L.feasibility} ${i.feasibility} · ${L.impact} ${i.impact}.* ${i.reason ?? ''}`.trim(), '');
    } else if (i.medalOverride == null) {
      out.push(`*${L.unjudged}*`, '');
    }
    if (i.medalOverride != null) out.push(`*${MEDAL_ICON[i.medalOverride] || '–'} ${L.handset}*`, '');
    if (i.keywords.length) out.push(i.keywords.map((k) => `\`${k}\``).join(' '), '');
    const ps = parents.get(i.id);
    if (ps?.length) out.push(`${L.parents}: ${ps.map((p) => p.title).join(' × ')}`, '');
    else if (i.kind === 'guest') out.push(`${L.guest} ${i.originBoardTitle ?? '?'}`, '');
    else if (i.sourceUrl) out.push(`${L.seed} · ${L.source}: ${i.sourceUrl}`, '');
    else out.push(`${L.seed}`, '');
    if (i.projectPath) out.push(`${L.project}: \`${i.projectPath}\``, '');
  }
  return out.join('\n');
}

/** Escape for HTML text and attribute values. Ideas are written by models and visitors. */
export const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const PRINT_CSS = `
@page { size: A4; margin: 16mm 15mm; }
* { box-sizing: border-box; }
body { font: 10.5pt/1.45 -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; color: #1b1f24; margin: 0 auto; max-width: 180mm; }
h1 { font-size: 20pt; margin: 0 0 4pt; }
h2 { font-size: 13pt; margin: 18pt 0 6pt; border-bottom: 1px solid #d0d7de; padding-bottom: 3pt; break-after: avoid; }
h2.details { break-before: page; margin-top: 0; }
h3 { font-size: 11.5pt; margin: 0 0 3pt; }
.goal { font-size: 11pt; color: #3d4752; margin: 6pt 0; padding-left: 8pt; border-left: 3px solid #8c959f; }
.meta, .small { color: #57606a; font-size: 9pt; }
table { width: 100%; border-collapse: collapse; font-size: 9.5pt; }
th, td { text-align: left; padding: 3pt 5pt; border-bottom: 1px solid #e5e8eb; vertical-align: top; }
th { color: #57606a; font-weight: 600; }
td.num, th.num { text-align: right; white-space: nowrap; }
.idea { break-inside: avoid; padding: 8pt 0; border-bottom: 1px solid #e5e8eb; }
.medal { display: inline-block; font-size: 8pt; font-weight: 700; padding: 1pt 5pt; border-radius: 8pt; margin-right: 4pt; vertical-align: 1pt; }
.m1 { background: #f1dcc7; color: #6b3d12; } .m2 { background: #e3e6ea; color: #3b434b; } .m3 { background: #f6e3a1; color: #6a5100; }
.sum { float: right; font-weight: 700; }
.reason { color: #3d4752; margin: 3pt 0; }
.kw { display: inline-block; font-size: 8pt; background: #eef1f4; border-radius: 3pt; padding: 0 4pt; margin: 0 3pt 2pt 0; }
ul { margin: 2pt 0 6pt; padding-left: 14pt; }
@media screen { body { padding: 24px; } }
`;

/** The board as a printable HTML page; the browser saves it as PDF. Every value is escaped. */
export function boardHtml(board: Board, ideas: Idea[], edges: { from: number; to: number }[], lang: 'sv' | 'en', print = false) {
  const L = LABELS[lang];
  const byId = new Map(ideas.map((i) => [i.id, i]));
  const parents = new Map<number, Idea[]>();
  for (const e of edges) {
    const p = byId.get(e.from);
    if (!p) continue;
    if (!parents.has(e.to)) parents.set(e.to, []);
    parents.get(e.to)!.push(p);
  }
  const sorted = [...ideas].sort((a, b) => (fitness(b) ?? -1) - (fitness(a) ?? -1) || a.id - b.id);
  const badge = (m: number | null) => (m ? `<span class="medal m${m}">${esc(L.medals[m])}</span>` : '');
  const list = (title: string, xs: string[]) => (xs.length ? `<p><strong>${esc(title)}</strong></p><ul>${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '');
  const date = new Date().toISOString().slice(0, 10);

  const out: string[] = [];
  out.push(`<h1>${esc(board.title)}</h1>`);
  if (board.goal) out.push(`<p class="goal">${esc(board.goal)}</p>`);
  out.push(`<p class="meta">${esc(L.flow)}: ${esc(board.config.flowName)} · ${ideas.length} ${esc(L.ideas)} · ${esc(L.exported)} ${date}</p>`);

  const s = board.summary;
  if (s) {
    out.push(`<h2>${esc(L.summary)}</h2>`, `<p>${esc(s.headline)}</p>`);
    for (const t of s.themes) out.push(`<p><strong>${esc(t.name)}.</strong> ${esc(t.insight)}</p>`);
    out.push(list(L.strongest, s.strongest.map((x) => `${x.title}: ${x.why}`)), list(L.gaps, s.gaps), list(L.next, s.nextSteps));
    if (s.ideaCount !== ideas.length) out.push(`<p class="small"><em>${esc(L.stale)} (${s.ideaCount} → ${ideas.length} ${esc(L.ideas)})</em></p>`);
  }

  const ranked = sorted.filter((i) => fitness(i) != null);
  if (ranked.length) {
    out.push(`<h2>${esc(L.ranking)}</h2><table><thead><tr><th class="num">#</th><th>${esc(L.idea)}</th><th></th><th class="num">${esc(L.score)}</th></tr></thead><tbody>`);
    ranked.forEach((i, n) => {
      const sum = scoreSum(i);
      out.push(`<tr><td class="num">${n + 1}</td><td>${esc(i.title)}</td><td>${badge(medal(i))}</td><td class="num">${sum != null ? `${sum}/15` : ''}</td></tr>`);
    });
    out.push('</tbody></table>');
  }

  out.push(`<h2${ranked.length ? ' class="details"' : ''}>${ideas.length} ${esc(L.ideas)}</h2>`);
  for (const i of sorted) {
    const sum = scoreSum(i);
    const ps = parents.get(i.id);
    const origin = ps?.length
      ? `${esc(L.parents)}: ${ps.map((p) => esc(p.title)).join(' × ')}`
      : i.kind === 'guest' ? `${esc(L.guest)} ${esc(i.originBoardTitle ?? '?')}`
      : i.sourceUrl ? `${esc(L.seed)} · ${esc(L.source)}: ${esc(i.sourceUrl)}`
      : esc(L.seed);
    out.push(
      `<section class="idea">`,
      `<h3>${badge(medal(i))}${esc(i.title)}${sum != null ? `<span class="sum">${sum}/15</span>` : ''}</h3>`,
      i.pitch ? `<p>${esc(i.pitch)}</p>` : '',
      sum != null
        ? `<p class="reason"><em>${esc(L.originality)} ${i.originality} · ${esc(L.feasibility)} ${i.feasibility} · ${esc(L.impact)} ${i.impact}.</em> ${esc(i.reason ?? '')}</p>`
        : i.medalOverride == null ? `<p class="small"><em>${esc(L.unjudged)}</em></p>` : '',
      i.medalOverride != null ? `<p class="small"><em>${esc(L.medals[i.medalOverride] || '–')} · ${esc(L.handset)}</em></p>` : '',
      i.keywords.length ? `<p>${i.keywords.map((k) => `<span class="kw">${esc(k)}</span>`).join('')}</p>` : '',
      `<p class="small">${origin}${i.projectPath ? ` · ${esc(L.project)}: ${esc(i.projectPath)}` : ''}</p>`,
      `</section>`,
    );
  }

  return `<!DOCTYPE html>
<html lang="${lang}"><head><meta charset="utf-8"><title>${esc(board.title)}</title><style>${PRINT_CSS}</style></head>
<body>
${out.filter(Boolean).join('\n')}
${print ? '<script>addEventListener("load", () => print());</script>' : ''}
</body></html>`;
}

const REPORT_LABELS = {
  sv: {
    title: 'Rapport', period: 'Senaste {n} dagarna', boards: 'tavlor', ideas: 'idéer', newIdeas: 'nya', projects: 'Claude Code-projekt',
    spent: 'Förbrukat', conclusions: 'Slutsatser', insights: 'Insikter', standouts: 'Mest värt att driva vidare', opportunities: 'Möjligheter',
    next: 'Nästa steg', goal: 'Mål', best: 'Bästa idéerna', summary: 'Sammanfattning', stale: 'äldre än tavlan', none: 'Inga ännu.',
    start: 'Starta',
  },
  en: {
    title: 'Report', period: 'Last {n} days', boards: 'boards', ideas: 'ideas', newIdeas: 'new', projects: 'Claude Code projects',
    spent: 'Spent', conclusions: 'Conclusions', insights: 'Insights', standouts: 'Most worth pursuing', opportunities: 'Opportunities',
    next: 'Next steps', goal: 'Goal', best: 'Best ideas', summary: 'Summary', stale: 'older than the board', none: 'None yet.',
    start: 'Start',
  },
};

export function reportMarkdown(r: ReturnType<Repo['report']>, lang: 'sv' | 'en') {
  const L = REPORT_LABELS[lang];
  const m = r.totals.medals;
  const out = [
    `# ${L.title} · ${new Date().toISOString().slice(0, 10)}`, '',
    `${L.period.replace('{n}', String(r.days))} · ${r.totals.boards} ${L.boards} · ${r.totals.ideas} ${L.ideas} (${r.totals.newIdeas} ${L.newIdeas}) · 🥇 ${m.gold} 🥈 ${m.silver} 🥉 ${m.bronze} · ${r.totals.projects} ${L.projects} · ${L.spent} $${r.totals.spentUsd.toFixed(2)}`, '',
  ];
  const s = r.synthesis;
  if (s) {
    out.push(`## ${L.conclusions}`, '', s.headline, '');
    if (s.insights?.length) out.push(`### ${L.insights}`, '', ...s.insights.map((x: string) => `- ${x}`), '');
    if (s.standouts?.length) out.push(`### ${L.standouts}`, '', ...s.standouts.map((x: any) => `- **${x.title}** (${x.board}): ${x.why}`), '');
    if (s.opportunities?.length) out.push(`### ${L.opportunities}`, '', ...s.opportunities.map((x: string) => `- ${x}`), '');
    if (s.nextSteps?.length) out.push(`### ${L.next}`, '', ...s.nextSteps.map((x: string) => `- ${x}`), '');
  }
  out.push(`## ${L.projects}`, '');
  if (!r.projects.length) out.push(L.none, '');
  for (const p of r.projects) out.push(`- **${p.title}** (${p.boardTitle}${p.sum != null ? `, ${p.sum}/15` : ''}): \`cd "${p.path}" && claude\``);
  out.push('');
  for (const b of r.boards) {
    out.push(`## ${b.title}`, '');
    if (b.goal) out.push(`> ${L.goal}: ${b.goal}`, '');
    out.push(`${b.ideaCount} ${L.ideas} (${b.newIdeas} ${L.newIdeas})`, '');
    if (b.summary) out.push(`**${L.summary}${b.summary.stale ? ` (${L.stale})` : ''}:** ${b.summary.headline}`, '');
    if (b.best.length) out.push(`**${L.best}:**`, ...b.best.map((i) => `- ${MEDAL_ICON[i.medal ?? 0]}${i.title}${i.sum != null ? ` — ${i.sum}/15` : ''}`), '');
  }
  return out.join('\n');
}

export function createHandler({ repo, engine, autopilot, runtime, publicDir, chatgpt, allowedHosts = [] }: Deps) {
  const root = resolve(publicDir);
  const hosts = new Set([...LOOPBACK_HOSTS, ...allowedHosts.map(hostName).filter(Boolean)]);

  /**
   * There is no login, so the browser is the only gatekeeper. Two ways past it are closed here:
   * - DNS rebinding: a foreign domain that resolves to 127.0.0.1 is same-origin with this server,
   *   but its requests still carry the foreign name in `Host`.
   * - Cross-site requests: a page elsewhere can POST here without reading the answer, but the
   *   browser names that page in `Origin`.
   * Returns the reason a request is refused, or null.
   */
  function refused(req: IncomingMessage): string | null {
    const host = req.headers.host ?? '';
    if (!hosts.has(hostName(host))) return 'Forbidden host';
    const origin = req.headers.origin;
    if (origin === undefined) return null;
    try {
      if (new URL(origin).host.toLowerCase() === host.trim().toLowerCase()) return null;
    } catch {}
    return 'Forbidden origin';
  }

  function providerStatus() {
    const s = runtime.get();
    return {
      settingsReceived: runtime.received(),
      providers: (Object.keys(PROVIDERS) as ProviderId[]).map((id) => ({
        id, label: PROVIDERS[id].label, local: !!PROVIDERS[id].local, account: !!PROVIDERS[id].account, needsKey: PROVIDERS[id].needsKey,
        search: !!PROVIDERS[id].search, note: PROVIDERS[id].note ?? null, keySource: keySource(s, id),
        baseUrl: s.baseUrls[id] ?? null,
      })),
      spentToday: repo.spentOn(null),
      spentTotal: repo.spentTotal(),
    };
  }

  const usesChatGPT = (models: unknown) => !!models && typeof models === 'object' &&
    Object.values(models).some(m => typeof m === 'string' && m.startsWith('chatgpt:'));
  // Writes can schedule background judging/autopilot or change its inputs. Once
  // ChatGPT is enabled and selected anywhere, LAN writes must not influence that workload.
  // This uses configuration only, never opens or inspects the credential store.
  const chatgptConfigured = () => usesChatGPT(runtime.get().models) || repo.listBoards().some(b => usesChatGPT(b.config.models));

  type Handler = (p: string[], body: any, url: URL) => Promise<unknown> | unknown;
  const routes: [string, RegExp, Handler][] = [
    // ---- app settings: owned by the browser, held here in memory only
    ['PUT', /^\/api\/runtime-settings$/, (_p, b) => {
      runtime.set(mergeAppSettings(b));
      return providerStatus();
    }],
    ['GET', /^\/api\/providers$/, () => providerStatus()],
    ['POST', /^\/api\/providers\/([a-z-]+)\/models$/, async ([id]) => {
      if (!(id in PROVIDERS)) throw new AppError(404, 'not_found', 'Unknown provider');
      try {
        return { models: await listModels(runtime.get(), id as ProviderId, chatgpt) };
      } catch (e: any) {
        throw new AppError(502, e?.code ?? 'provider_error', e?.message ?? String(e));
      }
    }],

    // ---- boards
    ['GET', /^\/api\/boards$/, () => ({ boards: repo.listBoards() })],
    ['POST', /^\/api\/boards$/, (_p, b) => {
      const lang = b.lang === 'en' ? 'en' : 'sv';
      return {
        board: repo.createBoard({
          title: str(b.title, 120) || (lang === 'en' ? 'New board' : 'Ny tavla'),
          goal: str(b.goal, 600),
          templateId: Number.isInteger(b.templateId) ? b.templateId : null,
          config: { lang },
        }),
      };
    }],
    ['GET', /^\/api\/boards\/(\d+)$/, ([id]) => {
      const board = repo.getBoard(+id);
      if (!board) throw new AppError(404, 'not_found', 'Board not found');
      const ideas = repo.listIdeas(board.id);
      return {
        board, ideas,
        edges: repo.listEdges(board.id),
        leads: repo.listLeads(board.id),
        spinoffs: repo.spinoffs(board.id),
        judging: ideas.filter((i) => engine.judging.has(i.id)).map((i) => i.id),
        autopilot: autopilot.status(board.id),
        spentToday: repo.spentOn(board.id),
      };
    }],
    ['PATCH', /^\/api\/boards\/(\d+)$/, ([id], b) => {
      const patch: any = {};
      if (typeof b.title === 'string' && b.title.trim()) patch.title = str(b.title, 120);
      if (typeof b.goal === 'string') patch.goal = str(b.goal, 600);
      if (b.config && typeof b.config === 'object') patch.config = b.config;
      return engine.updateBoard(+id, patch);
    }],
    ['DELETE', /^\/api\/boards\/(\d+)$/, ([id]) => ({ ok: repo.deleteBoard(+id) })],
    ['PUT', /^\/api\/boards\/(\d+)\/positions$/, ([id], b) => {
      if (!repo.getBoard(+id)) throw new AppError(404, 'not_found', 'Board not found');
      const positions = (Array.isArray(b.positions) ? b.positions : [])
        .filter((p: any) => Number.isInteger(p?.id) && Number.isFinite(p?.x) && Number.isFinite(p?.y))
        .map((p: any) => ({ id: p.id, x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 }));
      repo.savePositions(+id, positions);
      return { ok: true, saved: positions.length };
    }],
    ['GET', /^\/api\/boards\/(\d+)\/export\.md$/, ([id], _b, url) => {
      const board = repo.getBoard(+id);
      if (!board) throw new AppError(404, 'not_found', 'Board not found');
      const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'sv';
      return { __raw: boardMarkdown(board, repo.listIdeas(board.id), repo.listEdges(board.id), lang), type: 'text/markdown; charset=utf-8' };
    }],
    ['GET', /^\/api\/boards\/(\d+)\/export\.html$/, ([id], _b, url) => {
      const board = repo.getBoard(+id);
      if (!board) throw new AppError(404, 'not_found', 'Board not found');
      const l = url.searchParams.get('lang');
      const lang = l === 'en' || l === 'sv' ? l : board.config.lang; // the board's own language by default
      const html = boardHtml(board, repo.listIdeas(board.id), repo.listEdges(board.id), lang, url.searchParams.get('print') === '1');
      return { __raw: html, type: 'text/html; charset=utf-8' };
    }],
    ['POST', /^\/api\/boards\/(\d+)\/summary$/, ([id]) => engine.summarize(+id)],

    // ---- ideas
    ['POST', /^\/api\/boards\/(\d+)\/seed$/, ([id], b) => engine.seed(+id, b)],
    ['POST', /^\/api\/ideas\/(\d+)\/expand$/, ([id]) => engine.expand(+id)],
    ['POST', /^\/api\/boards\/(\d+)\/combine$/, ([id], b) => engine.combine(+id, b.a, b.b)],
    ['POST', /^\/api\/ideas\/(\d+)\/judge$/, ([id]) => engine.judge(+id)],
    ['PATCH', /^\/api\/ideas\/(\d+)$/, ([id], b) => {
      if (!('medalOverride' in b)) throw new AppError(400, 'bad_request', 'Nothing to change');
      return engine.setMedal(+id, b.medalOverride);
    }],
    ['DELETE', /^\/api\/ideas\/(\d+)$/, ([id]) => engine.deleteIdea(+id)],
    ['POST', /^\/api\/ideas\/(\d+)\/project$/, ([id]) => engine.createProject(+id)],
    ['POST', /^\/api\/ideas\/(\d+)\/reveal$/, ([id]) => engine.reveal(+id)],
    ['POST', /^\/api\/ideas\/(\d+)\/announce$/, ([id], b) => engine.announce(+id, b.boardIds)],
    ['POST', /^\/api\/ideas\/(\d+)\/spinoff$/, ([id]) => engine.spinoff(+id)],

    // ---- leads
    ['POST', /^\/api\/boards\/(\d+)\/leads\/(x|research)$/, ([id, source]) => engine.refreshLeads(+id, source as 'x' | 'research')],
    ['POST', /^\/api\/leads\/(\d+)\/seed$/, ([id], b) => engine.seedLead(+id, b)],
    ['DELETE', /^\/api\/leads\/(\d+)$/, ([id]) => ({ ok: repo.deleteLead(+id) })],

    // ---- dashboard: keyword trends across all boards
    ['GET', /^\/api\/dashboard$/, (_p, _b, url) => repo.dashboard(Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 30)))],
    ['GET', /^\/api\/keywords\/([^/]+)\/ideas$/, ([kw]) => ({ ideas: repo.ideasWithKeyword(decodeURIComponent(kw)) })],

    // ---- report: insights, ideas and projects across all boards
    ['GET', /^\/api\/report$/, (_p, _b, url) => repo.report(daysOf(url))],
    ['POST', /^\/api\/report\/synthesis$/, (_p, b) => engine.synthesize(Math.min(365, Math.max(1, Number(b.days) || 30)), b.lang === 'en' ? 'en' : 'sv')],
    ['GET', /^\/api\/report\.md$/, (_p, _b, url) => ({
      __raw: reportMarkdown(repo.report(daysOf(url)), url.searchParams.get('lang') === 'en' ? 'en' : 'sv'),
      type: 'text/markdown; charset=utf-8',
    })],

    // ---- flow templates
    ['GET', /^\/api\/templates$/, () => ({ templates: repo.listTemplates() })],
    ['POST', /^\/api\/templates$/, (_p, b) => ({ template: repo.createTemplate(templateBody(b)) })],
    ['PUT', /^\/api\/templates\/(\d+)$/, ([id], b) => ({ template: repo.updateTemplate(+id, templateBody(b)) })],
    ['DELETE', /^\/api\/templates\/(\d+)$/, ([id]) => {
      if (!repo.deleteTemplate(+id)) throw new AppError(400, 'last_template', 'The last template cannot be deleted');
      return { ok: true };
    }],
  ];

  function templateBody(b: any) {
    const t = { name: str(b.name, 80), system: str(b.system, 4000), expand: str(b.expand, 4000), combine: str(b.combine, 4000) };
    if (!t.name || !t.system || !t.expand || !t.combine) throw new AppError(400, 'bad_request', 'A template needs a name and all three prompts');
    return t;
  }

  /** Server-sent events: everything that happens on one board, live. */
  function events(boardId: number, req: IncomingMessage, res: ServerResponse) {
    if (!repo.getBoard(boardId)) return send(res, 404, { error: 'Board not found' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': res.getHeader('Cache-Control') ?? 'no-cache', Connection: 'keep-alive' });
    const write = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    write({ type: 'hello', autopilot: autopilot.status(boardId), settingsReceived: runtime.received() });
    const off = engine.bus.on(boardId, write);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      off();
      clearInterval(ping);
    });
  }

  async function serveStatic(pathname: string, res: ServerResponse) {
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
    const file = resolve(join(root, rel));
    if (file !== root && !file.startsWith(root + sep)) return send(res, 403, { error: 'Forbidden' });
    try {
      const data = await readFile(file);
      send(res, 200, data, TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream');
    } catch {
      send(res, 404, { error: 'Not found' });
    }
  }

  return async function handler(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const why = refused(req);
    if (why) return send(res, 403, { error: why, code: 'forbidden' });
    try {
      const trustedLocal = localRequest(req);
      const requireLocal = () => { if (!trustedLocal) throw new AppError(403, 'chatgpt_local_only', 'ChatGPT operations require same-origin loopback access'); };
      if (url.pathname.startsWith('/auth/') || url.pathname.startsWith('/api/chatgpt')) {
        // The callback and its static completion document are cross-site navigations.
        if (!localRequest(req, url.pathname === '/auth/callback', url.pathname === '/auth/chatgpt/done')) requireLocal();
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (!chatgpt) throw new ChatGPTError('chatgpt_disabled', 'ChatGPT requires the local 127.0.0.1 server');
        if (url.pathname === '/auth/chatgpt/authorize' && req.method === 'GET') {
          const out = chatgpt.authorize(url.searchParams.get('id') ?? '');
          res.writeHead(302, { Location: out.url, 'Set-Cookie': `ideagen_oauth=${out.cookie}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=600` });
          return res.end();
        }
        if (url.pathname === '/auth/callback' && req.method === 'GET') {
          const cookie = req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith('ideagen_oauth='))?.slice(14) ?? '';
          try { await chatgpt.callback(url.searchParams, cookie); } catch { /* Details remain in safe status, never callback URLs or logs. */ }
          res.writeHead(303, { Location: '/auth/chatgpt/done', 'Set-Cookie': 'ideagen_oauth=; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=0' });
          return res.end();
        }
        if (url.pathname === '/auth/chatgpt/done' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('ChatGPT sign-in attempt finished. Return to Idea Generator Settings to check the result. You can close this tab.');
        }
        let out: unknown;
        if (url.pathname === '/api/chatgpt/status' && req.method === 'GET') out = chatgpt.status();
        else if (req.method === 'POST') {
          const b = await readJson(req);
          if (url.pathname === '/api/chatgpt/start') out = chatgpt.begin(`http://${req.headers.host}`, b.accountId, b.consent === true);
          else if (url.pathname === '/api/chatgpt/cancel') { chatgpt.cancelAttempt(b.attemptId); out = {}; }
          else if (url.pathname === '/api/chatgpt/select') { chatgpt.select(b.accountId); out = {}; }
          else if (url.pathname === '/api/chatgpt/signout') out = await chatgpt.signOut(b.accountId);
          else if (url.pathname === '/api/chatgpt/models') out = { models: await chatgpt.models() };
          else if (url.pathname === '/api/chatgpt/welcome') { chatgpt.acknowledge(); out = {}; }
          else if (url.pathname === '/api/chatgpt/resume') { chatgpt.resume(); out = {}; }
        }
        if (out === undefined) throw new AppError(404, 'not_found', 'Unknown ChatGPT route');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(out));
      }
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });
        return await serveStatic(url.pathname, res);
      }
      if (url.pathname === '/api/providers/chatgpt/models') requireLocal();
      if (chatgpt && !['GET', 'HEAD'].includes(req.method ?? '') && chatgptConfigured()) requireLocal();
      const ev = url.pathname.match(/^\/api\/boards\/(\d+)\/events$/);
      if (ev && req.method === 'GET') return events(+ev[1], req, res);
      for (const [method, re, fn] of routes) {
        const m = url.pathname.match(re);
        if (!m || method !== req.method) continue;
        const body = method === 'GET' || method === 'DELETE' ? {} : await readJson(req);
        if (chatgpt && (usesChatGPT(body?.models) || usesChatGPT(body?.config?.models))) requireLocal();
        const out: any = await fn(m.slice(1), body, url);
        if (out?.__raw !== undefined) return send(res, 200, out.__raw, out.type);
        return send(res, 200, out);
      }
      throw new AppError(404, 'not_found', `No route for ${req.method} ${url.pathname}`);
    } catch (e: any) {
      const status = e instanceof AppError ? e.status : e instanceof ChatGPTError ? 400 : 500;
      if (status >= 500) console.error(`[${req.method} ${url.pathname}]`, e?.message ?? e);
      send(res, status, { error: e?.message ?? 'Server error', code: e?.code ?? 'server_error' });
    }
  };
}
