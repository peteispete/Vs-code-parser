import * as path from 'path';
import * as vscode from 'vscode';
import { analyzeCrashGroups, CrashGroup, formatCrashReport, LogEntry, parseLogDocument } from './parser';

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

async function readCodeContext(filePath: string | undefined, lineNumber: number): Promise<string> {
    if (!filePath) {
        return '(No source file available in stack trace.)';
    }
    try {
        const folders = vscode.workspace.workspaceFolders;
        const resolved = path.isAbsolute(filePath)
            ? filePath
            : folders && folders.length > 0
                ? path.join(folders[0].uri.fsPath, filePath)
                : filePath;

        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved));
        const start = Math.max(0, lineNumber - 16);
        const end = Math.min(doc.lineCount - 1, lineNumber + 15);
        const snippet: string[] = [];
        for (let i = start; i <= end; i++) {
            const marker = i + 1 === lineNumber ? '>' : ' ';
            snippet.push(`${marker} ${i + 1}: ${doc.lineAt(i).text}`);
        }
        return snippet.join('\n');
    } catch {
        return `(Could not read ${filePath} from workspace.)`;
    }
}

async function askOllamaForFix(
    errorMessage: string,
    file: string | undefined,
    line: number,
    model = 'gemma4:latest'
): Promise<string> {
    const codeContext = await readCodeContext(file, line);
    const prompt = [
        'You are a concise debugging assistant. Suggest a specific code fix for the error below.',
        'Include a short explanation and a minimal code snippet.',
        '',
        `Error: ${errorMessage}`,
        `Location: ${file ?? 'unknown'}:${line}`,
        '',
        'Code context:',
        codeContext,
    ].join('\n');

    const response = await fetch('http://localhost:11434/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model,
            prompt,
            stream: false,
        }),
    });

    if (!response.ok) {
        throw new Error(`Ollama returned HTTP ${response.status}`);
    }

    const data = (await response.json()) as { response?: string };
    return data.response?.trim() || 'Ollama returned an empty response.';
}

function buildReportHtml(entries: LogEntry[], groups: CrashGroup[], markdownReport: string): string {
    const counts: Record<string, number> = {
        FATAL: 0,
        ERROR: 0,
        WARN: 0,
        INFO: 0,
        DEBUG: 0,
        UNKNOWN: 0,
    };
    for (const e of entries) {
        counts[e.level] = (counts[e.level] ?? 0) + 1;
    }

    const cards = groups
        .map((g, idx) => {
            const hasLoc = Boolean(g.topFrame?.file);
            const file = g.topFrame?.file ?? '';
            const line = g.topFrame?.line ?? 1;
            const locText = hasLoc ? `${file}${g.topFrame?.line ? `:${g.topFrame.line}` : ''}` : 'No stack frame';
            const errLabel = g.exceptionType ? ` (${escapeHtml(g.exceptionType)})` : '';

            const lineButtons = g.lineNumbers
                .slice(0, 12)
                .map((ln) => `<button class="line-btn" data-log-line="${ln}">L${ln}</button>`)
                .join(' ');
            const extraLines = g.lineNumbers.length > 12 ? ` <span class="muted">+${g.lineNumbers.length - 12} more</span>` : '';

            const jumpControl = hasLoc
                ? `<button class="jump-btn" data-file="${escapeHtml(file)}" data-line="${line}">Jump to ${escapeHtml(locText)}</button>`
                : `<span class="no-loc">No stack frame</span>`;

            const ollamaControl = `<button class="ollama-btn" data-idx="${idx}" data-msg="${escapeHtml(g.sampleMessage)}" data-file="${escapeHtml(file)}" data-line="${line}">AI Code Fix (Ollama)</button>`;

            const framesHtml = g.frames.length > 0
                ? `<details class="trace"><summary>Stack frames (${g.frames.length})</summary><ul>${g.frames
                    .map((f) => {
                        const fLine = f.line ?? 1;
                        const label = f.raw || `${f.file}${f.line ? `:${f.line}` : ''}`;
                        return `<li><button class="frame-btn" data-file="${escapeHtml(f.file)}" data-line="${fLine}">${escapeHtml(label)}</button></li>`;
                    })
                    .join('')}</ul></details>`
                : '';

            return `
            <div class="card" data-level="${escapeHtml(g.level)}" data-search="${escapeHtml(`${g.level} ${g.exceptionType ?? ''} ${g.sampleMessage} ${g.suggestedFix} ${locText}`.toLowerCase())}">
                <div class="card-header">
                    <span>#${idx + 1} [${escapeHtml(g.level)}]${errLabel} — ${g.count}x</span>
                    <div class="card-actions">
                        ${ollamaControl}
                        ${jumpControl}
                    </div>
                </div>
                <div class="msg">${escapeHtml(g.sampleMessage)}</div>
                <div class="meta">Log lines: ${lineButtons}${extraLines}</div>
                <div class="fix"><strong>Suggested fix:</strong> ${escapeHtml(g.suggestedFix)}</div>
                <div id="ollama-out-${idx}" class="ollama-out" style="display:none;"></div>
                ${framesHtml}
            </div>`;
        })
        .join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
    body { font-family: var(--vscode-font-family); padding: 16px; color: var(--vscode-foreground); background: var(--vscode-editor-background); }
    h1 { margin-top: 0; font-size: 1.3em; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 14px; }
    .summary { margin-bottom: 14px; padding: 10px 12px; border: 1px solid var(--vscode-widget-border); border-radius: 6px; }
    .card { border: 1px solid var(--vscode-widget-border); border-radius: 6px; padding: 12px; margin-bottom: 10px; }
    .card-header { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-weight: bold; margin-bottom: 6px; }
    .card-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .msg { margin-bottom: 6px; word-break: break-word; }
    .meta, .no-loc, .muted { font-size: 0.85em; opacity: 0.85; }
    .fix { margin-top: 8px; padding: 8px 10px; border-left: 3px solid var(--vscode-textLink-foreground); background: var(--vscode-editor-inactiveSelectionBackground); border-radius: 4px; font-size: 0.92em; }
    .ollama-out { margin-top: 8px; padding: 8px 10px; border: 1px solid var(--vscode-widget-border); border-radius: 4px; white-space: pre-wrap; font-family: var(--vscode-editor-font-family); font-size: 0.88em; background: var(--vscode-textBlockQuote-background); }
    .jump-btn, .ollama-btn, .action-btn, .filter-btn { cursor: pointer; padding: 4px 10px; border: none; border-radius: 4px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    .jump-btn:hover, .ollama-btn:hover, .action-btn:hover, .filter-btn:hover { background: var(--vscode-button-hoverBackground); }
    .filter-btn.active { outline: 2px solid var(--vscode-focusBorder); }
    .line-btn, .frame-btn { cursor: pointer; background: transparent; border: 1px solid var(--vscode-widget-border); color: var(--vscode-textLink-foreground); border-radius: 4px; padding: 1px 6px; font-size: 0.82em; text-align: left; }
    .frame-btn { border: none; padding: 2px 4px; }
    .search-input { flex: 1; min-width: 180px; padding: 5px 8px; border-radius: 4px; border: 1px solid var(--vscode-input-border); background: var(--vscode-input-background); color: var(--vscode-input-foreground); }
    .trace { margin-top: 8px; }
    .trace ul { margin: 6px 0 0 18px; padding: 0; }
    .trace li { margin-bottom: 3px; }
    .status { font-size: 0.85em; opacity: 0.85; margin-bottom: 10px; min-height: 1.2em; }
</style>
</head>
<body>
    <h1>Log &amp; Crash Analysis Report</h1>
    <div class="summary">
        Total entries: <strong>${entries.length}</strong> |
        FATAL: <strong>${counts.FATAL}</strong> |
        ERROR: <strong>${counts.ERROR}</strong> |
        WARN: <strong>${counts.WARN}</strong> |
        INFO: <strong>${counts.INFO}</strong> |
        Clusters: <strong>${groups.length}</strong>
    </div>
    <div class="toolbar">
        <button class="filter-btn active" data-level="ALL">All</button>
        <button class="filter-btn" data-level="FATAL">FATAL</button>
        <button class="filter-btn" data-level="ERROR">ERROR</button>
        <button class="filter-btn" data-level="WARN">WARN</button>
        <button class="filter-btn" data-level="UNKNOWN">UNKNOWN</button>
        <input id="searchBox" class="search-input" type="text" placeholder="Filter by error, file, or fix..." />
        <button id="clearBtn" class="action-btn">Clear</button>
        <button id="copyBtn" class="action-btn">Copy Markdown</button>
    </div>
    <div id="statusBar" class="status"></div>
    <div id="cardsContainer">
        ${cards || '<p>No crashes or error clusters detected.</p>'}
    </div>
    <script>
        const vscode = acquireVsCodeApi();
        const markdownText = ${JSON.stringify(markdownReport)};
        let activeLevel = 'ALL';

        function setStatus(text) {
            const el = document.getElementById('statusBar');
            if (el) {
                el.textContent = text;
            }
        }

        function applyFilters() {
            const query = (document.getElementById('searchBox')?.value || '').trim().toLowerCase();
            let visible = 0;
            document.querySelectorAll('.card').forEach((card) => {
                const lvl = card.getAttribute('data-level') || '';
                const hay = card.getAttribute('data-search') || '';
                const levelMatch = activeLevel === 'ALL' || lvl === activeLevel;
                const searchMatch = !query || hay.includes(query);
                const show = levelMatch && searchMatch;
                card.style.display = show ? '' : 'none';
                if (show) {
                    visible += 1;
                }
            });
            setStatus('Showing ' + visible + ' of ' + document.querySelectorAll('.card').length + ' clusters.');
        }

        document.querySelectorAll('.filter-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                activeLevel = btn.getAttribute('data-level') || 'ALL';
                document.querySelectorAll('.filter-btn').forEach((b) => b.classList.remove('active'));
                btn.classList.add('active');
                applyFilters();
            });
        });

        document.getElementById('searchBox')?.addEventListener('input', applyFilters);

        document.getElementById('clearBtn')?.addEventListener('click', () => {
            activeLevel = 'ALL';
            const box = document.getElementById('searchBox');
            if (box) {
                box.value = '';
            }
            document.querySelectorAll('.filter-btn').forEach((b) => {
                b.classList.toggle('active', b.getAttribute('data-level') === 'ALL');
            });
            applyFilters();
        });

        document.getElementById('copyBtn')?.addEventListener('click', () => {
            setStatus('Markdown report copied.');
            vscode.postMessage({ type: 'copyMarkdown', content: markdownText });
        });

        document.querySelectorAll('.ollama-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const idx = btn.getAttribute('data-idx');
                const out = document.getElementById('ollama-out-' + idx);
                if (out) {
                    out.style.display = 'block';
                    out.textContent = 'Asking Ollama for a code fix...';
                }
                vscode.postMessage({
                    type: 'askOllama',
                    idx,
                    message: btn.getAttribute('data-msg'),
                    file: btn.getAttribute('data-file'),
                    line: Number(btn.getAttribute('data-line') || '1')
                });
            });
        });

        window.addEventListener('message', (event) => {
            const msg = event.data;
            if (msg?.type === 'ollamaResult') {
                const out = document.getElementById('ollama-out-' + msg.idx);
                if (out) {
                    out.style.display = 'block';
                    out.textContent = msg.text;
                }
            }
        });

        document.querySelectorAll('.jump-btn, .frame-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                vscode.postMessage({
                    type: 'jump',
                    file: btn.getAttribute('data-file'),
                    line: Number(btn.getAttribute('data-line') || '1')
                });
            });
        });

        document.querySelectorAll('.line-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                vscode.postMessage({
                    type: 'jumpLogLine',
                    line: Number(btn.getAttribute('data-log-line') || '1')
                });
            });
        });

        applyFilters();
    </script>
</body>
</html>`;
}

async function openTargetLocation(filePath: string, lineNumber: number) {
    const folders = vscode.workspace.workspaceFolders;
    const resolved = path.isAbsolute(filePath)
        ? filePath
        : folders && folders.length > 0
            ? path.join(folders[0].uri.fsPath, filePath)
            : filePath;

    const uri = vscode.Uri.file(resolved);
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    const zeroBasedLine = Math.max(0, lineNumber - 1);
    const pos = new vscode.Position(zeroBasedLine, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}

async function jumpToLogLine(docUri: vscode.Uri, lineNumber: number) {
    const doc = await vscode.workspace.openTextDocument(docUri);
    const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    const zeroBasedLine = Math.max(0, lineNumber - 1);
    const pos = new vscode.Position(zeroBasedLine, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}

export function activate(context: vscode.ExtensionContext) {
    const cmd = vscode.commands.registerCommand('logCrashParser.analyzeActive', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showWarningMessage('Open a log or crash file first.');
            return;
        }

        const sourceUri = editor.document.uri;
        const text = editor.document.getText();
        const entries = parseLogDocument(text);
        const groups = analyzeCrashGroups(entries);
        const markdownReport = formatCrashReport(entries, groups);

        const panel = vscode.window.createWebviewPanel(
            'logCrashReport',
            'Log & Crash Report',
            vscode.ViewColumn.Beside,
            { enableScripts: true }
        );

        panel.webview.html = buildReportHtml(entries, groups, markdownReport);

        panel.webview.onDidReceiveMessage(async (msg) => {
            if (msg?.type === 'jump' && typeof msg.file === 'string') {
                try {
                    await openTargetLocation(msg.file, Number(msg.line) || 1);
                } catch (err) {
                    const detail = err instanceof Error ? err.message : String(err);
                    vscode.window.showErrorMessage(`Could not open ${msg.file}: ${detail}`);
                }
            } else if (msg?.type === 'jumpLogLine') {
                try {
                    await jumpToLogLine(sourceUri, Number(msg.line) || 1);
                } catch (err) {
                    const detail = err instanceof Error ? err.message : String(err);
                    vscode.window.showErrorMessage(`Could not jump to log line: ${detail}`);
                }
            } else if (msg?.type === 'askOllama') {
                try {
                    const fix = await askOllamaForFix(
                        String(msg.message ?? ''),
                        typeof msg.file === 'string' && msg.file ? msg.file : undefined,
                        Number(msg.line) || 1
                    );
                    panel.webview.postMessage({ type: 'ollamaResult', idx: msg.idx, text: fix });
                } catch (err) {
                    const detail = err instanceof Error ? err.message : String(err);
                    panel.webview.postMessage({
                        type: 'ollamaResult',
                        idx: msg.idx,
                        text: `Could not reach Ollama at localhost:11434 (${detail}). Make sure Ollama is running.`,
                    });
                }
            } else if (msg?.type === 'copyMarkdown' && typeof msg.content === 'string') {
                await vscode.env.clipboard.writeText(msg.content);
                vscode.window.showInformationMessage('Markdown crash report copied to clipboard.');
            }
        });
    });

    context.subscriptions.push(cmd);
}

export function deactivate() {}