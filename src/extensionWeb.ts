// VS Code for the Web (vscode.dev, github.dev): files are read through the
// workspace file system, whole, since it has no reads at a position.
import * as vscode from 'vscode';
import { TiffEditorProvider } from './tiffEditor';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(TiffEditorProvider.register(context));
}

export function deactivate(): void {}
