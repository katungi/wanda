import crypto from 'node:crypto';
import { Uri } from 'vscode';
import type { Webview } from 'vscode';

/** Opens a page of Wanda in `webview`: media/<name>.css and `scripts`, nothing remote. */
export function openPage(webview: Webview, extensionUri: Uri, name: string, scripts: ReadonlyArray<string>) {
	const address = (file: string) => webview.asWebviewUri(Uri.joinPath(extensionUri, file)).toString();
	const nonce = crypto.randomBytes(16).toString('base64');
	webview.options = { enableScripts: true, localResourceRoots: [Uri.joinPath(extensionUri, 'media'), Uri.joinPath(extensionUri, 'dist')] };
	webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
	<link rel="stylesheet" href="${address(`media/${name}.css`)}">
	<title>Wanda</title>
</head>
<body data-media="${address('media')}">
	<div id="app"></div>
${scripts.map(script => `	<script nonce="${nonce}" src="${address(script)}"></script>`).join('\n')}
</body>
</html>`;
}
