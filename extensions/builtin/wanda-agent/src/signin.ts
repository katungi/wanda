// Signs in to an agent with its own command, without a terminal. The agent opens the browser, talks to its maker and
// keeps what it gets; Wanda only passes on a code the user pastes, and never sees, stores or logs a credential.
import { Effect, Fiber, Option } from 'effect';
import { AgentClosed } from './errors.ts';
import type { AgentStatus } from './agents.ts';
import { Processes } from './processes.ts';
import type { Child, Launch } from './processes.ts';

const maxOutput = 64 << 10, maxLink = 16_384, maxCode = 4096;
const hosts = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/;
/** Where the browser is not handed to the system, it can be a child of the agent: ending a sign-in must not close it. */
const alone = process.platform !== 'darwin';
// eslint-disable-next-line no-control-regex
const plain = (text: string) => text.replaceAll(/\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');

/** The sign-in page in what the command printed, only if it is one of the maker's own. */
export function signInLink(output: string) {
	// The space after it tells that the link arrived whole.
	for (const [text] of plain(output).matchAll(/https?:\/\/[^\s"'<>]+(?=\s)/g)) {
		// A backslash ends the host for some readers of a link and not for others.
		const url = text.length <= maxLink && !text.includes('\\') && URL.canParse(text) ? new URL(text) : undefined;
		if (url?.protocol === 'https:' && !url.username && !url.password && !url.port && hosts.test(url.hostname)) {
			return url.href;
		}
	}
	return undefined;
}

/** What the page shows. It hears that there is a link, not the link. */
export interface SignInState {
	/** `waiting` is for the browser. */
	readonly phase: 'idle' | 'starting' | 'waiting' | 'checking' | 'done' | 'failed';
	readonly link?: true;
	readonly account?: string | undefined;
	readonly error?: string;
}

export interface SignInHost {
	readonly launch: Effect.Effect<Omit<Launch, 'args'>, { readonly message: string }>;
	/** Asks the agent whether it is signed in now. */
	readonly check: Effect.Effect<AgentStatus, { readonly message: string }>;
	readonly changed: () => void;
	readonly timeout?: number;
	readonly grace?: number;
}

interface Attempt {
	child?: Child;
	link?: string | undefined;
	output: string;
	/** Whether the user gave a code that the command has not turned down. */
	answered: boolean;
}

export interface SignIn {
	readonly state: SignInState;
	/** The page to open again when the browser did not. */
	readonly link: string | undefined;
	readonly pid: number | undefined;
	/** Gives the state it ends in. A second call joins the one that runs. */
	readonly start: (args: ReadonlyArray<string>) => Effect.Effect<SignInState>;
	/** Passes on the code the browser showed. Returns whether it looks like one. */
	readonly submit: (text: string) => boolean;
	/** Ends a running sign-in, or clears what the last one said. */
	readonly cancel: Effect.Effect<void>;
}

/** How a command ended. */
const exitOf = (child: Child) => Effect.callback<number | null, AgentClosed>(resume => {
	child.on('error', ({ message }) => resume(Effect.fail(new AgentClosed({ message, reason: 'spawn' }))));
	child.on('close', code => resume(Effect.succeed(code)));
	// The browser can hold its output open.
	child.on('exit', code => resume(Effect.succeed(code).pipe(Effect.delay(500))));
});

/** One sign-in at a time. */
export const makeSignIn = Effect.fnUntraced(function* (host: SignInHost) {
	const processes = yield* Processes;
	const scope = yield* Effect.scope;
	let state: SignInState = { phase: 'idle' };
	let attempt: Attempt | undefined, running: Fiber.Fiber<void> | undefined;

	const set = (next: SignInState) => {
		state = next;
		host.changed();
	};

	const read = (own: Attempt, text: string) => {
		own.output = (own.output + text).slice(-maxOutput);
		if (attempt !== own) {
			return;
		}
		if (!own.link) {
			own.link = signInLink(own.output);
			if (own.link) {
				set({ phase: 'waiting', link: true });
			}
		} else if (own.answered && /invalid code/i.test(plain(own.output))) {
			// It asks again after a code that is not whole, and ends after one that is wrong.
			own.answered = false;
			set({ phase: 'waiting', link: true, error: 'That code is not complete. Copy the whole code from the browser.' });
		}
	};

	const run = Effect.fnUntraced(function* (own: Attempt, args: ReadonlyArray<string>) {
		const child = yield* processes.start({ ...yield* host.launch, args });
		own.child = child;
		child.stdin.on('error', () => { /* it ended before it read the code */ });
		for (const stream of [child.stdout, child.stderr]) {
			stream.setEncoding('utf8');
			stream.on('data', (text: string) => { read(own, text); });
		}
		const code = yield* exitOf(child).pipe(
			Effect.onInterrupt(() => processes.stopTree(child, { grace: host.grace, alone })),
			Effect.timeoutOption(host.timeout ?? 10 * 60_000));
		if (Option.isNone(code)) {
			return set({ phase: 'failed', error: 'The sign-in took too long. Start again to get a new link.' });
		}
		if (code.value !== 0) {
			return set({ phase: 'failed', error: own.answered ? 'That code did not work, or it expired. Start again to get a new one.' : reason(own.output) });
		}
		set({ phase: 'checking' });
		const { signedIn, account } = yield* host.check;
		return set(signedIn ? { phase: 'done', account } : { phase: 'failed', error: 'The sign-in ended, but the agent still says you are signed out.' });
	}, Effect.catch(({ message }) => Effect.sync(() => { set({ phase: 'failed', error: message }); })));

	const start = Effect.fn('SignIn.start')(function* (args: ReadonlyArray<string>) {
		if (!running) {
			const own: Attempt = { output: '', answered: false };
			attempt = own;
			set({ phase: 'starting' });
			running = yield* run(own, args).pipe(Effect.ensuring(Effect.sync(() => {
				if (attempt === own) {
					running = undefined;
				}
			})), Effect.forkIn(scope));
		}
		yield* Fiber.await(running);
		return state;
	});

	const link = () => (state.phase === 'waiting' ? attempt?.link : undefined);

	const submit = (text: string) => {
		const code = text.trim();
		// Two halves on one printable line: anything more could answer a question the user does not see.
		if (!attempt?.child || !link() || code.length > maxCode || !/^[!-~]+$/.test(code) || !/^[^#]+#[^#]+$/.test(code)) {
			return false;
		}
		attempt.answered = true;
		attempt.output = '';
		attempt.child.stdin.write(`${code}\n`);
		set({ phase: 'checking' });
		return true;
	};

	const cancel = Effect.suspend(() => {
		const ending = running;
		running = undefined;
		attempt = undefined;
		set({ phase: 'idle' });
		return ending ? Fiber.interrupt(ending) : Effect.void;
	});

	const signIn: SignIn = {
		get state() { return state; },
		get link() { return link(); },
		get pid() { return attempt?.child?.pid; },
		start, submit, cancel,
	};
	return signIn;
});

/** Why the command failed, in its own words but without its links. */
function reason(output: string) {
	const line = plain(output).split('\n').map(each => each.trim()).findLast(each => /fail|error|denied|expired|unknown|invalid/i.test(each));
	return line ? line.replaceAll(/https?:\/\/\S+/g, '').trim().slice(0, 200) : 'The sign-in ended before it was done.';
}
