'use strict';
// Signs in to an agent with its own command, without a terminal. The agent opens the browser, talks to its maker and
// keeps what it gets; Wanda only passes on a code the user pastes, and never sees, stores or logs a credential.
const { start, stopTree } = require('./processes.js');

const maxOutput = 64 << 10, maxLink = 16_384, maxCode = 4096;
const hosts = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/;
/** Where the browser is not handed to the system, it can be a child of the agent: ending a sign-in must not close it. */
const alone = process.platform !== 'darwin';
// eslint-disable-next-line no-control-regex
const plain = text => text.replaceAll(/\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');

/** The sign-in page in what the command printed, only if it is one of the maker's own. */
function signInLink(output) {
	// The space after it tells that the link arrived whole.
	for (const [text] of plain(output).matchAll(/https?:\/\/[^\s"'<>]+(?=\s)/g)) {
		// A backslash ends the host for some readers of a link and not for others.
		const url = text.length <= maxLink && !text.includes('\\') && URL.canParse(text) ? new URL(text) : undefined;
		if (url?.protocol === 'https:' && !url.username && !url.password && !url.port && hosts.test(url.hostname)) {
			return url.href;
		}
	}
}

/**
 * One sign-in at a time. `host` supplies { launch(): Promise<{command, env, cwd}>, check(): Promise<{signedIn?: boolean, account?: string}>, changed(), timeout?, grace? }.
 * `state.phase` is `idle`, `starting`, `waiting` (for the browser), `checking`, `done` or `failed`.
 */
class SignIn {
	constructor(host) {
		this.host = host;
		this.state = { phase: 'idle' };
	}

	get active() {
		return ['starting', 'waiting', 'checking'].includes(this.state.phase);
	}

	set(state) {
		this.state = state;
		this.host.changed();
	}

	/** Resolves with the state it ends in. A second call joins the one that runs. */
	start(args) {
		return this.active ? this.running : this.running = this.run(args);
	}

	async run(args) {
		const attempt = this.attempt = {};
		const end = state => {
			if (this.attempt === attempt) {
				this.set(state);
			}
			return this.state;
		};
		this.set({ phase: 'starting' });
		try {
			const launch = await this.host.launch();
			if (this.attempt !== attempt) {
				return this.state;
			}
			const { code, output, late, answered } = await this.command({ ...launch, args }, attempt);
			if (this.attempt !== attempt) {
				return this.state;
			}
			if (code !== 0) {
				return end({ phase: 'failed', error: late ? 'The sign-in took too long. Start again to get a new link.' : answered ? 'That code did not work, or it expired. Start again to get a new one.' : reason(output) });
			}
			this.set({ phase: 'checking' });
			const { signedIn, account } = await this.host.check();
			return end(signedIn ? { phase: 'done', account } : { phase: 'failed', error: 'The sign-in ended, but the agent still says you are signed out.' });
		} catch (error) {
			return end({ phase: 'failed', error: error.message });
		}
	}

	command(launch, attempt) {
		return new Promise((resolve, reject) => {
			const child = attempt.child = start(launch);
			let output = '', late = false;
			const timer = setTimeout(() => { late = true; void stopTree(child, this.host.grace, alone); }, this.host.timeout ?? 10 * 60_000);
			attempt.forget = () => { output = ''; };
			const read = text => {
				output = (output + text).slice(-maxOutput);
				if (this.attempt === attempt && !attempt.link && (attempt.link = signInLink(output))) {
					this.set({ phase: 'waiting', link: true });
				} else if (this.attempt === attempt && attempt.answered && /invalid code/i.test(plain(output))) {
					// It asks again after a code that is not whole, and ends after one that is wrong.
					attempt.answered = false;
					this.set({ phase: 'waiting', link: true, error: 'That code is not complete. Copy the whole code from the browser.' });
				}
			};
			child.stdin.on('error', () => { /* it ended before it read the code */ });
			for (const stream of [child.stdout, child.stderr]) {
				stream.setEncoding('utf8');
				stream.on('data', read);
			}
			const ended = code => {
				clearTimeout(timer);
				resolve({ code: late ? undefined : code, output, late, answered: attempt.answered });
			};
			child.on('error', error => { clearTimeout(timer); reject(error); });
			child.on('close', ended);
			child.on('exit', code => setTimeout(ended, 500, code));
		});
	}

	/** The page to open again when the browser did not. */
	get link() {
		return this.state.phase === 'waiting' ? this.attempt.link : undefined;
	}

	/** Passes on the code the browser showed. */
	submit(text) {
		const code = typeof text === 'string' ? text.trim() : '';
		// Two halves on one printable line: anything more could answer a question the user does not see.
		if (!this.link || code.length > maxCode || !/^[\u0021-\u007e]+$/.test(code) || !/^[^#]+#[^#]+$/.test(code)) {
			return false;
		}
		this.attempt.answered = true;
		this.attempt.forget();
		this.attempt.child.stdin.write(`${code}\n`);
		this.set({ phase: 'checking' });
		return true;
	}

	/** Ends a running sign-in, or clears what the last one said. */
	async cancel() {
		const { child } = this.attempt ?? {};
		const { active } = this;
		this.attempt = undefined;
		this.set({ phase: 'idle' });
		if (active && child) {
			await stopTree(child, this.host.grace, alone);
		}
	}
}

/** Why the command failed, in its own words but without its links. */
function reason(output) {
	const line = plain(output).split('\n').map(line => line.trim()).findLast(line => /fail|error|denied|expired|unknown|invalid/i.test(line));
	return line ? line.replaceAll(/https?:\/\/\S+/g, '').trim().slice(0, 200) : 'The sign-in ended before it was done.';
}

module.exports = { SignIn, signInLink };
