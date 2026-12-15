'use strict';
// Render functions, state helpers and the page controller of the console page. Render functions are pure: strings in, strings out.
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

  // ---- shared parts ----
  // Spec text is markdown: inline code and bold are marked up after escaping.
  const prose = (v) => esc(v).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  const ICONS = {
    top: 'M3 2.5h10M8 13.5V6M4.5 9.5 8 6l3.5 3.5',
    up: 'M8 13V3M4 7l4-4 4 4',
    down: 'M8 3v10M4 9l4 4 4-4',
    out: 'M6 3.5H3.5v9h9V10M9 3.5h3.5V7M12.5 3.5 7 9',
    later: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM8 5v3.2l2 1.3',
    copy: 'M5.5 5.5h7v8h-7ZM3.5 10.5v-8h7',
    tag: 'M2.5 8.5V2.5h6l5 5-6 6ZM5.5 5.5h.01',
  };
  const icon = (name) => `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="${ICONS[name]}"></path></svg>`;
  const outLink = (url, label, name) => (/^https:\/\//.test(url || '')
    ? `<a class="out" href="${esc(url)}" target="_blank" rel="noopener" aria-label="${esc(name)}">${esc(label)}${icon('out')}</a>` : '');
  const issueLink = (r) => { const label = r.issueNumber ? `#${r.issueNumber}` : 'issue'; return outLink(r.issueUrl, label, `Open issue ${label}`); };
  const prLink = (r) => (r.prNumber ? outLink(r.prUrl, `#${r.prNumber}`, `Open PR #${r.prNumber}`) || `#${esc(r.prNumber)}` : '');

  // Spec state -> colour step of the progress scale; a stopped run is a system state, not a step.
  const TONES = {
    draft: 'draft', 'spec-pr': 'draft', approved: 'queued', queued: 'queued', starting: 'running', running: 'running',
    done: 'done', implemented: 'done', merged: 'merged', blocked: 'stopped', failed: 'stopped', stalled: 'stopped',
  };
  const stateBadge = (status) => `<span class="badge st-${TONES[status] || 'skipped'}">${esc(status || 'unknown')}</span>`;
  const ciWord = (ci) => (!ci || ci === 'none' ? '' : `<span class="ci-${['pass', 'fail', 'pending'].includes(ci) ? ci : 'unknown'}">${esc(ci)}</span>`);

  /** Folder tabs. Every panel is in the page and only the chosen one is shown, so switching never drops a typed answer. */
  function tabSet(group, tabs, selected) {
    const on = tabs.some((t) => t.id === selected) ? selected : tabs[0].id;
    const count = (t) => (t.count == null ? '' : ` <span class="count${t.alert ? ' alert' : ''}">${esc(t.count)}</span>`);
    const heads = tabs.map((t) => `<button type="button" role="tab" id="${group}-tab-${t.id}" data-tab="${t.id}" data-tab-group="${group}" aria-controls="${group}-${t.id}" aria-selected="${t.id === on}"${t.id === on ? '' : ' tabindex="-1"'}>${esc(t.label)}${count(t)}</button>`);
    const panels = tabs.map((t) => `<section role="tabpanel" id="${group}-${t.id}" data-panel="${t.id}" data-tab-group="${group}" aria-labelledby="${group}-tab-${t.id}"${t.id === on ? '' : ' hidden'}>\n${t.html}\n</section>`);
    return `<div class="tabs" role="tablist">${heads.join('')}</div>\n${panels.join('\n')}`;
  }
  /** A list with fixed column widths (class c-<column>), so the columns of every project stand under each other. */
  const grid = (kind, cols, body) => `<table class="grid ${kind}">\n<thead><tr>${cols.map(([col, label]) => `<th class="c-${col}">${esc(label)}</th>`).join('')}</tr></thead>\n<tbody>\n${body}\n</tbody>\n</table>`;
  const cell = (col, html) => `<td class="c-${col}">${html || '-'}</td>`;
  const clipped = (text, cls) => `<span${cls ? ` class="${cls}"` : ''} title="${esc(text)}">${esc(text)}</span>`;

  // ---- overview ----
  const CELLS = {
    issue: issueLink,
    title: (r) => `<button type="button" class="link" title="${esc(r.title || r.slug)}" data-open-project="${esc(r.project)}" data-open-slug="${esc(r.slug)}">${esc(r.title || r.slug)}</button>`,
    project: (r) => esc(r.projectName),
    state: (r) => stateBadge(r.status),
    step: (r) => [r.phase, r.task].filter(Boolean).map(esc).join(' '),
    tasks: (r) => (r.total == null ? '' : `${esc(r.done)}/${esc(r.total)}`),
    pr: prLink,
    ci: (r) => ciWord(r.ci),
    needs: (r) => (r.waitingFor ? clipped(r.waitingFor.reason, 'needs') : ''),
  };
  const WAITING_COLS = [['issue', 'Issue'], ['title', 'Spec'], ['project', 'Project'], ['needs', 'What it needs'], ['state', 'State'], ['pr', 'PR'], ['ci', 'CI']];
  const SPEC_COLS = [['issue', 'Issue'], ['title', 'Spec'], ['state', 'State'], ['step', 'Step'], ['tasks', 'Tasks'], ['pr', 'PR'], ['ci', 'CI'], ['needs', 'Waits for you']];
  const specGrid = (kind, cols, list) => grid(kind, cols, list.map((r) => `<tr>${rows(cols.map(([col]) => cell(col, CELLS[col](r))))}</tr>`).join('\n'));

  const MOVES = [['top', 'Move to the top'], ['up', 'Move up'], ['down', 'Move down']];
  const QUEUE_COLS = [['pos', 'Order'], ['issue', 'Issue'], ['title', 'Spec'], ['why', 'Start'], ['moves', 'Move']];
  function moveButtons(p, q, wave1) {
    if (q.wave !== 1 || wave1.length < 2) return '';
    const at = wave1.indexOf(q);
    // A move that would change nothing keeps its place greyed out, so the buttons of all rows stand under each other.
    return MOVES.map(([move, label]) => ((move === 'down' ? at < wave1.length - 1 : at > 0)
      ? `<button type="button" class="icon" data-action="queue" data-move="${move}" data-project="${esc(p.id)}" data-slug="${esc(q.slug)}" title="${label}" aria-label="${move}: ${esc(q.slug)} in ${esc(p.name)}">${icon(move)}</button>`
      : `<span class="icon off" aria-hidden="true">${icon(move)}</span>`)).join('');
  }
  function queueGrid(p) {
    const wave1 = p.queue.filter((q) => q.wave === 1);
    return grid('queue', QUEUE_COLS, p.queue.map((q, i) => `<tr>${rows([
      cell('pos', String(i + 1)), cell('issue', issueLink(q)), cell('title', CELLS.title({ ...q, project: p.id })),
      cell('why', clipped(q.why || (q.wave === 1 ? 'ready to start' : `wave ${q.wave}`))),
      `<td class="c-moves">${moveButtons(p, q, wave1)}<span data-error role="alert"></span></td>`,
    ])}</tr>`).join('\n'));
  }
  const projectHead = (p, count) => `<h2>${esc(p.name)} <span class="dim">${count}</span></h2>`;
  function projectSpecs(p) {
    const list = p.rows || [];
    const gh = githubLine(p) ? `<p class="notice warning">${esc(githubLine(p))}: ${esc(p.pipelineError)}</p>\n` : '';
    if (p.available === false) return `${projectHead(p, 0)}\n<p class="notice">unavailable: ${esc(p.reason)}</p>`;
    return `${projectHead(p, list.length)}\n${gh}${list.length ? specGrid('specs', SPEC_COLS, list) : '<p class="empty">no specs yet</p>'}`;
  }

  // ---- issues ----
  const ISSUE_GROUPS = [['now', 'Can be analyzed now'], ['later', 'Later']];
  const issueNumber = (i) => outLink(i.url, `#${i.number}`, `Open issue #${i.number}`) || `#${esc(i.number)}`;
  const waitsOn = (d) => (d.url ? outLink(d.url, d.ref, `Open ${d.ref}`) : esc(d.ref));
  const LATER_LABEL = 'later';
  const laterLabel = (i) => (i.labels || []).find((l) => String(l).toLowerCase() === LATER_LABEL);
  const issueKey = (projectId, number) => `${projectId}:${number}`;
  const iconButton = (name, label, title, attrs = '') => `<button type="button" class="icon-btn" aria-label="${esc(label)}" title="${esc(title)}" ${attrs}>${icon(name)}</button>`;
  function issueRow(p, i, ui) {
    const key = issueKey(p.id, i.number);
    const labels = (i.labels || []).map((l) => `<span class="label">${esc(l)}</span>`).join(' ');
    const waits = (i.waitsOn || []).length ? `<span class="dim">waits on ${i.waitsOn.map(waitsOn).join(', ')}</span>` : '';
    const parked = !!laterLabel(i);
    const target = `data-project="${esc(p.id)}" data-number="${esc(i.number)}"`;
    const actions = `<span class="row-actions">${iconButton('later', 'Later', parked ? 'Remove the later label' : 'Park this issue with the later label', `data-issue-later ${target} aria-pressed="${parked}"`)}`
      + `${iconButton('copy', 'Copy analyze command', 'Copy the analyze command', `data-issue-copy="/tdd-flow:analyze-requirements ${esc(i.number)}"`)}`
      + `${iconButton('tag', 'Edit labels', 'Edit labels', `data-issue-labels ${target}`)}</span>`;
    const error = ui.errors && ui.errors[key] ? `<span class="error" role="alert">${esc(ui.errors[key])}</span>` : '';
    return `<li><span class="i-num">${issueNumber(i)}</span> <span class="i-title" title="${esc(i.title)}">${esc(i.title)}</span> <span class="i-labels">${labels}</span> <span class="i-deps">${waits}</span> ${actions}${error}</li>`;
  }
  function projectIssues(ui) {
    return (p) => {
      if (p.reason) return `<h2>${esc(p.name)}</h2>\n<p class="notice">unavailable: ${esc(p.reason)}</p>`;
      const groups = ISSUE_GROUPS.map(([group, title]) => {
        const list = (p.issues || []).filter((i) => i.group === group);
        return `<h3>${esc(title)} <span class="dim">${list.length}</span></h3>\n${list.length ? `<ul class="issues">\n${list.map((i) => issueRow(p, i, ui)).join('\n')}\n</ul>` : '<p class="empty">no issues in this group</p>'}`;
      });
      return `<h2>${esc(p.name)}</h2>\n${groups.join('\n')}`;
    };
  }
  // The label dialog: every repository label as a checkbox, a field for a new one. Its state lives in the page controller.
  function labelDialog(dlg, projects) {
    const p = (projects || []).find((x) => x.id === dlg.project);
    const names = [...new Set([...((p && p.labels) || []), ...dlg.orig])];
    const boxes = names.map((n, k) => `<label><input type="checkbox" id="dlg-label-${k}" data-dlg-label="${esc(n)}"${dlg.ticks.has(n) ? ' checked' : ''}> ${esc(n)}</label>`).join('\n');
    return `<div role="dialog" aria-modal="true" aria-labelledby="labels-title">
<h2 id="labels-title">Labels of #${esc(dlg.number)}</h2>
<div class="dlg-labels">
${boxes}
</div>
<span>New label</span> <input type="text" id="dlg-new" aria-label="New label" value="${esc(dlg.name)}">
${dlg.error ? `<p class="error" role="alert">${esc(dlg.error)}</p>` : ''}
<p><button type="button" data-dlg="save"${dlg.saving ? ' disabled' : ''}>Save</button> <button type="button" data-dlg="cancel">Cancel</button></p>
</div>`;
  }
  function renderIssues(issues, shown, ui = {}) {
    if (!issues) return '<p class="empty">loading issues…</p>';
    const list = shown(issues.projects);
    const dialog = ui.dialog ? labelDialog(ui.dialog, issues.projects) : '';
    return `${list.length ? list.map(projectIssues(ui)).join('\n') : '<p class="empty">no projects</p>'}${dialog}`;
  }

  /** The overview page. tab: waiting | specs | issues | queue | timing (default: waiting when something waits, else specs); timing and issues: the /api/timing and /api/issues answers, unset until loaded. */
  function renderOverview(data, filter, tab, timing, issues, ui) {
    const known = data.projects || [];
    const all = !filter || filter === 'all';
    const shown = (list) => (list || []).filter((p) => all || p.id === filter);
    const projects = shown(known);
    const waiting = (data.waiting || []).filter((r) => all || r.project === filter);
    const registry = data.registryError ? `<p class="notice error">${esc(data.registryError)}</p>\n` : '';
    if (!known.length) return `<header class="bar"><h1>tdd-flow console</h1></header>\n${registry}<p class="empty">no projects yet: run the autopilot or analyze-requirements in a repo, or tdd-flow console --add &lt;path&gt;</p>`;
    const options = [`<option value="all"${all ? ' selected' : ''}>all projects</option>`]
      .concat(known.map((p) => `<option value="${esc(p.id)}"${p.id === filter ? ' selected' : ''}>${esc(p.name)}</option>`));
    const queued = projects.filter((p) => (p.queue || []).length);
    const total = (key) => projects.reduce((n, p) => n + (p[key] || []).length, 0);
    const tabs = [
      { id: 'waiting', label: 'Waiting for you', count: waiting.length, alert: waiting.length > 0, html: `<h2 class="sr">Waiting for you</h2>\n${waiting.length ? specGrid('waiting', WAITING_COLS, waiting) : '<p class="empty">nothing waiting for you</p>'}` },
      { id: 'specs', label: 'Specs', count: total('rows'), html: projects.map(projectSpecs).join('\n') },
      { id: 'issues', label: 'Issues', html: renderIssues(issues, shown, ui) },
      { id: 'queue', label: 'Queue', count: total('queue'), html: queued.length ? queued.map((p) => `${projectHead(p, p.queue.length)}\n${queueGrid(p)}`).join('\n') : '<p class="empty">no approved spec is waiting to start</p>' },
      { id: 'timing', label: 'Timing', html: timing ? renderTiming({ ...timing, projects: shown(timing.projects) }, !all) : '<p class="empty">loading times…</p>' },
    ];
    return `<header class="bar"><h1>tdd-flow console</h1><div class="filter"><label for="project-filter">Project</label> <select id="project-filter">${options.join('')}</select></div></header>
${registry}${tabSet('main', tabs, tab || (waiting.length ? 'waiting' : 'specs'))}`;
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
    if (!runs.length) return '<h2 class="sr">Analysis</h2>\n<p class="empty">no analysis recorded</p>';
    const body = runs.map((r) => `<tr>${rows([td(r.mode), td(r.status), td(dur(wall(r))), td(dur(r.claudeMs)), td(r.tokens == null ? '-' : r.tokens)])}</tr>`).join('\n');
    const extra = runs.map((r) => (r.breakdown ? renderBreakdown(r) : `<p class="empty">${esc(r.mode)}: ${esc(r.breakdownReason || 'no breakdown')}</p>`)).join('\n');
    return `<h2 class="sr">Analysis</h2>\n${table(['Mode', 'Status', 'Wall time', 'Claude time', 'Tokens'], body)}\n${extra}`;
  }

  // ---- detail ----
  const BACK = '<p class="back"><button type="button" class="link" data-back="1">Back to overview</button></p>';
  const specAttrs = (d) => `data-project="${esc(d.project)}" data-slug="${esc(d.slug)}"`;
  const decisionOf = (d) => (d.decision && d.decision.id ? d.decision : null);

  /** The strip above the detail's tabs: name, facts, what it waits for and the actions. */
  function renderIdentity(d) {
    const kind = d.waitingFor && d.waitingFor.kind;
    const facts = [['State', stateBadge(d.status)], ['Issue', issueLink(d)], ['PR', prLink(d)], ['CI', ciWord(d.ci || d.checks)], ['Project', esc(d.projectName)]];
    const actions = [];
    if (kind === 'approve-spec') actions.push(`<button type="button" class="primary" data-action="approve" ${specAttrs(d)}>Approve</button>`);
    if (kind === 'merge' || kind === 'merge-spec') actions.push(`<button type="button" class="primary" data-action="merge" ${specAttrs(d)} data-kind="${kind === 'merge' ? 'feature' : 'spec'}">Merge</button>`);
    if (d.attach) actions.push(`<button type="button" data-copy="${esc(d.attach)}">Copy attach command</button>`);
    // A spec that never ran has no run to report: its details only say that no session was found.
    const why = ['draft', 'spec-pr'].includes(d.status) ? '' : d.details;
    return `<h1>${esc(d.title || d.slug)}</h1>
<p class="slug">${esc(d.slug)}</p>
<dl>${facts.map(([name, value]) => `<div><dt>${name}</dt><dd>${value || '-'}</dd></div>`).join('')}</dl>
${d.waitingFor ? `<p class="needs">${esc(d.waitingFor.reason)}</p>\n` : ''}${why ? `<p>Run: ${esc(why)}</p>\n` : ''}${actions.length ? `<p class="actions">${actions.join(' ')} <span data-error role="alert"></span></p>` : ''}`;
  }

  // Only the decision a blocked run stopped on can be answered from the page; the CLI refuses any other question.
  function answerForm(d, q) {
    return `<form data-action="answer" ${specAttrs(d)} data-id="${esc(q.id)}">
<p><span class="id">${esc(q.id)}</span> ${prose(q.question)}</p>
${q.recommendation ? `<p class="dim">Recommended: ${prose(q.recommendation)}</p>\n` : ''}<label for="answer-${esc(q.id)}">Answer to ${esc(q.id)}</label>
<textarea id="answer-${esc(q.id)}" name="answer"></textarea>
<p><button type="submit" class="primary">Answer</button> <span data-error role="alert"></span></p>
</form>`;
  }
  const questionList = (list, body) => `<ol class="questions">${list.map((q) => `<li><span class="id">${esc(q.id)}</span><div>${body(q)}</div></li>`).join('\n')}</ol>`;
  function renderQuestions(d) {
    const decision = decisionOf(d);
    const open = (d.openQuestions || []).filter((q) => !decision || q.id !== decision.id);
    const resolved = d.resolvedQuestions || [];
    const out = [];
    if (decision) out.push('<h2>Decision the run waits for</h2>', answerForm(d, decision));
    if (open.length) {
      const command = `/tdd-flow:resolve-questions ${d.slug}`;
      out.push(`<h2>Open <span class="dim">${open.length}</span></h2>`);
      if (d.status === 'draft') out.push(`<p class="notice">Answer these in Claude: <code>${esc(command)}</code> <button type="button" data-copy="${esc(command)}">Copy command</button></p>`);
      out.push(questionList(open, (q) => `<p>${prose(q.question)}</p>${q.assumption ? `<p class="dim">If unanswered: ${prose(q.assumption)}</p>` : ''}`));
    }
    if (!decision && !open.length) out.push('<p class="empty">no open questions</p>');
    if (resolved.length) {
      out.push(`<h2>Resolved <span class="dim">${resolved.length}</span></h2>`);
      out.push(questionList(resolved, (q) => `${q.question ? `<p class="dim">${prose(q.question)}</p>` : ''}<p>${prose(q.answer)} <span class="dim">${esc(q.date)}</span></p>`));
    }
    return out.join('\n');
  }
  const taskItem = (t) => `<li${t.done ? ' class="done"' : ''}><span class="mark">${t.done ? '✓' : ''}<span class="sr">${t.done ? 'done' : 'open'}</span></span><span class="id">${esc(t.id)}</span><p>${prose(t.title)}</p></li>`;

  /** The detail page. tab: questions | tasks | review | analysis (default: questions when one is open or there are no tasks, else tasks). */
  function renderDetail(d, tab) {
    const tasks = d.tasks || [];
    const findings = d.findings || [];
    const decision = decisionOf(d);
    const openCount = new Set((d.openQuestions || []).map((q) => q.id).concat(decision ? [decision.id] : [])).size;
    const tabs = [
      { id: 'questions', label: 'Questions', count: openCount, alert: openCount > 0, html: renderQuestions(d) },
      { id: 'tasks', label: 'Tasks', count: `${tasks.filter((t) => t.done).length}/${tasks.length}`, html: tasks.length ? `<ol class="tasks">${tasks.map(taskItem).join('\n')}</ol>` : '<p class="empty">no tasks yet</p>' },
      { id: 'review', label: 'Review', count: findings.length, html: findings.length ? findings.map((f) => `<h2>${esc(f.heading)}</h2>\n<div class="finding">${prose(f.text)}</div>`).join('\n') : '<p class="empty">no findings recorded</p>' },
      { id: 'analysis', label: 'Analysis', count: ((d.analysis && d.analysis.runs) || []).length, html: renderAnalysis(d.analysis) },
    ];
    return `${BACK}\n<header class="identity" data-identity>${renderIdentity(d)}</header>\n${tabSet('detail', tabs, tab || (openCount || !tasks.length ? 'questions' : 'tasks'))}`;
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
  const timeOf = (x) => bottlenecksOf(x || {}).reduce((sum, b) => sum + b.ms, 0);
  function timingBlock(x) {
    const list = bottlenecksOf(x);
    if (!list.length) return '<p class="empty">no timing recorded</p>';
    const top = list.find((b) => b.top) || list[0];
    return `<p class="lead">Bottleneck: ${esc(top.group)} (${esc(dur(top.ms))})</p>\n${barRows(list)}`;
  }
  function projectTiming(p) {
    const head = `<h2>${esc(p.name)}</h2>`;
    if (p.reason) return `${head}\n<p class="notice">unavailable: ${esc(p.reason)}</p>`;
    const specs = byTimeDesc(Object.entries((p.timing && p.timing.specs) || {}).map(([slug, x]) => ({ slug, x, ms: timeOf(x) })), 'ms');
    const timed = specs.filter((s) => s.ms > 0);
    const missing = specs.length - timed.length;
    const out = [head];
    if (timed.length) out.push(timingBlock(p.timing.total || {}));
    for (const s of timed) out.push(`<details><summary>${esc(s.slug)} <span class="dim">${esc(dur(s.ms))}</span></summary>\n${timingBlock(s.x)}\n</details>`);
    if (missing) out.push(`<p class="empty">no timing recorded for ${missing} ${missing === 1 ? 'spec' : 'specs'}: times are kept for runs started with tdd-flow 0.49.0 or newer</p>`);
    if (!specs.length) out.push('<p class="empty">no timing recorded</p>');
    return out.join('\n');
  }
  /** Times in total, per project and per spec. isFiltered: one project is chosen, so the total over all projects is left out. */
  function renderTiming(data, isFiltered) {
    const projects = data.projects || [];
    if (!projects.length) return '<p class="empty">no timing recorded yet</p>';
    const total = !isFiltered && timeOf(data.total) > 0 ? ['<h2>Total</h2>', timingBlock(data.total)] : [];
    return total.concat(projects.map(projectTiming)).join('\n');
  }

  // ---- merge confirmation dialog ----
  function renderMergeDialog(info) {
    return `<div role="dialog" aria-modal="true" aria-labelledby="merge-title">
<h2 id="merge-title">Merge ${esc(info.projectName)} PR #${esc(info.prNumber)}</h2>
<p>${esc(info.title)}</p>
<p class="actions"><button type="button" data-merge-confirm>Confirm</button> <button type="button" data-merge-cancel>Cancel</button></p>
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
  const COPIED_MS = 1500;
  // What the detail takes from the spec's overview row: only the overview knows the pipeline (spec PR, CI, what it waits for).
  const ROW_FIELDS = ['waitingFor', 'status', 'ci', 'prNumber', 'prUrl'];

  // Wires the page: live overview, tabs, filter, detail, actions. View state lives here; the DOM is only written, never read back.
  function startPage({ root, fetch: fetchFn, EventSource: EventSourceCtor, search }) {
    const token = tokenFromSearch(search);
    const headers = (extra) => Object.assign({ 'X-Console-Token': token }, extra);
    const state = { view: 'overview', project: '', slug: '', filter: 'all', tab: '' };
    let data = null;
    let detail = null;
    let timing = null;
    let issues = null;
    const ui = { errors: {}, dialog: null }; // row errors and the open label dialog survive a live re-render
    const busy = new Set();
    let identity = ''; // the detail's strip as last written

    const send = async (url, body) => {
      try {
        const res = await fetchFn(url, { method: 'POST', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
        if (res.ok) return { ok: true };
        return { ok: false, error: firstLine(await res.text()) || `HTTP ${res.status}` };
      } catch (err) {
        return { ok: false, error: String(err && err.message || err) };
      }
    };
    const load = async (url) => {
      try {
        const res = await fetchFn(url, { headers: headers() });
        if (res.ok) return { value: await res.json() };
        return { error: firstLine(await res.text()) || `HTTP ${res.status}` };
      } catch (err) {
        return { error: String(err && err.message || err) };
      }
    };
    const showState = (button, kind, phase, error) => {
      const st = actionState(kind, phase, error);
      button.textContent = st.label;
      button.disabled = st.disabled;
      const holder = button.closest('p');
      const line = holder && holder.querySelector('[data-error]');
      if (line) line.textContent = st.error;
    };
    const runQueue = async (button) => {
      button.disabled = true;
      const res = await send('/api/action/queue', { project: button.getAttribute('data-project'), slug: button.getAttribute('data-slug'), action: button.getAttribute('data-move') });
      button.disabled = false;
      const line = button.closest('td').querySelector('[data-error]');
      if (line) line.textContent = res.ok ? '' : res.error;
    };
    const runAction = async (button, kind, url, body) => {
      showState(button, kind, 'pending');
      const res = await send(url, body);
      showState(button, kind, res.ok ? 'idle' : 'error', res.error);
    };
    const copy = async (button) => {
      const label = button.textContent;
      try { await navigator.clipboard.writeText(button.getAttribute('data-copy')); button.textContent = 'Copied'; } catch { button.textContent = 'Copy failed'; }
      setTimeout(() => { button.textContent = label; }, COPIED_MS);
    };

    const issueByKey = (project, number) => {
      const p = ((issues && issues.projects) || []).find((x) => x.id === project);
      return p && (p.issues || []).find((x) => String(x.number) === String(number));
    };
    const labelsButton = (project, number) => root.querySelector(`[data-issue-labels][data-project="${project}"][data-number="${number}"]`);
    // One label change at a time per issue: a second click while the first is in flight is ignored.
    const changeLabels = async (project, number, add, remove) => {
      const key = issueKey(project, number);
      if (busy.has(key)) return { ok: false, busy: true };
      busy.add(key);
      const res = await send('/api/action/issue-labels', { project, number: Number(number), add, remove });
      busy.delete(key);
      if (res.ok) delete ui.errors[key]; else if (!ui.dialog) ui.errors[key] = res.error;
      return res;
    };
    const toggleLater = async (button) => {
      const project = button.getAttribute('data-project');
      const number = button.getAttribute('data-number');
      const issue = issueByKey(project, number);
      const stored = issue && laterLabel(issue);
      const res = await changeLabels(project, number, stored ? [] : [LATER_LABEL], stored ? [stored] : []);
      if (res.busy) return;
      if (res.ok) await loadIssues(); else renderOverviewPage();
    };
    const copyCommand = async (button) => {
      const label = button.getAttribute('aria-label');
      const title = button.getAttribute('title');
      let said = 'Copied';
      try { await navigator.clipboard.writeText(button.getAttribute('data-issue-copy')); } catch { said = 'Copy failed'; }
      button.setAttribute('aria-label', said);
      button.setAttribute('title', said);
      setTimeout(() => { button.setAttribute('aria-label', label); button.setAttribute('title', title); }, COPIED_MS);
    };
    const openDialog = (button) => {
      const project = button.getAttribute('data-project');
      const number = button.getAttribute('data-number');
      const issue = issueByKey(project, number) || { labels: [] };
      const orig = [...(issue.labels || [])];
      ui.dialog = { project, number, orig, ticks: new Set(orig), name: '', error: '', saving: false };
      renderOverviewPage();
      const first = root.querySelector('[role="dialog"] input');
      if (first) first.focus();
    };
    const closeDialog = () => {
      const { project, number } = ui.dialog;
      ui.dialog = null;
      renderOverviewPage();
      const opener = labelsButton(project, number);
      if (opener) opener.focus();
    };
    const saveDialog = async () => {
      const dlg = ui.dialog;
      if (dlg.saving) return;
      const name = dlg.name.trim();
      const add = [...dlg.ticks].filter((l) => !dlg.orig.includes(l));
      if (name && !add.includes(name)) add.push(name);
      const remove = dlg.orig.filter((l) => !dlg.ticks.has(l));
      if (!add.length && !remove.length) return;
      dlg.saving = true;
      dlg.error = '';
      const res = await changeLabels(dlg.project, dlg.number, add, remove);
      dlg.saving = false;
      if (ui.dialog !== dlg) return;
      if (!res.ok) { dlg.error = res.error; renderOverviewPage(); return; }
      closeDialog();
      await loadIssues();
      const opener = labelsButton(dlg.project, dlg.number);
      if (opener) opener.focus();
    };

    // Selector that finds the focused element again after the overview is rendered anew.
    const focusKey = () => {
      const el = root.ownerDocument && root.ownerDocument.activeElement;
      if (!el || !root.contains(el)) return '';
      if (el.id) return `#${el.id}`;
      const slug = el.getAttribute('data-move') ? `[data-move="${el.getAttribute('data-move')}"][data-project="${el.getAttribute('data-project')}"][data-slug="${el.getAttribute('data-slug')}"]`
        : el.getAttribute('data-open-slug') ? `[data-open-project="${el.getAttribute('data-open-project')}"][data-open-slug="${el.getAttribute('data-open-slug')}"]` : '';
      return slug && `[data-panel="${state.tab}"] ${slug}`;
    };
    const renderOverviewPage = () => {
      if (!data) return;
      // The tab of the first render stays chosen: a spec that starts waiting later only raises the number on its tab.
      if (!state.tab) state.tab = (data.waiting || []).length ? 'waiting' : 'specs';
      const key = focusKey();
      root.innerHTML = renderOverview(data, state.filter, state.tab, timing, issues, ui);
      if (ui.dialog) { const f = root.querySelector('#dlg-new'); if (f) f.value = ui.dialog.name; }
      const again = key && root.querySelector(key);
      if (again) again.focus({ preventScroll: true });
    };
    const loadTiming = async () => {
      const { value, error } = await load('/api/timing');
      timing = value || { projects: [{ name: 'Times', reason: error }], total: {} };
      if (state.view === 'overview' && state.tab === 'timing') renderOverviewPage();
    };
    let issuesSeq = 0;
    const loadIssues = async () => {
      const mine = ++issuesSeq;
      const { value, error } = await load('/api/issues');
      if (mine !== issuesSeq) return; // a newer read is in flight or done
      issues = value || { projects: [{ name: 'Issues', reason: error }] };
      if (state.view === 'overview' && state.tab === 'issues') renderOverviewPage();
    };
    const showTab = (group, id) => {
      for (const b of root.querySelectorAll(`[role="tab"][data-tab-group="${group}"]`)) {
        const isOn = b.getAttribute('data-tab') === id;
        b.setAttribute('aria-selected', String(isOn));
        b.setAttribute('tabindex', isOn ? '0' : '-1');
        if (isOn) b.focus();
      }
      for (const panel of root.querySelectorAll(`[role="tabpanel"][data-tab-group="${group}"]`)) panel.hidden = panel.getAttribute('data-panel') !== id;
      if (group !== 'main') return;
      state.tab = id;
      if (id === 'timing') loadTiming();
      if (id === 'issues') loadIssues();
    };

    const updateMergeButtons = () => {
      const jobs = (data && data.jobs) || [];
      for (const button of root.querySelectorAll('[data-action="merge"]')) {
        const mine = jobs.filter((j) => j.project === button.getAttribute('data-project') && j.slug === button.getAttribute('data-slug') && j.kind === button.getAttribute('data-kind'));
        const job = mine[mine.length - 1];
        if (job) showState(button, 'merge', JOB_PHASE[job.state] || 'idle', job.error);
      }
    };
    const withRow = (d) => {
      const p = ((data && data.projects) || []).find((x) => x.id === d.project);
      const row = p && (p.rows || []).find((x) => x.slug === d.slug);
      return row ? { ...d, ...Object.fromEntries(ROW_FIELDS.filter((k) => row[k] !== undefined).map((k) => [k, row[k]])) } : d;
    };
    // A live update changes the strip and its buttons only: the panels keep the typed answer, an open dialog keeps its button.
    const updateDetail = () => {
      if (!detail) return;
      if (!root.querySelector('[role="dialog"]')) {
        detail = withRow(detail);
        const next = renderIdentity(detail);
        if (next !== identity) { identity = next; root.querySelector('[data-identity]').innerHTML = next; }
      }
      updateMergeButtons();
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
      detail = null;
      const { value, error } = await load(detailUrl(project, slug));
      if (state.view !== 'detail' || state.slug !== slug || state.project !== project) return;
      if (!value) { root.innerHTML = `${BACK}\n<p class="notice error">${esc(slug)} could not be read: ${esc(error)}</p>`; return; }
      detail = withRow(value);
      identity = renderIdentity(detail);
      root.innerHTML = `${renderDetail(detail)}<div data-merge-host></div>`;
      updateMergeButtons();
    };

    root.addEventListener('click', (ev) => {
      const t = ev.target;
      const openBtn = t.closest('[data-open-slug]');
      const approve = t.closest('[data-action="approve"]');
      const queueBtn = t.closest('[data-action="queue"]');
      const tabBtn = t.closest('[role="tab"]');
      const copyBtn = t.closest('[data-copy]');
      const laterBtn = t.closest('[data-issue-later]');
      const issueCopy = t.closest('[data-issue-copy]');
      const labelsBtn = t.closest('[data-issue-labels]');
      const dlgBtn = t.closest('[data-dlg]');
      if (laterBtn) toggleLater(laterBtn);
      else if (issueCopy) copyCommand(issueCopy);
      else if (labelsBtn) openDialog(labelsBtn);
      else if (dlgBtn && ui.dialog) { if (dlgBtn.getAttribute('data-dlg') === 'save') saveDialog(); else closeDialog(); }
      else if (queueBtn) runQueue(queueBtn);
      else if (tabBtn) showTab(tabBtn.getAttribute('data-tab-group'), tabBtn.getAttribute('data-tab'));
      else if (copyBtn) copy(copyBtn);
      else if (openBtn) open(openBtn.getAttribute('data-open-project'), openBtn.getAttribute('data-open-slug'));
      else if (t.closest('[data-back]')) { state.view = 'overview'; renderOverviewPage(); }
      else if (approve) runAction(approve, 'approve', '/api/action/approve', { project: approve.getAttribute('data-project'), slug: approve.getAttribute('data-slug') });
    });
    // Left and right arrows move between the tabs of one set.
    root.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && ui.dialog) { closeDialog(); return; }
      const step = { ArrowRight: 1, ArrowLeft: -1 }[ev.key];
      const tabBtn = step && ev.target.closest('[role="tab"]');
      if (!tabBtn) return;
      ev.preventDefault();
      const group = tabBtn.getAttribute('data-tab-group');
      const ids = [...root.querySelectorAll(`[role="tab"][data-tab-group="${group}"]`)].map((b) => b.getAttribute('data-tab'));
      showTab(group, ids[(ids.indexOf(tabBtn.getAttribute('data-tab')) + step + ids.length) % ids.length]);
    });
    root.addEventListener('input', (ev) => {
      if (ui.dialog && ev.target.getAttribute('id') === 'dlg-new') ui.dialog.name = ev.target.value;
    });
    root.addEventListener('change', (ev) => {
      const tick = ui.dialog && ev.target.closest('[data-dlg-label]');
      if (tick) {
        const on = typeof tick.checked === 'boolean' ? tick.checked : tick.hasAttribute('checked');
        ui.dialog.ticks[on ? 'add' : 'delete'](tick.getAttribute('data-dlg-label'));
        return;
      }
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
        if (state.view === 'overview') { renderOverviewPage(); if (state.tab === 'issues') loadIssues(); } else updateDetail();
      } else if (next.banner && !data) root.innerHTML = `<p class="empty">${esc(next.banner)}</p>`;
    });
  }

  const api = { startPage, createMergeDialog, formatDuration, detailUrl, eventsUrl, tokenFromSearch, githubLine, actionState, createApi, connect, renderOverview, renderDetail, renderTiming };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ConsoleRender = api;
})(typeof window !== 'undefined' ? window : globalThis);
