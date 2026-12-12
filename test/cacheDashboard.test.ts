import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { CacheDashboard, dashboardHtml, renderCacheRows } from '../src/ui/cacheDashboard';
import { CacheStats } from '../src/copilot/cacheStats';
import type { CacheRouteId } from '../src/copilot/catalogIdentity';

afterEach(() => vi.restoreAllMocks());

describe('cache dashboard', () => {
  it('escapes names, compares routes and distinguishes zero from missing usage', () => {
    const stats = new CacheStats();
    expect(renderCacheRows(stats.rows(), new Set())).toContain('No WeaveNet requests');
    stats.record('a' as CacheRouteId, '<img src=x>', 'A & B', 'Responses',
      { cacheRead: 75, inputTotal: 100, diagnostic: 'tools_changed' });
    stats.record('b' as CacheRouteId, 'Other', 'Sample', 'Claude', { cacheRead: 0 });
    const html = renderCacheRows(stats.rows(), new Set([1, 2]));
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).toContain('A &amp; B');
    expect(html).toContain('75.00%');
    expect(html).toContain('tools_changed');
    expect(html).toContain('0.00%');
    expect(html).toContain('<td>–</td>');
    expect(html).toContain('detail-2');
    expect(html).not.toContain('NaN');
  });

  it('keeps request numbers across windows and only renders expanded details', () => {
    const stats = new CacheStats();
    for (let n = 0; n < 9; n++) stats.record('a' as CacheRouteId, 'Work', 'A', 'Responses', { inputTotal: 110 + n });
    expect(renderCacheRows(stats.rows(), new Set())).not.toContain('<caption>');
    const html = renderCacheRows(stats.rows(5), new Set([1]));
    expect(html).toContain('<td>9</td><td>118</td>');
    expect(html).toContain('<td>5</td><td>114</td>');
    expect(html).not.toContain('<td>113</td>');
    expect(html).toContain('Input tokens reused: – / –');
  });

  it('restricts scripts to the webview nonce and exposes the four supported windows', () => {
    const html = dashboardHtml();
    expect(html).toContain("default-src 'none'");
    expect(html).toContain(`script-src 'nonce-${/script nonce="([^"]+)"/u.exec(html)?.[1]}'`);
    expect(html.match(/data-range="/gu)).toHaveLength(4);
  });

  it('refreshes only the visible panel, validates messages and unsubscribes on close', () => {
    const stats = new CacheStats();
    const posted = vi.fn();
    const messages = new vscode.EventEmitter<unknown>();
    const changes = new vscode.EventEmitter<void>();
    const closed = new vscode.EventEmitter<void>();
    const panel = {
      visible: true, reveal: vi.fn(), dispose: () => closed.fire(),
      onDidDispose: closed.event, onDidChangeViewState: changes.event,
      webview: { html: '', postMessage: posted, onDidReceiveMessage: messages.event },
    };
    const create = vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panel as never);
    const dashboard = new CacheDashboard(stats);
    dashboard.show();
    dashboard.show();
    expect(create).toHaveBeenCalledOnce();
    expect(panel.reveal).toHaveBeenCalledOnce();
    messages.fire('ready');
    expect(posted).toHaveBeenLastCalledWith(expect.objectContaining({ range: 20 }));
    messages.fire(17);
    expect(posted).toHaveBeenCalledOnce();
    messages.fire(5);
    panel.visible = false;
    stats.record('a' as CacheRouteId, 'Test', 'Model', 'Responses', {});
    expect(posted).toHaveBeenCalledTimes(2);
    panel.visible = true;
    changes.fire();
    expect(posted).toHaveBeenLastCalledWith(expect.objectContaining({ range: 5, html: expect.stringContaining('Model') }));
    messages.fire({ route: 1 });
    expect(posted.mock.lastCall?.[0].html).toContain('<caption>');
    messages.fire({ route: 1 });
    expect(posted.mock.lastCall?.[0].html).not.toContain('<caption>');
    dashboard.dispose();
    stats.record('a' as CacheRouteId, 'Test', 'Model', 'Responses', {});
    messages.fire(0);
    expect(posted).toHaveBeenCalledTimes(5);
  });
});
