'use strict';
// `claude auth login` for the tests: it prints what the real one does (2.1.296), and signs in by writing the file SIGNED_IN.
const fs = require('node:fs');
const flags = new Set(process.argv.slice(2));
const succeed = () => { fs.writeFileSync(process.env.SIGNED_IN, ''); console.log('Login successful.'); process.exit(0); };

if (flags.has('stubborn')) { process.on('SIGTERM', () => { }); }
if (flags.has('broken')) { console.error('Login failed: see https://claude.com/help?token=secret'); process.exit(1); }
const host = flags.has('suspicious') ? 'claude.com.evil.test' : 'claude.com';
console.log('Opening browser to sign in…');
process.stdout.write(`If the browser didn't open, visit: https://${host}/cai/oauth/authorize?code=true&state=a\nPaste code here if prompted > `);
if (flags.has('browser')) { setTimeout(succeed, 100); }
require('node:readline').createInterface({ input: process.stdin }).on('line', code => {
	if (code === 'right-code#state') { succeed(); }
	if (flags.has('picky') || !/^[^#]+#[^#]+$/.test(code)) { flags.delete('picky'); return console.error('Invalid code. Please make sure the full code was copied.'); }
	console.error('Login failed: Request failed with status code 400');
	process.exit(1);
});
