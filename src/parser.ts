export type LogLevel = 'FATAL' | 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'UNKNOWN';

export interface StackFrame {
    file: string;
    line?: number;
    column?: number;
    raw: string;
}

export interface LogEntry {
    lineNumber: number;
    timestampMs?: number;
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
    burstSummary?: string;
}

export interface AnalyzeOptions {
    includeInfoAndDebug?: boolean;
    burstWindowMs?: number;
    burstThreshold?: number;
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
const ISO_TIMESTAMP_REGEX = /\b(\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\b/;

function parseTimestampMs(line: string): number | undefined {
    const match = line.match(ISO_TIMESTAMP_REGEX);
    if (!match) {
        return undefined;
    }
    const normalized = match[1].includes('T') ? match[1] : match[1].replace(' ', 'T');
    const parsed = Date.parse(normalized);
    return Number.isNaN(parsed) ? undefined : parsed;
}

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
            const file = match[1]?.trim() || '';
            const lineNum = match[2] ? Number(match[2]) : undefined;
            const colNum = match[3] ? Number(match[3]) : undefined;
            const fallbackLabel = file ? `${file}${lineNum ? `:${lineNum}` : ''}` : '';
            return {
                file,
                line: lineNum,
                column: colNum,
                raw: trimmed || fallbackLabel,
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
        .replace(/\b(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\b/gi, '<IP>')
        .replace(/0x[0-9a-f]+[a-z0-9_]*/gi, '<HEX>')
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
            timestampMs: parseTimestampMs(line),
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
    lineNumbers?: number[];
}): string {
    const text = `${group.exceptionType ?? ''} ${group.sampleMessage} ${group.normalizedMessage ?? ''}`.toLowerCase();
    const loc = group.topFrame?.file
        ? `${group.topFrame.file}${group.topFrame.line ? `:${group.topFrame.line}` : ''}`
        : undefined;

    if (text.includes('out of memory') || text.includes('heap') || text.includes('oom')) {
        return `Stream or chunk incoming data in bounded windows${loc ? ` in ${loc}` : ''}, avoid accumulating full payloads in memory, and verify caches, buffers, and event listeners are released.`;
    }
    if (text.includes('maximum call stack size exceeded') || text.includes('rangeerror') || text.includes('stack overflow')) {
        return `Add a depth limit or explicit base case${loc ? ` in ${loc}` : ''}, and track visited object references (e.g., a WeakSet/Set) to prevent infinite recursion on deep or circular structures.`;
    }
    if (text.includes('shape mismatch') || text.includes('valueerror') || text.includes('dimension')) {
        return `Validate input tensor/array shapes and feature dimensions${loc ? ` before ${loc}` : ''} (or add a projection/reshape step) so upstream batch sizes and hidden widths match model expectations.`;
    }
    if (text.includes('failed login') || text.includes('unauthorized') || text.includes('forbidden') || text.includes('auth') || text.includes('token_expired') || text.includes('token expired')) {
        return `Check token/session TTLs and clock skew${loc ? ` in ${loc}` : ''}, ensure expired tokens trigger a clean refresh or re-auth flow, and avoid logging noisy auth failures at elevated severity.`;
    }
    if (text.includes('timeout') || text.includes('timed out') || text.includes('etimedout') || text.includes('econnrefused') || text.includes('enotfound') || text.includes('network')) {
        return `Verify host/port reachability and firewall rules${loc ? ` for ${loc}` : ''}, tune connection/request timeouts, and retry transient failures with exponential backoff and jitter.`;
    }
    if (text.includes('cannot read properties of undefined') || text.includes('cannot read properties of null') || text.includes('nullpointer') || text.includes('undefined')) {
        return `Validate or default missing fields before property access${loc ? ` in ${loc}` : ''}, use optional chaining/nullish coalescing, and trace upstream where the object becomes undefined/null.`;
    }
    if (text.includes('enoent')) {
        return `Ensure parent directories and temp/chunk files exist before opening or reading${loc ? ` in ${loc}` : ''}, and clean up or handle race conditions when files expire or move.`;
    }
    if (text.includes('eacces') || text.includes('permission denied')) {
        return `Check filesystem ownership and permissions (chmod/chown) on the target directory and files${loc ? ` used by ${loc}` : ''}, and confirm the service user has write/unlink rights.`;
    }
    if (text.includes('backlog') || text.includes('queue') || text.includes('oldestage')) {
        return 'Scale worker concurrency or batch throughput for the slow queue, inspect downstream bottlenecks causing age buildup, and set alerts on sustained backlog growth.';
    }
    if (group.level === 'UNKNOWN' || text.includes('unlabeled') || text.includes('without severity')) {
        return 'Include an explicit log severity level (INFO/WARN/ERROR/FATAL) and structured fields in emitter output so log parsers and alerting rules classify it accurately.';
    }
    if (loc) {
        return `Inspect ${loc} to validate input invariants, handle edge cases explicitly, and propagate contextual errors.`;
    }
    return `Review the log entries (${group.lineNumbers?.slice(0, 5).map((n: number) => `L${n}`).join(', ') || 'surrounding lines'}) to pinpoint the triggering state or payload.`;
}

function detectBurstSummary(timestamps: number[], windowMs: number, threshold: number): string | undefined {
    const safeThreshold = Math.max(2, Math.floor(threshold));
    const valid = timestamps.filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
    if (valid.length < safeThreshold) {
        return undefined;
    }

    let maxInWindow = 1;
    let startIdx = 0;
    for (let endIdx = 0; endIdx < valid.length; endIdx++) {
        while (valid[endIdx] - valid[startIdx] > windowMs) {
            startIdx += 1;
        }
        const currentCount = endIdx - startIdx + 1;
        if (currentCount > maxInWindow) {
            maxInWindow = currentCount;
        }
    }

    if (maxInWindow >= safeThreshold) {
        const seconds = Math.max(1, Math.round(windowMs / 1000));
        return `Burst: up to ${maxInWindow}x within ${seconds}s`;
    }
    return undefined;
}

export function analyzeCrashGroups(entries: LogEntry[], options: AnalyzeOptions = {}): CrashGroup[] {
    const includeInfoAndDebug = options.includeInfoAndDebug ?? false;
    const burstWindowMs = options.burstWindowMs ?? 10_000;
    const burstThreshold = options.burstThreshold ?? 15;

    const map = new Map<string, CrashGroup>();
    const timestampsBySig = new Map<string, number[]>();

    for (const entry of entries) {
        if (!includeInfoAndDebug && (entry.level === 'INFO' || entry.level === 'DEBUG')) {
            continue;
        }

        const frameKey = entry.topFrame
            ? `${entry.topFrame.file}:${entry.topFrame.line ?? 0}`
            : 'no-frame';
        const signature = `${entry.level}|${entry.exceptionType ?? 'none'}|${entry.normalizedMessage}|${frameKey}`;

        if (entry.timestampMs !== undefined) {
            const list = timestampsBySig.get(signature) ?? [];
            list.push(entry.timestampMs);
            timestampsBySig.set(signature, list);
        }

        const existing = map.get(signature);
        if (existing) {
            existing.count += 1;
            existing.lineNumbers.push(entry.lineNumber);
            for (const f of entry.frames) {
                const fLabel = f.raw || `${f.file}${f.line ? `:${f.line}` : ''}`;
                if (!existing.frames.some((existingFrame) => (existingFrame.raw || `${existingFrame.file}${existingFrame.line ? `:${existingFrame.line}` : ''}`) === fLabel)) {
                    existing.frames.push({ ...f, raw: fLabel });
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
                    lineNumbers: existing.lineNumbers,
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
                frames: entry.frames.map((f) => ({
                    ...f,
                    raw: f.raw || `${f.file}${f.line ? `:${f.line}` : ''}`,
                })),
                topFrame: entry.topFrame,
                suggestedFix: suggestFixForGroup({
                    level: entry.level,
                    exceptionType: entry.exceptionType,
                    sampleMessage: entry.rawMessage,
                    normalizedMessage: entry.normalizedMessage,
                    topFrame: entry.topFrame,
                    lineNumbers: [entry.lineNumber],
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

    const groups = Array.from(map.values()).map((group) => ({
        ...group,
        burstSummary: detectBurstSummary(timestampsBySig.get(group.signature) ?? [], burstWindowMs, burstThreshold),
    }));

    return groups.sort((a, b) => {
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
        const burstTag = g.burstSummary ? ` | ${g.burstSummary}` : '';
        lines.push(`## #${idx + 1} [${g.level}] (${g.count}x${burstTag}) — ${loc}`);
        lines.push(g.sampleMessage);
        lines.push(`Lines: ${g.lineNumbers.join(', ')}`);
        lines.push(`Suggested fix: ${g.suggestedFix}`);
        if (g.frames.length > 0) {
            lines.push('Stack frames:');
            for (const f of g.frames) {
                lines.push(`- ${f.raw || `${f.file}${f.line ? `:${f.line}` : ''}`}`);
            }
        }
        lines.push('');
    });

    return lines.join('\n');
}