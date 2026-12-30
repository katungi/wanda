import crypto from 'node:crypto';
import { Uri } from 'vscode';
import type { Webview } from 'vscode';

/** The document of a Wanda webview: media/<name>.css and `scripts`, nothing remote. */
export function page(webview: Webview, extensionUri: Uri, name: string, scripts: ReadonlyArray<string>) {
	const media = (file: string) => webview.asWebviewUri(Uri.joinPath(extensionUri, 'media', file)).toString();
	const nonce = crypto.randomBytes(16).toString('base64');
	return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
	<link rel="stylesheet" href="${media(`${name}.css`)}">
	<title>Wanda</title>
</head>
<body data-media="${media('')}">
	<div id="app"></div>
${scripts.map(script => `	<script nonce="${nonce}" src="${media(script)}"></script>`).join('\n')}
</body>
</html>`;
}
