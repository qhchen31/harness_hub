const byId = (id) => document.getElementById(id);
const login = byId('login');
const feed = byId('feed');
const token = byId('token');
const notice = byId('notice');
const sessionFilter = byId('session');
let polling;
let previous = '';

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function renderStatus(data) {
  const children = data.harnesses.map(({ harness, availability }) =>
    element('span', `${harness} · ${availability}`, 'harness'));
  for (const { harness, model, permission } of data.sessions) {
    children.push(element('span', `${harness} · ${model || 'default model'} · ${permission}`, 'binding'));
  }
  byId('harness-status').replaceChildren(...children);
}

function render(rows) {
  const existing = new Set([...sessionFilter.options].map((option) => option.value));
  const cards = [];
  for (const row of rows) {
    if (!existing.has(row.hub_id)) {
      const choice = element('option', `${row.harness} · ${row.hub_id.slice(0, 8)}`);
      choice.value = row.hub_id;
      sessionFilter.append(choice);
      existing.add(row.hub_id);
    }
    const card = element('article');
    const heading = element('div', undefined, 'row-heading');
    heading.append(
      element('strong', `${row.caller_harness || 'Primary'} → ${row.harness}`),
      element('span', `${row.model || 'default model'} · ${row.status} · ${row.elapsed_ms} ms`, 'details'),
    );
    if (row.recovery) {
      const copy = element('button', 'Copy native recovery');
      copy.type = 'button';
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(
            `Native ID: ${row.recovery.native_id}\nWorking directory: ${row.recovery.cwd}\n${row.recovery.command}`,
          );
          notice.textContent = 'Native recovery copied.';
        } catch {
          notice.textContent = 'Clipboard access was denied.';
        }
      });
      heading.append(copy);
    }
    card.append(heading, element('p', `${new Date(row.created_at).toLocaleString()} · ${row.hub_id}`, 'details'));
    card.append(
      element('h3', 'Prompt'), element('pre', row.prompt),
      element('h3', 'Reply'), element('pre', row.reply),
    );
    cards.push(card);
  }
  byId('conversations').replaceChildren(...(cards.length ? cards : [element('p', 'No conversations yet.', 'details')]));
}

function requireLogin() {
  clearInterval(polling);
  polling = undefined;
  feed.hidden = true;
  login.hidden = false;
  byId('harness-status').replaceChildren();
}

function query() {
  return sessionFilter.value ? `session=${encodeURIComponent(sessionFilter.value)}` : '';
}

async function refresh() {
  try {
    const status = await fetch('/api/status', { mode: 'same-origin' });
    if (status.status === 401) return requireLogin();
    if (!status.ok) throw new Error('Status unavailable');
    const response = await fetch(`/api/conversations?${query()}`, { mode: 'same-origin' });
    if (!response.ok) throw new Error('Conversation stream unavailable');
    renderStatus(await status.json());
    const data = await response.text();
    if (data !== previous) {
      render(JSON.parse(data).conversations);
      previous = data;
    }
    login.hidden = true;
    feed.hidden = false;
    polling ??= setInterval(refresh, 2_000);
  } catch {
    notice.textContent = 'MultiHarnessHub is unavailable.';
  }
}

login.addEventListener('submit', async (event) => {
  event.preventDefault();
  const code = token.value.trim();
  token.value = '';
  try {
    const response = await fetch('/login', {
      method: 'POST', mode: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: code }),
    });
    if (!response.ok) {
      notice.textContent = 'Code invalid or expired. Request a new one.';
      return;
    }
    notice.textContent = '';
    await refresh();
  } catch {
    notice.textContent = 'MultiHarnessHub is unavailable.';
  }
});

async function download(format) {
  try {
    const response = await fetch(`/api/export?format=${format}&${query()}`, { mode: 'same-origin' });
    if (response.status === 401) return requireLogin();
    if (!response.ok) throw new Error('Export error');
    const url = URL.createObjectURL(await response.blob());
    const link = element('a');
    link.href = url;
    link.download = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') || '')?.[1] || `mhh-log.${format}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
    notice.textContent = response.headers.get('X-Export-Truncated') === 'true'
      ? 'Export reached its limit. Filter by session to narrow it.' : 'Export ready.';
  } catch {
    notice.textContent = 'Export failed.';
  }
}

byId('export-jsonl').addEventListener('click', () => download('jsonl'));
byId('export-md').addEventListener('click', () => download('md'));
sessionFilter.addEventListener('change', refresh);
void refresh();
