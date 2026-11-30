import * as fs from 'fs';
import * as vscode from 'vscode';
import { TiffEditorProvider, type RandomAccessFile } from './tiffEditor';

/** Local files are read where asked, so that huge files are never loaded whole. */
async function openLocalFile(uri: vscode.Uri): Promise<RandomAccessFile> {
  const handle = await fs.promises.open(uri.fsPath, 'r');
  const { size } = await handle.stat();
  return {
    size,
    read: async (buffer, offset, length, position) => (await handle.read(buffer, offset, length, position)).bytesRead,
    close: () => handle.close(),
  };
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(TiffEditorProvider.register(context, openLocalFile));
}

export function deactivate(): void {}
