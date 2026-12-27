import * as path from 'path';
import * as vscode from 'vscode';
import { analyzeCrashGroups, CrashGroup, formatCrashReport, LogEntry, parseLogDocument } from './parser';

const OLLAMA_BASE_URL = 'http://localhost:11434';
const DEFAULT_MODELS = ['gemma4:latest', 'gemma4:e4b', 'qwen3.6:latest', 'llama3.2:1b', 'qwen2.5:0.5b'];

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

async function checkOllamaStatus(): Promise<{ online: boolean; models: string[]; error?: string }> {
    try {
        const res = await fetch(`${OLLAMA_BASE_URL}/api/tags`);
        if (!res.ok) {
            return { online: false, models: DEFAULT_MODELS, error: `HTTP ${res.status}` };
        }
        const data = (await res.json()) as { models?: Array<{ name?: string }> };
        const names = (data.models ?? [])
            .map((m) => m.name)
            .filter((name): name is string => Boolean(name));
        return {
            online: true,
            models: names.length > 0 ? names : DEFAULT_MODELS,
        };
    } catch (err) {
        return {
            online: false,
            models: DEFAULT_MODELS,
            error: err instanceof Error ? err.message : String(err),
        };
    }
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

async function streamOllamaFix(
    errorMessage: string,
    file: string | undefined,
    line: number,
    model: string,
    onChunk: (fullTextSoFar: string) => void
): Promise<string> {
    const codeContext = await readCodeContext(file, line);
    const shortError = errorMessage.slice(0, 500);
    const prompt = [
        'You are a concise debugging assistant. Suggest a specific code fix for the error below.',
        'Include a short explanation and a minimal code snippet.',
        '',
        `Error: ${shortError}`,
        `Location: ${file ?? 'unknown'}:${line}`,
        '',
        'Code context:',
        codeContext,
    ].join('\n');

    onChunk(`Contacting Ollama (${model})...`);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 120_000);

    try {
        const response = await fetch(`${OLLAMA_BASE_URL}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
                model,
                prompt,
                stream: true,
                think: false,
            }),
        });

        if (!response.ok) {
            const errBody = await response.text().catch(() => '');
            throw new Error(`HTTP ${response.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`);
        }

        if (!response.body) {
            const data = (await response.json()) as { response?: string; thinking?: string; error?: string };
            if (data.error) {
                throw new Error(data.error);
            }
            const text = (data.response || data.thinking || '').trim() || 'Ollama returned an empty response.';
            onChunk(text);
            return text;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let answerText = '';
        let thinkingText = '';
        let receivedAnyChunk = false;
        let lastEmitTime = 0;

        const publishCurrent = (force = false) => {
            const now = Date.now();
            if (!force && now - lastEmitTime < 60) {
                return;
            }
            lastEmitTime = now;
            if (answerText.trim().length > 0) {
                onChunk(answerText);
            } else if (thinkingText.trim().length > 0) {
                onChunk(`[Thinking...]\n${thinkingText}`);
            } else if (receivedAnyChunk) {
                onChunk(`Connected to ${model}; generating tokens...`);
            }
        };

        while (true) {
            const { value, done } = await reader.read();
            if (done) {
                break;
            }
            receivedAnyChunk = true;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';

            for (const rawLine of lines) {
                const trimmed = rawLine.trim();
                if (!trimmed) {
                    continue;
                }
                const parsed = JSON.parse(trimmed) as {
                    response?: string;
                    thinking?: string;
                    error?: string;
                    done?: boolean;
                };
                if (parsed.error) {
                    throw new Error(parsed.error);
                }
                if (parsed.response) {
                    answerText += parsed.response;
                } else if (parsed.thinking) {
                    thinkingText += parsed.thinking;
                }
                publishCurrent(false);
            }
        }

        if (buffer.trim()) {
            const parsed = JSON.parse(buffer.trim()) as {
                response?: string;
                thinking?: string;
                error?: string;
            };
            if (parsed.error) {
                throw new Error(parsed.error);
            }
            if (parsed.response) {
                answerText += parsed.response;
            } else if (parsed.thinking) {
                thinkingText += parsed.thinking;
            }
        }

        const finalText =
            answerText.trim() ||
            thinkingText.trim() ||
            `Ollama (${model}) finished without returning text.`;
        onChunk(finalText);
        return finalText;
    } catch (err) {
        if (controller.signal.aborted) {
            throw new Error(`Timed out after 120s waiting for ${model}.`);
        }
        throw err;
    } finally {
        clearTimeout(timeoutId);
    }
}

function buildReportHtml(
    entries: LogEntry[],
    groups: CrashGroup[],
    markdownReport: string,
    includeInfoAndDebug: boolean,
    burstThreshold: number,
    models: string[],
    selectedModel: string
): string {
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

    const modelOptions = Array.from(new Set([selectedModel, ...models]))
        .map((m) => `<option value="${escapeHtml(m)}"${m === selectedModel ? ' selected' : ''}>${escapeHtml(m)}</option>`)
        .join('');

    const cards = groups
        .map((g, idx) => {
            const hasLoc = Boolean(g.topFrame?.file);
            const file = g.topFrame?.file ?? '';
            const line = g.topFrame?.line ?? 1;
            const locText = hasLoc ? `${file}${g.topFrame?.line ? `:${g.topFrame.line}` : ''}` : 'No stack frame';
            const errLabel = g.exceptionType ? ` (${escapeHtml(g.exceptionType)})` : '';
            const burstBadge = g.burstSummary
                ? ` <span class="burst-badge">${escapeHtml(g.burstSummary)}</span>`
                : '';

            const lineButtons = g.lineNumbers
                .slice(0, 12)
                .map((ln) => `<button class="line-btn" data-log-line="${ln}">L${ln}</button>`)
                .join(' ');
            const extraLines = g.lineNumbers.length > 12 ? ` <span class="muted">+${g.lineNumbers.length - 12} more</span>` : '';

            const jumpControl = hasLoc
                ? `<button class="jump-btn" data-file="${escapeHtml(file)}" data-line="${line}">Jump to ${escapeHtml(locText)}</button>`
                : `<span class="no-loc">No stack frame</span>`;

            const ollamaControl = `<button class="ollama-btn" data-idx="${idx}" data-msg="${escapeHtml(g.sampleMessage)}" data-file="${escapeHtml(file)}" data-line="${line}">AI Code Fix (Stream)</button>`;

            const framesHtml = g.frames.length > 0
                ? `<details class="trace" open><summary>Stack frames (${g.frames.length})</summary><ul>${g.frames
                    .map((f) => {
                        const fFile = f.file || file;
                        const fLine = f.line ?? 1;
                        const label = f.raw || `${fFile}${f.line ? `:${f.line}` : ''}` || 'Stack frame';
                        if (fFile) {
                            return `<li><button class="frame-btn" data-file="${escapeHtml(fFile)}" data-line="${fLine}">${escapeHtml(label)}</button></li>`;
                        }
                        return `<li><span class="frame-text">${escapeHtml(label)}</span></li>`;
                    })
                    .join('')}</ul></details>`
                : '';

            return `
            <div class="card" data-level="${escapeHtml(g.level)}" data-search="${escapeHtml(`${g.level} ${g.exceptionType ?? ''} ${g.sampleMessage} ${g.suggestedFix} ${locText} ${g.burstSummary ?? ''}`.toLowerCase())}">
                <div class="card-header">
                    <span>#${idx + 1} [${escapeHtml(g.level)}]${errLabel} — ${g.count}x${burstBadge}</span>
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
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
    .ollama-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 14px; padding: 8px 10px; border: 1px solid var(--vscode-widget-border); border-radius: 6px; }
    .summary { margin-bottom: 14px; padding: 10px 12px; border: 1px solid var(--vscode-widget-border); border-radius: 6px; }
    .card { border: 1px solid var(--vscode-widget-border); border-radius: 6px; padding: 12px; margin-bottom: 10px; }
    .card-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; font-weight: bold; margin-bottom: 6px; }
    .card-header > span { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .card-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .msg { margin-bottom: 6px; overflow-wrap: anywhere; }
    .meta, .no-loc, .muted { font-size: 0.85em; opacity: 0.85; }
    .burst-badge { display: inline-block; padding: 2px 7px; border-radius: 4px; font-size: 0.78em; font-weight: normal; white-space: nowrap; background: var(--vscode-editorWarning-background, rgba(255, 180, 0, 0.2)); border: 1px solid var(--vscode-editorWarning-foreground, #cca700); }
    .fix { margin-top: 8px; padding: 8px 10px; border-left: 3px solid var(--vscode-textLink-foreground); background: var(--vscode-editor-inactiveSelectionBackground); border-radius: 4px; font-size: 0.92em; }
    .ollama-out { margin-top: 8px; padding: 8px 10px; border: 1px solid var(--vscode-widget-border); border-radius: 4px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 320px; overflow-y: auto; font-family: var(--vscode-editor-font-family); font-size: 0.88em; background: var(--vscode-textBlockQuote-background); }
    .jump-btn, .ollama-btn, .action-btn, .filter-btn { cursor: pointer; padding: 4px 10px; border: none; border-radius: 4px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    .jump-btn:hover, .ollama-btn:hover, .action-btn:hover, .filter-btn:hover { background: var(--vscode-button-hoverBackground); }
    .filter-btn.active { outline: 2px solid var(--vscode-focusBorder); }
    .line-btn, .frame-btn { cursor: pointer; background: transparent; border: 1px solid var(--vscode-widget-border); color: var(--vscode-textLink-foreground); border-radius: 4px; padding: 2px 6px; font-size: 0.85em; text-align: left; }
    .frame-btn { border: none; padding: 2px 4px; }
    .frame-text { font-size: 0.85em; opacity: 0.9; }
    .search-input, .model-select, .threshold-input { padding: 4px 8px; border-radius: 4px; border: 1px solid var(--vscode-input-border); background: var(--vscode-input-background); color: var(--vscode-input-foreground); }
    .search-input { flex: 1; min-width: 180px; }
    .threshold-input { width: 64px; }
    .toggle-label { display: inline-flex; align-items: center; gap: 5px; font-size: 0.88em; cursor: pointer; }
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
        DEBUG: <strong>${counts.DEBUG}</strong> |
        Clusters: <strong>${groups.length}</strong>
    </div>
    <div class="toolbar">
        <button class="filter-btn active" data-level="ALL">All</button>
        <button class="filter-btn" data-level="FATAL">FATAL</button>
        <button class="filter-btn" data-level="ERROR">ERROR</button>
        <button class="filter-btn" data-level="WARN">WARN</button>
        <button class="filter-btn" data-level="UNKNOWN">UNKNOWN</button>
        <label class="toggle-label">
            <input id="infoDebugToggle" type="checkbox" ${includeInfoAndDebug ? 'checked' : ''} />
            Include INFO &amp; DEBUG
        </label>
        <label class="toggle-label" for="burstThresholdInput">
            Burst threshold (10s):
            <input id="burstThresholdInput" class="threshold-input" type="number" min="2" max="999" value="${burstThreshold}" />
        </label>
        <input id="searchBox" class="search-input" type="text" placeholder="Filter by error, file, or fix..." />
        <button id="clearBtn" class="action-btn">Clear</button>
        <button id="copyBtn" class="action-btn">Copy Markdown</button>
        <button id="saveBtn" class="action-btn">Save Report</button>
    </div>
    <div class="ollama-bar">
        <label for="modelSelect"><strong>Ollama Model:</strong></label>
        <select id="modelSelect" class="model-select">${modelOptions}</select>
        <button id="statusBtn" class="action-btn">Check Ollama</button>
        <span id="ollamaStatus" class="muted">Ready (${escapeHtml(selectedModel)})</span>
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

        document.getElementById('infoDebugToggle')?.addEventListener('change', (e) => {
            vscode.postMessage({
                type: 'toggleInfoDebug',
                includeInfoAndDebug: Boolean(e.target.checked)
            });
        });

        document.getElementById('burstThresholdInput')?.addEventListener('change', (e) => {
            const parsed = Math.max(2, Number(e.target.value) || 15);
            vscode.postMessage({
                type: 'setBurstThreshold',
                burstThreshold: parsed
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

        document.getElementById('saveBtn')?.addEventListener('click', () => {
            vscode.postMessage({ type: 'saveReport', content: markdownText });
        });

        document.getElementById('modelSelect')?.addEventListener('change', (e) => {
            const selected = e.target.value;
            const st = document.getElementById('ollamaStatus');
            if (st) {
                st.textContent = 'Selected: ' + selected;
            }
            vscode.postMessage({ type: 'selectModel', model: selected });
        });

        document.getElementById('statusBtn')?.addEventListener('click', () => {
            const st = document.getElementById('ollamaStatus');
            if (st) {
                st.textContent = 'Checking Ollama...';
            }
            vscode.postMessage({ type: 'checkOllama' });
        });

        document.querySelectorAll('.ollama-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const idx = btn.getAttribute('data-idx');
                const out = document.getElementById('ollama-out-' + idx);
                const selectedModel = document.getElementById('modelSelect')?.value || ${JSON.stringify(selectedModel)};
                if (out) {
                    out.style.display = 'block';
                    out.textContent = 'Streaming fix from ' + selectedModel + '...';
                }
                vscode.postMessage({
                    type: 'askOllama',
                    idx,
                    model: selectedModel,
                    message: btn.getAttribute('data-msg'),
                    file: btn.getAttribute('data-file'),
                    line: Number(btn.getAttribute('data-line') || '1')
                });
            });
        });

        window.addEventListener('message', (event) => {
            const msg = event.data;
            if (msg?.type === 'ollamaChunk' || msg?.type === 'ollamaResult') {
                const out = document.getElementById('ollama-out-' + msg.idx);
                if (out) {
                    out.style.display = 'block';
                    out.textContent = msg.text;
                }
            } else if (msg?.type === 'ollamaStatus') {
                const st = document.getElementById('ollamaStatus');
                if (st) {
                    st.textContent = msg.text;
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
    let selectedModel = 'gemma4:latest';
    let availableModels = [...DEFAULT_MODELS];

    const cmd = vscode.commands.registerCommand('logCrashParser.analyzeActive', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showWarningMessage('Open a log or crash file first.');
            return;
        }

        const sourceUri = editor.document.uri;
        const text = editor.document.getText();
        const entries = parseLogDocument(text);
        let includeInfoAndDebug = false;
        let burstThreshold = 15;

        const renderReport = () => {
            const groups = analyzeCrashGroups(entries, { includeInfoAndDebug, burstThreshold });
            const markdownReport = formatCrashReport(entries, groups);
            return {
                markdownReport,
                html: buildReportHtml(
                    entries,
                    groups,
                    markdownReport,
                    includeInfoAndDebug,
                    burstThreshold,
                    availableModels,
                    selectedModel
                ),
            };
        };

        const panel = vscode.window.createWebviewPanel(
            'logCrashReport',
            'Log & Crash Report',
            vscode.ViewColumn.Beside,
            { enableScripts: true }
        );

        let currentReport = renderReport();
        panel.webview.html = currentReport.html;

        const status = await checkOllamaStatus();
        availableModels = status.models;
        if (status.online) {
            panel.webview.postMessage({
                type: 'ollamaStatus',
                text: `Online (${availableModels.length} models detected)`,
            });
        } else {
            panel.webview.postMessage({
                type: 'ollamaStatus',
                text: `Offline (${status.error ?? 'localhost:11434 unreachable'})`,
            });
        }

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
            } else if (msg?.type === 'toggleInfoDebug') {
                includeInfoAndDebug = Boolean(msg.includeInfoAndDebug);
                currentReport = renderReport();
                panel.webview.html = currentReport.html;
            } else if (msg?.type === 'setBurstThreshold') {
                burstThreshold = Math.max(2, Number(msg.burstThreshold) || 15);
                currentReport = renderReport();
                panel.webview.html = currentReport.html;
            } else if (msg?.type === 'selectModel' && typeof msg.model === 'string' && msg.model) {
                selectedModel = msg.model;
            } else if (msg?.type === 'checkOllama') {
                const liveStatus = await checkOllamaStatus();
                availableModels = liveStatus.models;
                panel.webview.postMessage({
                    type: 'ollamaStatus',
                    text: liveStatus.online
                        ? `Online (${availableModels.length} models available)`
                        : `Offline (${liveStatus.error ?? 'localhost:11434 unreachable'})`,
                });
            } else if (msg?.type === 'askOllama') {
                const modelToUse = typeof msg.model === 'string' && msg.model ? msg.model : selectedModel;
                try {
                    const fix = await streamOllamaFix(
                        String(msg.message ?? ''),
                        typeof msg.file === 'string' && msg.file ? msg.file : undefined,
                        Number(msg.line) || 1,
                        modelToUse,
                        (partialText) => {
                            panel.webview.postMessage({
                                type: 'ollamaChunk',
                                idx: msg.idx,
                                text: partialText,
                            });
                        }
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
            } else if (msg?.type === 'saveReport' && typeof msg.content === 'string') {
                const baseFolder = vscode.workspace.workspaceFolders?.[0]?.uri;
                const defaultUri = baseFolder
                    ? vscode.Uri.joinPath(baseFolder, 'crash-analysis-report.md')
                    : vscode.Uri.file('crash-analysis-report.md');
                const targetUri = await vscode.window.showSaveDialog({
                    defaultUri,
                    filters: { Markdown: ['md'], Text: ['txt'] },
                });
                if (targetUri) {
                    await vscode.workspace.fs.writeFile(targetUri, Buffer.from(msg.content, 'utf8'));
                    vscode.window.showInformationMessage(`Saved report to ${targetUri.fsPath}`);
                }
            }
        });
    });

    context.subscriptions.push(cmd);
}

export function deactivate() {}