export type LogLevel = 'FATAL' | 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'UNKNOWN';

export interface StackFrame {
    raw: string;
    file?: string;
    line?: number;
    column?: number;
}

export interface LogEntry {
    lineNumber: number;
    timestamp?: string;
    level: LogLevel;
    exceptionType?: string;
    message: string;
    frames: StackFrame[];
}

export interface CrashGroup {
    signature: string;
    level: LogLevel;
    exceptionType?: string;
    sampleMessage: string;
    count: number;
    lineNumbers: number[];
    topFrame?: StackFrame;
    score: number;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
    FATAL: 100,
    ERROR: 70,
    WARN: 35,
    INFO: 10,
    DEBUG: 5,
    UNKNOWN: 15,
};

function normalizeDynamicTokens(input: string): string {
    return input
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, '<UUID>')
        .replace(/\b0x[0-9a-f]+\b/gi, '<HEX>')
        .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<TS>')
        .replace(/(?<=[:/=#])\d+\b/g, '<N>')
        .replace(/\b\d+(?:\.\d+)?(?:ms|s|MB|KB|GB)\b/gi, '<METRIC>')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractFrame(line: string): StackFrame {
    const trimmed = line.trim();

    const jsMatch = trimmed.match(/at\s+(?:.+?\s+\()?([^():\s]+):(\d+):(\d+)\)?/);
    if (jsMatch) {
        return {
            raw: trimmed,
            file: jsMatch[1],
            line: Number(jsMatch[2]),
            column: Number(jsMatch[3]),
        };
    }

    const pyMatch = trimmed.match(/File\s+"([^"]+)",\s+line\s+(\d+)/);
    if (pyMatch) {
        return {
            raw: trimmed,
            file: pyMatch[1],
            line: Number(pyMatch[2]),
        };
    }

    const genMatch = trimmed.match(/\(([^():\s]+):(\d+)\)/);
    if (genMatch) {
        return {
            raw: trimmed,
            file: genMatch[1],
            line: Number(genMatch[2]),
        };
    }

    return { raw: trimmed };
}

export function parseLogDocument(text: string): LogEntry[] {
    const lines = text.split(/\r?\n/);
    const entries: LogEntry[] = [];
    let current: LogEntry | null = null;

    const headerRe =
        /^(?:\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\]?\s+)?\[?(FATAL|ERROR|WARN|WARNING|INFO|DEBUG)\]?[:\s-]+(.*)$/i;
    const standaloneErrRe =
        /^(?:Uncaught\s+)?([A-Z][A-Za-z0-9_]*(?:Error|Exception|Panic|Fault)):\s*(.*)$/;
    const traceLineRe =
        /^\s+(?:at\s+|File\s+"|Caused by:|Traceback\b|\.{3}\s+\d+\s+more)/;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) {
            continue;
        }

        const headerMatch = line.match(headerRe);
        if (headerMatch) {
            const rawLevel = headerMatch[2].toUpperCase();
            const level = (rawLevel === 'WARNING' ? 'WARN' : rawLevel) as LogLevel;
            const rest = headerMatch[3].trim();
            const errMatch = rest.match(standaloneErrRe);

            current = {
                lineNumber: i + 1,
                timestamp: headerMatch[1],
                level,
                exceptionType: errMatch ? errMatch[1] : undefined,
                message: errMatch ? errMatch[2].trim() : rest,
                frames: [],
            };
            entries.push(current);
            continue;
        }

        if (traceLineRe.test(line)) {
            if (!current) {
                current = {
                    lineNumber: i + 1,
                    level: 'ERROR',
                    message: 'Orphan stack trace',
                    frames: [],
                };
                entries.push(current);
            }

            if (/^\s*Caused by:\s*/i.test(line)) {
                const causeText = line.replace(/^\s*Caused by:\s*/i, '').trim();
                const causeErr = causeText.match(standaloneErrRe);
                if (causeErr) {
                    current.exceptionType = causeErr[1];
                    current.message = `${current.message} -> ${causeErr[2].trim()}`;
                } else {
                    current.message = `${current.message} -> ${causeText}`;
                }
            }

            current.frames.push(extractFrame(line));
            continue;
        }

        const errOnly = line.trim().match(standaloneErrRe);
        if (errOnly) {
            current = {
                lineNumber: i + 1,
                level: 'ERROR',
                exceptionType: errOnly[1],
                message: errOnly[2].trim(),
                frames: [],
            };
            entries.push(current);
            continue;
        }

        if (current) {
            current.message = `${current.message} ${line.trim()}`.trim();
        }
    }

    return entries;
}

export function analyzeCrashGroups(entries: LogEntry[]): CrashGroup[] {
    const groups = new Map<string, CrashGroup>();

    for (const entry of entries) {
        if (entry.level !== 'ERROR' && entry.level !== 'FATAL' && entry.frames.length === 0) {
            continue;
        }

        const topFrame = entry.frames.find((f) => Boolean(f.file));
        const normMsg = normalizeDynamicTokens(entry.message);
        const frameKey = topFrame ? `${topFrame.file}:${topFrame.line ?? '?'}` : 'no-frame';
        const signature = `${entry.level}|${entry.exceptionType ?? 'Msg'}|${frameKey}|${normMsg}`;

        const existing = groups.get(signature);
        if (existing) {
            existing.count += 1;
            existing.lineNumbers.push(entry.lineNumber);
            existing.score =
                LEVEL_WEIGHT[existing.level] +
                existing.count * 12 +
                (existing.topFrame ? 20 : 0);
        } else {
            groups.set(signature, {
                signature,
                level: entry.level,
                exceptionType: entry.exceptionType,
                sampleMessage: entry.message,
                count: 1,
                lineNumbers: [entry.lineNumber],
                topFrame,
                score: LEVEL_WEIGHT[entry.level] + 12 + (topFrame ? 20 : 0),
            });
        }
    }

    return Array.from(groups.values()).sort((a, b) => b.score - a.score);
}

export function formatCrashReport(entries: LogEntry[], groups: CrashGroup[]): string {
    const counts: Record<LogLevel, number> = {
        FATAL: 0,
        ERROR: 0,
        WARN: 0,
        INFO: 0,
        DEBUG: 0,
        UNKNOWN: 0,
    };
    for (const e of entries) {
        counts[e.level] += 1;
    }

    const lines: string[] = [
        '# Log & Crash Analysis Report',
        '',
        `- **Total Parsed Entries:** ${entries.length}`,
        `- **FATAL:** ${counts.FATAL} | **ERROR:** ${counts.ERROR} | **WARN:** ${counts.WARN} | **INFO:** ${counts.INFO}`,
        `- **Unique Crash / Error Clusters:** ${groups.length}`,
        '',
    ];

    if (groups.length === 0) {
        lines.push('No crashes or error clusters detected.');
        return lines.join('\n');
    }

    lines.push('## Prioritized Crash Clusters', '');
    groups.forEach((g, idx) => {
        const loc = g.topFrame
            ? `${g.topFrame.file}${g.topFrame.line ? `:${g.topFrame.line}` : ''}`
            : 'No stack frame';
        const errLabel = g.exceptionType ? ` (${g.exceptionType})` : '';
        lines.push(`### ${idx + 1}. [${g.level}]${errLabel} — ${g.count}x`);
        lines.push(`- **Message:** ${g.sampleMessage}`);
        lines.push(`- **Top Location:** \`${loc}\``);
        lines.push(`- **Log Lines:** ${g.lineNumbers.slice(0, 8).join(', ')}${g.lineNumbers.length > 8 ? '…' : ''}`);
        lines.push('');
    });

    return lines.join('\n');
}