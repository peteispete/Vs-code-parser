export type LogLevel = 'FATAL' | 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'UNKNOWN';

export interface StackFrame {
    file: string;
    line?: number;
    column?: number;
    raw: string;
}

export interface LogEntry {
    lineNumber: number;
    level: LogLevel;
    exceptionType?: string;
    rawMessage: string;
    normalizedMessage: string;
    frames: StackFrame[];
    topFrame?: StackFrame;
}

export interface CrashGroup {
    signature: string;
    level: LogLevel;
    exceptionType?: string;
    sampleMessage: string;
    count: number;
    lineNumbers: number[];
    frames: StackFrame[];
    topFrame?: StackFrame;
    suggestedFix: string;
}

const EXPLICIT_LEVEL_REGEXES: Array<{ level: LogLevel; regex: RegExp }> = [
    { level: 'FATAL', regex: /(?:\[(?:FATAL|CRITICAL|PANIC|CRASH)\]|\b(?:FATAL|CRITICAL|PANIC|CRASH)\b)/i },
    { level: 'WARN', regex: /(?:\[(?:WARN|WARNING)\]|\b(?:WARN|WARNING)\b)/i },
    { level: 'ERROR', regex: /(?:\[(?:ERROR|ERR|EXCEPTION)\]|\b(?:ERROR|ERR|EXCEPTION)\b)/i },
    { level: 'INFO', regex: /(?:\[(?:INFO)\]|\b(?:INFO)\b)/i },
    { level: 'DEBUG', regex: /(?:\[(?:DEBUG|TRACE)\]|\b(?:DEBUG|TRACE)\b)/i },
];

const FALLBACK_ERROR_REGEX = /\b(FAIL|FAILED|FAILURE|FAULT|UNHANDLED)\b/i;

const STACK_FRAME_REGEXES: RegExp[] = [
    /\bat\s+(?:.+?\s+)?\(([^():\s]+):(\d+):(\d+)\)/,
    /\bat\s+([^():\s]+):(\d+):(\d+)/,
    /File\s+"([^"]+)",\s+line\s+(\d+)/,
];

const EXCEPTION_REGEX = /\b([A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Panic|Crash|Fault))\b/;

function detectLevel(line: string): LogLevel {
    for (const item of EXPLICIT_LEVEL_REGEXES) {
        if (item.regex.test(line)) {
            return item.level;
        }
    }
    if (FALLBACK_ERROR_REGEX.test(line)) {
        return 'ERROR';
    }
    return 'UNKNOWN';
}

function parseStackFrame(line: string): StackFrame | undefined {
    const trimmed = line.trim();
    for (const regex of STACK_FRAME_REGEXES) {
        const match = trimmed.match(regex);
        if (match) {
            return {
                file: match[1],
                line: match[2] ? Number(match[2]) : undefined,
                column: match[3] ? Number(match[3]) : undefined,
                raw: trimmed,
            };
        }
    }
    return undefined;
}

export function normalizeLogMessage(message: string): string {
    return message
        .replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<TIMESTAMP>')
        .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<TIME>')
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, '<UUID>')
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<IP>')
        .replace(/0x[0-9a-f]+/gi, '<HEX>')
        .replace(/(?<![A-Za-z0-9_])[0-9a-f]{12,}(?![A-Za-z0-9_])/gi, '<HEX>')
        .replace(/_[0-9a-f]+/gi, '_<ID>')
        .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|m|kb|mb|gb)\b/gi, '<DURATION_OR_SIZE>')
        .replace(/\b\d+\b/g, '<NUM>')
        .replace(/\s+/g, ' ')
        .trim();
}

export function parseLogDocument(text: string): LogEntry[] {
    const lines = text.split(/\r?\n/);
    const entries: LogEntry[] = [];
    let current: LogEntry | undefined;

    for (let i = 0; i < lines.length; i++) {
        const lineNumber = i + 1;
        const line = lines[i];
        if (!line.trim()) {
            continue;
        }

        const frame = parseStackFrame(line);
        const isIndentedOrStack = /^\s+at\s+/i.test(line) || /^\s+File\s+"/i.test(line) || Boolean(frame);

        if (isIndentedOrStack && current) {
            if (frame) {
                current.frames.push(frame);
                if (!current.topFrame) {
                    current.topFrame = frame;
                }
            }
            continue;
        }

        const level = detectLevel(line);
        const exMatch = line.match(EXCEPTION_REGEX);
        const exceptionType = exMatch ? exMatch[1] : undefined;
        const normalizedMessage = normalizeLogMessage(line);

        current = {
            lineNumber,
            level,
            exceptionType,
            rawMessage: line.trim(),
            normalizedMessage,
            frames: frame ? [frame] : [],
            topFrame: frame,
        };
        entries.push(current);
    }

    return entries;
}

export function suggestFixForGroup(group: {
    level: LogLevel;
    exceptionType?: string;
    sampleMessage: string;
    normalizedMessage?: string;
    topFrame?: StackFrame;
}): string {
    const text = `${group.exceptionType ?? ''} ${group.sampleMessage} ${group.normalizedMessage ?? ''}`.toLowerCase();

    if (text.includes('out of memory') || text.includes('heap') || text.includes('oom')) {
        return 'Stream or process data in smaller batches instead of holding everything in memory, and check for growing arrays, listeners, or caches.';
    }
    if (text.includes('maximum call stack size exceeded') || text.includes('rangeerror') || text.includes('stack overflow')) {
        return 'Check recursive functions for a missing/unreachable base case and guard object serialization or graph traversal with a visited set to catch circular references.';
    }
    if (text.includes('failed login') || text.includes('unauthorized') || text.includes('forbidden') || text.includes('auth') || text.includes('token expired')) {
        return 'Verify token/session expiration, refresh/credential validation, and auth middleware around the failing route or handler.';
    }
    if (text.includes('timeout') || text.includes('timed out') || text.includes('econnrefused') || text.includes('enotfound') || text.includes('network')) {
        return 'Check that the target service or host is reachable, configure a clear timeout with bounded retries/backoff, and inspect network logs.';
    }
    if (text.includes('cannot read properties of undefined') || text.includes('cannot read properties of null') || text.includes('nullpointer') || text.includes('undefined')) {
        return 'Guard against null/undefined values or add optional chaining, and trace where the value first becomes missing.';
    }
    if (text.includes('enoent') || text.includes('permission denied') || text.includes('eacces')) {
        return 'Confirm the target path exists before reading or writing, and check file/folder permissions.';
    }
    if (group.topFrame?.file) {
        return `Inspect ${group.topFrame.file}${group.topFrame.line ? ` around line ${group.topFrame.line}` : ''} to check inputs, assumptions, and error handling.`;
    }
    return 'Check the surrounding log lines around the reported line numbers to trace what input or state triggered the issue.';
}

export function analyzeCrashGroups(entries: LogEntry[]): CrashGroup[] {
    const map = new Map<string, CrashGroup>();

    for (const entry of entries) {
        if (entry.level === 'INFO' || entry.level === 'DEBUG') {
            continue;
        }

        const frameKey = entry.topFrame
            ? `${entry.topFrame.file}:${entry.topFrame.line ?? 0}`
            : 'no-frame';
        const signature = `${entry.level}|${entry.exceptionType ?? 'none'}|${entry.normalizedMessage}|${frameKey}`;

        const existing = map.get(signature);
        if (existing) {
            existing.count += 1;
            existing.lineNumbers.push(entry.lineNumber);
            for (const f of entry.frames) {
                if (!existing.frames.some((existingFrame) => existingFrame.raw === f.raw)) {
                    existing.frames.push(f);
                }
            }
            if (!existing.topFrame && entry.topFrame) {
                existing.topFrame = entry.topFrame;
                existing.suggestedFix = suggestFixForGroup({
                    level: existing.level,
                    exceptionType: existing.exceptionType,
                    sampleMessage: existing.sampleMessage,
                    normalizedMessage: entry.normalizedMessage,
                    topFrame: existing.topFrame,
                });
            }
        } else {
            map.set(signature, {
                signature,
                level: entry.level,
                exceptionType: entry.exceptionType,
                sampleMessage: entry.rawMessage,
                count: 1,
                lineNumbers: [entry.lineNumber],
                frames: [...entry.frames],
                topFrame: entry.topFrame,
                suggestedFix: suggestFixForGroup({
                    level: entry.level,
                    exceptionType: entry.exceptionType,
                    sampleMessage: entry.rawMessage,
                    normalizedMessage: entry.normalizedMessage,
                    topFrame: entry.topFrame,
                }),
            });
        }
    }

    const severityRank: Record<LogLevel, number> = {
        FATAL: 0,
        ERROR: 1,
        WARN: 2,
        UNKNOWN: 3,
        INFO: 4,
        DEBUG: 5,
    };

    return Array.from(map.values()).sort((a, b) => {
        const rankDiff = severityRank[a.level] - severityRank[b.level];
        if (rankDiff !== 0) {
            return rankDiff;
        }
        return b.count - a.count;
    });
}

export function formatCrashReport(entries: LogEntry[], groups: CrashGroup[]): string {
    const lines: string[] = [];
    lines.push('# Log & Crash Analysis Report');
    lines.push(`Total entries: ${entries.length} | Clusters: ${groups.length}`);
    lines.push('');

    groups.forEach((g, idx) => {
        const loc = g.topFrame ? `${g.topFrame.file}${g.topFrame.line ? `:${g.topFrame.line}` : ''}` : 'No stack frame';
        lines.push(`## #${idx + 1} [${g.level}] (${g.count}x) — ${loc}`);
        lines.push(g.sampleMessage);
        lines.push(`Lines: ${g.lineNumbers.join(', ')}`);
        lines.push(`Suggested fix: ${g.suggestedFix}`);
        lines.push('');
    });

    return lines.join('\n');
}