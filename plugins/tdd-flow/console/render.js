'use strict';
// Render functions and state helpers of the console page. Pure: strings in, strings out.
// Exports through module.exports in node:test, attaches to window in the browser.
(function (root) {
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rows = (cells) => cells.join('\n');
  const td = (v) => `<td>${esc(v)}</td>`;
  const table = (heads, body) => `<table>\n<thead><tr>${heads.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>\n<tbody>\n${body}\n</tbody>\n</table>`;

  function formatDuration(ms) {
    if (ms < 60000) return `${Math.round(ms / 1000)} s`;
    const min = Math.round(ms / 60000);
    if (min < 60) return `${min} min`;
    return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
  }
  const dur = (ms) => (typeof ms === 'number' && isFinite(ms) ? formatDuration(ms) : '-');
  const detailUrl = (project, slug) => `/api/p/${encodeURIComponent(project)}/spec/${encodeURIComponent(slug)}`;
  const eventsUrl = (token) => `/api/events?token=${encodeURIComponent(token)}`;
  const tokenFromSearch = (search) => new URLSearchParams(search || '').get('token') || '';
  const githubLine = (project) => (project && project.pipelineError ? 'GitHub unavailable' : '');

  const LABELS = { answer: ['Answer', 'answering…'], approve: ['Approve', 'approving…'], queue: ['Move', 'moving…'], merge: ['Merge', 'merging…'] };
  function actionState(kind, phase, error) {
    const [idle, pending] = LABELS[kind] || ['Run', 'working…'];
    if (phase === 'pending') return { label: pending, disabled: true, error: '' };
    return { label: idle, disabled: false, error: phase === 'error' ? String(error || '') : '' };
  }

  function createApi(fetchFn, token) {
    const headers = (extra) => Object.assign({ 'X-Console-Token': token }, extra);
    const get = async (url) => (await fetchFn(url, { headers: headers() })).json();
    const post = async (url, body) => (await fetchFn(url, { method: 'POST', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) })).json();
    return { get, post, spec: (project, slug) => get(detailUrl(project, slug)) };
  }

  function connect(EventSourceCtor, token, onState) {
    if (!token) { onState({ banner: 'no token: open the printed URL' }); return null; }
    const es = new EventSourceCtor(eventsUrl(token));
    es.addEventListener('open', () => onState({ banner: '' }));
    es.addEventListener('error', () => onState({ banner: 'reconnecting…' }));
    es.addEventListener('overview', (ev) => onState({ data: JSON.parse(ev.data), banner: '' }));
    return es;
  }

  // ---- overview ----
  const prCell = (r) => (r.prNumber ? (/^https:\/\//.test(r.prUrl || '') ? `<td><a href="${esc(r.prUrl)}">${esc(r.prNumber)}</a></td>` : td(r.prNumber)) : td('-'));
  function specRow(r, withProject) {
    const progress = r.total == null ? '-' : `${r.done}/${r.total}`;
    const name = r.title ? `${esc(r.title)} <small>${esc(r.slug)}</small>` : esc(r.slug);
    const open = `<button type="button" data-open-project="${esc(r.project)}" data-open-slug="${esc(r.slug)}">${name}</button>`;
    return `<tr>${rows([
      `<td>${open}</td>`,
      withProject ? td(r.projectName) : '',
      td(r.status), td(r.phase || '-'), td(progress), td(r.task || '-'), prCell(r), td(r.ci || '-'),
      r.waitingFor ? `<td><strong>waiting:</strong> ${esc(r.waitingFor.reason)}</td>` : '<td></td>',
    ])}</tr>`;
  }
  const specHeads = (withProject) => ['Spec'].concat(withProject ? ['Project'] : [], ['Status', 'Phase', 'Done', 'Task', 'PR', 'CI', 'Waiting']);
  const specTable = (list, withProject) => table(specHeads(withProject), list.map((r) => specRow(r, withProject)).join('\n'));

  function queueMoves(q, i, list) {
    if (q.wave !== 1) return [];
    const wave1 = list.filter((e) => e.wave === 1);
    const at = wave1.indexOf(q);
    if (wave1.length < 2) return [];
    return at === 0 ? ['down'] : at === wave1.length - 1 ? ['top', 'up'] : ['top', 'up', 'down'];
  }
  function renderQueue(p) {
    const list = p.queue || [];
    if (!list.length) return '';
    const items = list.map((q, i) => {
      const buttons = queueMoves(q, i, list).map((m) => `<button type="button" data-action="queue" data-move="${m}" data-project="${esc(p.id)}" data-slug="${esc(q.slug)}" aria-label="${m} ${esc(q.slug)} in ${esc(p.name)}">${m}</button>`).join(' ');
      return `<li>${esc(q.slug)} ${esc(q.title)} wave ${esc(q.wave)} ${esc(q.why)} ${buttons} <span data-error role="alert"></span></li>`;
    });
    return `<h3>Queue</h3>\n<ol>${items.join('')}</ol>`;
  }

  function renderOverview(data, filter) {
    const all = filter === undefined || filter === 'all' || !filter;
    const projects = (data.projects || []).filter((p) => all || p.id === filter);
    const waiting = (data.waiting || []).filter((r) => all || r.project === filter);
    if (!(data.projects || []).length) return '<p>no projects yet: run the autopilot or analyze-requirements in a repo, or tdd-flow console --add &lt;path&gt;</p>';
    const options = [`<option value="all"${all ? ' selected' : ''}>all projects</option>`]
      .concat((data.projects || []).map((p) => `<option value="${esc(p.id)}"${p.id === filter ? ' selected' : ''}>${esc(p.name)}</option>`));
    const out = [`<p><label for="project-filter">Project</label> <select id="project-filter">${options.join('')}</select></p>`];
    out.push('<h2>Waiting for you</h2>');
    out.push(waiting.length ? specTable(waiting, true) : '<p>nothing waiting for you</p>');
    for (const p of projects) {
      out.push(`<h2>${esc(p.name)}</h2>`);
      const gh = githubLine(p);
      if (gh) out.push(`<p>${esc(gh)}</p>`);
      if (p.available === false) out.push(`<p>unavailable: ${esc(p.reason)}</p>`);
      else out.push((p.rows || []).length ? specTable(p.rows, false) : '<p>no specs yet</p>');
      const queue = renderQueue(p);
      if (queue) out.push(queue);
    }
    return out.join('\n');
  }

  // ---- analysis ----
  const wall = (run) => { const ms = Date.parse(run.end) - Date.parse(run.start); return isFinite(ms) ? ms : null; };
  const byTimeDesc = (list, key) => list.slice().sort((a, b) => (b[key] || 0) - (a[key] || 0));
  function longestTable(heads, list, cells) {
    return table(heads.concat('Note'), list.map((x, i) => `<tr${i === 0 ? ' class="longest"' : ''}>${rows(cells(x).map(td).concat(td(i === 0 ? 'longest' : '')))}</tr>`).join('\n'));
  }
  function renderBreakdown(run) {
    const b = run.breakdown;
    return `<details><summary>Breakdown: ${esc(run.mode)}</summary>\n<h4>Phases</h4>\n`
      + longestTable(['Phase', 'Time', 'Claude time', 'Agents', 'Tokens'], byTimeDesc(b.phases || [], 'wallMs'),
        (p) => [p.phase, dur(p.wallMs), dur(p.claudeMs), p.agents, p.tokens])
      + '\n<h4>Agents</h4>\n'
      + longestTable(['Agent', 'Phase', 'Model', 'Time', 'Tokens'], byTimeDesc(b.agents || [], 'ms'),
        (a) => [a.label, a.phase, a.model, dur(a.ms), a.tokens])
      + '\n</details>';
  }
  function renderAnalysis(analysis) {
    const runs = (analysis && analysis.runs) || [];
    if (!runs.length) return '<h2>Analysis</h2>\n<p>no analysis recorded</p>';
    const body = runs.map((r) => `<tr>${rows([td(r.mode), td(r.status), td(dur(wall(r))), td(dur(r.claudeMs)), td(r.tokens == null ? '-' : r.tokens)])}</tr>`).join('\n');
    const extra = runs.map((r) => (r.breakdown ? renderBreakdown(r) : `<p>${esc(r.mode)}: ${esc(r.breakdownReason || 'no breakdown')}</p>`)).join('\n');
    return `<h2>Analysis</h2>\n${table(['Mode', 'Status', 'Wall time', 'Claude time', 'Tokens'], body)}\n${extra}`;
  }

  // ---- detail ----
  function renderDetail(d) {
    const out = ['<p><button type="button" data-back="1">Back to overview</button></p>'];
    out.push(`<h1>${esc(d.title || d.slug)}</h1>`);
    out.push(`<p>Project: ${esc(d.projectName)} · ${esc(d.slug)} · status ${esc(d.status)}</p>`);
    if (d.reason) out.push(`<p>Run: ${esc(d.reason)}</p>`);
    const pr = d.prNumber ? (/^https:\/\//.test(d.prUrl || '') ? `<a href="${esc(d.prUrl)}">PR #${esc(d.prNumber)}</a>` : `PR #${esc(d.prNumber)}`) : 'no PR';
    out.push(`<p>${pr} · CI ${esc(d.checks || '-')}</p>`);
    const kind = d.waitingFor && d.waitingFor.kind;
    const attrs = `data-project="${esc(d.project)}" data-slug="${esc(d.slug)}"`;
    if (kind) out.push(`<p><strong>Waiting:</strong> ${esc(d.waitingFor.reason)}</p>`);
    if (kind === 'approve-spec') out.push(`<p><button type="button" data-action="approve" ${attrs}>Approve</button> <span data-error role="alert"></span></p>`);
    if (kind === 'merge' || kind === 'merge-spec') out.push(`<p><button type="button" data-action="merge" ${attrs} data-kind="${kind === 'merge' ? 'feature' : 'spec'}">Merge</button> <span data-error role="alert"></span></p>`);
    if (d.attach) out.push(`<p><button type="button" data-copy="${esc(d.attach)}">Copy attach command</button></p>`);
    out.push('<h2>Questions</h2>');
    const open = d.openQuestions || [];
    out.push(open.length ? open.map((q) => `<form data-action="answer" ${attrs} data-id="${esc(q.id)}">
<p><strong>${esc(q.id)}</strong> ${esc(q.text)}${q.assumption ? ` <em>assumption: ${esc(q.assumption)}</em>` : ''}</p>
<label for="answer-${esc(q.id)}">Answer to ${esc(q.id)}</label>
<textarea id="answer-${esc(q.id)}" name="answer"></textarea>
<button type="submit">Answer</button> <span data-error role="alert"></span>
</form>`).join('\n') : '<p>no open questions</p>');
    const resolved = d.resolvedQuestions || [];
    if (resolved.length) out.push('<ul>' + resolved.map((q) => `<li>${esc(q.id)}: ${esc(q.answer)} ${esc(q.date)}</li>`).join('\n') + '</ul>');
    out.push('<h2>Tasks</h2>');
    out.push((d.tasks || []).length ? table(['Task', 'Title', 'Done'], d.tasks.map((t) => `<tr>${rows([td(t.id), td(t.title), td(t.done ? 'yes' : 'no')])}</tr>`).join('\n')) : '<p>no tasks yet</p>');
    out.push('<h2>Review</h2>');
    out.push((d.findings || []).length ? d.findings.map((f) => `<h3>${esc(f.heading)}</h3>\n<p>${esc(f.text)}</p>`).join('\n') : '<p>no findings recorded</p>');
    out.push(renderAnalysis(d.analysis));
    return out.join('\n');
  }

  // ---- timing ----
  function barRows(list) {
    const body = list.map((b) => {
      const pct = Math.round((b.share || 0) * 100);
      return `<tr${b.top ? ' class="bottleneck"' : ''}>${rows([td(b.group), td(dur(b.ms)), `<td><meter min="0" max="100" value="${pct}">${pct}%</meter> ${pct}%</td>`, td(b.top ? 'bottleneck' : '')])}</tr>`;
    }).join('\n');
    return table(['Group', 'Time', 'Share', 'Note'], body);
  }
  function bottlenecksOf(x) {
    if (x.bottlenecks && x.bottlenecks.length) return x.bottlenecks;
    const entries = Object.entries(x.groups || {}).sort((a, b) => b[1] - a[1]);
    const sum = entries.reduce((s, e) => s + e[1], 0);
    return entries.map(([group, ms], i) => ({ group, ms, share: sum ? ms / sum : 0, top: i === 0 }));
  }
  function timingBlock(x) {
    const list = bottlenecksOf(x);
    if (!list.length) return '<p>no timing recorded</p>';
    const top = list.find((b) => b.top) || list[0];
    return `<p>Bottleneck: ${esc(top.group)} (${esc(dur(top.ms))})</p>\n${barRows(list)}`;
  }
  function renderTiming(data) {
    const projects = data.projects || [];
    if (!projects.length) return '<p>no timing recorded yet</p>';
    const out = ['<h2>Total</h2>', timingBlock(data.total || {})];
    for (const p of projects) {
      out.push(`<h2>${esc(p.name)}</h2>`, timingBlock((p.timing && p.timing.total) || {}));
      for (const [slug, s] of Object.entries((p.timing && p.timing.specs) || {})) out.push(`<h3>${esc(slug)}</h3>`, timingBlock(s));
    }
    return out.join('\n');
  }

  // ---- merge confirmation dialog ----
  function renderMergeDialog(info) {
    return `<div role="dialog" aria-modal="true" aria-labelledby="merge-title">
<h2 id="merge-title">Merge ${esc(info.projectName)} PR #${esc(info.prNumber)}</h2>
<p>${esc(info.title)}</p>
<button type="button" data-merge-confirm>Confirm</button>
<button type="button" data-merge-cancel>Cancel</button>
</div>`;
  }

  // Delegates click and keydown on host: Merge opens the dialog, Escape or Cancel closes it, Confirm posts.
  function createMergeDialog({ host, post, describe }) {
    let button = null;
    const close = () => { host.innerHTML = ''; if (button) button.focus(); };
    host.addEventListener('click', (ev) => {
      const t = ev.target;
      const merge = t.closest('[data-action="merge"]');
      if (merge) {
        button = merge;
        host.innerHTML = renderMergeDialog(describe(merge));
        host.querySelector('[data-merge-confirm]').focus();
      } else if (t.closest('[data-merge-cancel]')) {
        close();
      } else if (t.closest('[data-merge-confirm]')) {
        const body = { project: button.getAttribute('data-project'), slug: button.getAttribute('data-slug'), kind: button.getAttribute('data-kind'), confirm: true };
        host.innerHTML = '';
        button.textContent = LABELS.merge[1];
        button.disabled = true;
        post('/api/action/merge', body);
      }
    });
    host.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && button && host.querySelector('[role="dialog"]')) close(); });
  }

  // ---- page controller ----
  const firstLine = (text) => String(text || '').split('\n').find((l) => l.trim()) || '';
  const JOB_PHASE = { running: 'pending', error: 'error', timeout: 'error' };

  // Wires the page: live overview, filter, detail, actions. View state lives here; the DOM is only written, never read back.
  function startPage({ root, fetch: fetchFn, EventSource: EventSourceCtor, search }) {
    const token = tokenFromSearch(search);
    const headers = (extra) => Object.assign({ 'X-Console-Token': token }, extra);
    const state = { view: 'overview', project: '', slug: '', filter: 'all', dialogOpen: false };
    let data = null;
    let detail = null;

    const send = async (url, body) => {
      try {
        const res = await fetchFn(url, { method: 'POST', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
        if (res.ok) return { ok: true };
        return { ok: false, error: firstLine(await res.text()) || `HTTP ${res.status}` };
      } catch (err) {
        return { ok: false, error: String(err && err.message || err) };
      }
    };
    const showState = (button, kind, phase, error) => {
      const st = actionState(kind, phase, error);
      button.textContent = st.label;
      button.disabled = st.disabled;
      const holder = button.closest('p, form');
      const line = holder && holder.querySelector('[data-error]');
      if (line) line.textContent = st.error;
    };
    const runQueue = async (button) => {
      button.disabled = true;
      const res = await send('/api/action/queue', { project: button.getAttribute('data-project'), slug: button.getAttribute('data-slug'), action: button.getAttribute('data-move') });
      button.disabled = false;
      const line = button.closest('li') && button.closest('li').querySelector('[data-error]');
      if (line) line.textContent = res.ok ? '' : res.error;
    };
    const runAction = async (button, kind, url, body) => {
      showState(button, kind, 'pending');
      const res = await send(url, body);
      showState(button, kind, res.ok ? 'idle' : 'error', res.error);
    };

    const renderOverviewPage = () => { if (data) root.innerHTML = renderOverview(data, state.filter); };
    const renderDetailPage = () => { root.innerHTML = `${renderDetail(detail)}<div data-merge-host></div>`; };
    const updateMergeButtons = () => {
      const jobs = (data && data.jobs) || [];
      for (const button of root.querySelectorAll('[data-action="merge"]')) {
        const mine = jobs.filter((j) => j.project === button.getAttribute('data-project') && j.slug === button.getAttribute('data-slug') && j.kind === button.getAttribute('data-kind'));
        const job = mine[mine.length - 1];
        if (job) showState(button, 'merge', JOB_PHASE[job.state] || 'idle', job.error);
      }
    };

    const mergeHost = {
      addEventListener: (type, fn) => root.addEventListener(type, fn),
      querySelector: (sel) => { const h = root.querySelector('[data-merge-host]'); return h && h.querySelector(sel); },
      set innerHTML(html) { const h = root.querySelector('[data-merge-host]'); if (h) h.innerHTML = html; },
    };
    createMergeDialog({
      host: mergeHost,
      describe: () => ({ projectName: detail.projectName, prNumber: detail.prNumber, title: detail.title || detail.slug }),
      post: async (url, body) => {
        const res = await send(url, body);
        const button = root.querySelector('[data-action="merge"]');
        if (!res.ok && button) showState(button, 'merge', 'error', res.error);
        return res;
      },
    });

    const open = async (project, slug) => {
      Object.assign(state, { view: 'detail', project, slug });
      const res = await fetchFn(detailUrl(project, slug), { headers: headers() });
      const loaded = await res.json();
      if (state.view !== 'detail' || state.slug !== slug || state.project !== project) return;
      detail = loaded;
      renderDetailPage();
    };

    root.addEventListener('click', (ev) => {
      const t = ev.target;
      const openBtn = t.closest('[data-open-slug]');
      const approve = t.closest('[data-action="approve"]');
      const queueBtn = t.closest('[data-action="queue"]');
      if (queueBtn) runQueue(queueBtn);
      else if (openBtn) open(openBtn.getAttribute('data-open-project'), openBtn.getAttribute('data-open-slug'));
      else if (t.closest('[data-back]')) { state.view = 'overview'; renderOverviewPage(); }
      else if (approve) runAction(approve, 'approve', '/api/action/approve', { project: approve.getAttribute('data-project'), slug: approve.getAttribute('data-slug') });
      state.dialogOpen = !!root.querySelector('[role="dialog"]');
    });
    root.addEventListener('keydown', () => { state.dialogOpen = !!root.querySelector('[role="dialog"]'); });
    root.addEventListener('change', (ev) => {
      const select = ev.target.closest('select');
      if (!select) return;
      state.filter = select.value;
      if (state.view === 'overview') renderOverviewPage();
    });
    root.addEventListener('submit', (ev) => {
      const form = ev.target.closest('form[data-action="answer"]');
      if (!form) return;
      ev.preventDefault();
      runAction(form.querySelector('button'), 'answer', '/api/action/answer-decision', {
        project: form.getAttribute('data-project'), slug: form.getAttribute('data-slug'), id: form.getAttribute('data-id'), answer: form.querySelector('textarea').value,
      });
    });

    return connect(EventSourceCtor, token, (next) => {
      if (next.data) {
        data = next.data;
        if (state.view === 'overview') renderOverviewPage(); else updateMergeButtons();
      } else if (next.banner && !data) root.innerHTML = `<p>${esc(next.banner)}</p>`;
    });
  }

  const api = { startPage, createMergeDialog, formatDuration,detailUrl, eventsUrl, tokenFromSearch, githubLine, actionState, createApi, connect, renderOverview, renderDetail, renderTiming };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ConsoleRender = api;
})(typeof window !== 'undefined' ? window : globalThis);
