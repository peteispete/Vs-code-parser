import * as vscode from 'vscode';
import { analyzeCrashGroups, formatCrashReport, parseLogDocument } from './parser';

export function activate(context: vscode.ExtensionContext) {
    const cmd = vscode.commands.registerCommand('logCrashParser.analyzeActive', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showWarningMessage('Open a log or crash file first.');
            return;
        }

        const text = editor.document.getText();
        const entries = parseLogDocument(text);
        const groups = analyzeCrashGroups(entries);
        const report = formatCrashReport(entries, groups);

        const doc = await vscode.workspace.openTextDocument({
            content: report,
            language: 'markdown',
        });
        await vscode.window.showTextDocument(doc, { preview: true });
    });

    context.subscriptions.push(cmd);
}

export function deactivate() {}