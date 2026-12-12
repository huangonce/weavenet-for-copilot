import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { CacheStats, CacheStatsRow, CacheWindow } from '../copilot/cacheStats';
import { t } from '../l10n';

const windows: CacheWindow[] = [5, 20, 100, 0];

export class CacheDashboard implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private range: CacheWindow = 20;

  constructor(private readonly stats: CacheStats) {}

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    const panel = this.panel = vscode.window.createWebviewPanel('weavenet.cacheDashboard',
      t('Cache diagnostics'), vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
    const expanded = new Set<number>();
    const update = () => {
      if (!panel.visible) return;
      const rows = this.stats.rows(this.range, expanded);
      const routes = new Set(rows.map(row => row.route));
      for (const id of expanded) if (!routes.has(id)) expanded.delete(id);
      void panel.webview.postMessage({ html: renderCacheRows(rows, expanded), range: this.range });
    };
    const subscriptions = [
      this.stats.onDidChange(update),
      panel.onDidChangeViewState(update),
      panel.webview.onDidReceiveMessage((value: unknown) => {
        if (value && typeof value === 'object' && 'route' in value && typeof value.route === 'number') {
          if (!Number.isSafeInteger(value.route) || value.route < 1 || !panel.visible) return;
          if (!expanded.delete(value.route)) expanded.add(value.route);
        } else if (value !== 'ready') {
          const selected = windows.find(window => window === value);
          if (selected === undefined) return;
          this.range = selected;
        }
        update();
      }),
    ];
    panel.onDidDispose(() => {
      for (const subscription of subscriptions) subscription.dispose();
      this.panel = undefined;
    });
    panel.webview.html = dashboardHtml();
  }

  dispose(): void { this.panel?.dispose(); }
}

function escape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const numberFormat = new Intl.NumberFormat('en-US');
function count(n?: number): string {
  return n === undefined ? '–' : numberFormat.format(n);
}

function ratio(value: number, total: number): string {
  return total ? `${(value * 100 / total).toFixed(2)}%` : '–';
}

function meter(value: number, total: number): string {
  if (!total) return '–';
  return `<span>${ratio(value, total)}</span><progress max="${total}" value="${value}" aria-label="${ratio(value, total)}"></progress>`;
}

export function renderCacheRows(rows: CacheStatsRow[], expanded: ReadonlySet<number>): string {
  if (!rows.length) return `<p>${escape(t('No WeaveNet requests have completed successfully in this extension host.'))}</p>`;
  const headers = [t('Route and model'), t('Requests'), t('Request hit rate'), t('Input reuse'), t('Reuse on hits'),
    t('Uncached input'), t('Cache read'), t('Cache write')];
  const table = rows.map(row => {
    const protocol = row.protocol === 'OpenAI' ? 'Chat Completions' : row.protocol;
    const title = `${escape(row.connection)} #${row.route} · ${protocol}`;
    const open = expanded.has(row.route);
    return `<tr><td><button class="route" data-route="${row.route}" aria-expanded="${open}" aria-controls="detail-${row.route}">
      <strong>${escape(row.model)}</strong><small>${title}</small></button></td>
      <td>${count(row.requests)}</td><td>${meter(row.hits, row.reportedReads)}</td>
      <td>${meter(row.read, row.input)}</td><td>${ratio(row.read, row.hitInput)}</td>
      <td>${count(row.reportedUncached ? row.uncached : undefined)}</td>
      <td>${count(row.reportedReads ? row.reportedReadTokens : undefined)}</td>
      <td>${count(row.reportedWrites ? row.written : undefined)}</td></tr>
      <tr id="detail-${row.route}"${open ? '' : ' hidden'}>${open ? renderDetails(row) : ''}</tr>`;
  }).join('');
  return `<table><thead><tr>${headers.map(h => `<th>${escape(h)}</th>`).join('')}</tr></thead><tbody>${table}</tbody></table>`;
}

function renderDetails(row: CacheStatsRow): string {
  const reasons = Object.entries(row.diagnostics).map(([reason, n]) => `<code>${escape(reason)}</code> × ${count(n)}`).join(' · ');
  const requests = row.lastRequests.map((request, index) =>
    `<tr><td>${count(row.totalRequests - index)}</td><td>${count(request.inputTotal)}</td><td>${count(request.cacheRead)}</td>
    <td>${count(request.cacheWrite)}</td><td>${count(request.uncached)}</td><td>${escape(request.diagnostic ?? '–')}</td></tr>`).join('');
  return `<td colspan="8" class="detail">
      <p>${escape(t('Requests with a cache hit: {0} / {1} ({2})', row.hits, row.reportedReads, ratio(row.hits, row.reportedReads)))}
      · ${escape(t('Input tokens reused: {0} / {1} ({2})', count(row.paired ? row.read : undefined), count(row.paired ? row.input : undefined), ratio(row.read, row.input)))}</p>
      <p>${escape(t('Missing or invalid counts: reads {0}, input/read pairs {1}, writes {2}',
        row.requests - row.reportedReads, row.requests - row.paired, row.requests - row.reportedWrites))}</p>
      ${reasons ? `<p>${reasons}</p>` : ''}
      <table><caption>${escape(t('Recent successful requests (up to 100)'))}</caption>
      <thead><tr>${['#', t('Total input'), t('Cache read'), t('Cache write'), t('Uncached input'), t('Diagnostic')].map(h => `<th>${escape(h)}</th>`).join('')}</tr></thead>
      <tbody>${requests}</tbody></table></td>`;
}

export function dashboardHtml(): string {
  const nonce = randomBytes(18).toString('base64');
  return `<!doctype html><html lang="${escape(vscode.env.language)}"><head><meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style nonce="${nonce}">
    body{color:var(--vscode-foreground);font:var(--vscode-font-size) var(--vscode-font-family);padding:20px}
    header,nav{display:flex;align-items:center;flex-wrap:wrap;gap:6px}header{justify-content:space-between;margin-bottom:16px}
    h1{font-size:18px;font-weight:600;margin:0}button{font:inherit;color:inherit;cursor:pointer;border:none;background:transparent;padding:6px 10px;border-radius:4px}
    button:hover{background:var(--vscode-toolbar-hoverBackground)}button:focus-visible{outline:1px solid var(--vscode-focusBorder)}
    button[aria-pressed=true]{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
    main{overflow:auto}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
    th,td{text-align:right;padding:11px 9px;border-bottom:1px solid var(--vscode-panel-border);white-space:nowrap}
    th,small,caption,footer{color:var(--vscode-descriptionForeground);font-weight:400}th:first-child,td:first-child,caption,.route{text-align:left}
    .route{max-width:32em;white-space:normal;overflow-wrap:anywhere;color:var(--vscode-textLink-foreground)}
    .route::before{content:"▸ "} .route[aria-expanded=true]::before{content:"▾ "}small{display:block;margin-top:4px}
    progress{display:block;width:100%;height:5px;margin-top:6px;accent-color:var(--vscode-progressBar-background)}
    .detail{text-align:left;white-space:normal;padding:4px 18px 16px;background:var(--vscode-editorWidget-background)}
    caption,footer{padding:12px 0}code{font-family:var(--vscode-editor-font-family)}
  </style></head><body><header><h1>${escape(t('Cache diagnostics'))}</h1>
  <nav>${windows.map(n => `<button data-range="${n}">${escape(n ? t('Last {0}', n) : t('All requests'))}</button>`).join('')}</nav>
  </header><main></main><footer>${escape(t('This extension host · Successful requests per route · Counts in tokens · Missing data shown as –'))}</footer>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const main = document.querySelector('main');
    document.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button) return;
      if (button.dataset.range !== undefined) return vscode.postMessage(Number(button.dataset.range));
      vscode.postMessage({route: Number(button.dataset.route)});
    });
    window.addEventListener('message', ({data}) => {
      const focus = document.activeElement?.dataset.route;
      main.innerHTML = data.html;
      for (const button of main.querySelectorAll('[data-route]')) {
        if (focus === button.dataset.route) button.focus({preventScroll:true});
      }
      for (const button of document.querySelectorAll('[data-range]')) {
        button.setAttribute('aria-pressed', String(Number(button.dataset.range) === data.range));
      }
    });
    vscode.postMessage('ready');
  </script></body></html>`;
}
