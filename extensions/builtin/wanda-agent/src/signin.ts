// Signs in to an agent with its own command, without a terminal. The agent opens the browser, talks to its maker and
// keeps what it gets; Wanda only passes on a code the user pastes, and never sees, stores or logs a credential.
import os from 'node:os';
import { Cause, Data, Effect, Fiber, Option } from 'effect';
import { Agents } from './agents.ts';
import type { Agent, SignInFlow } from './agents.ts';
import { messageOf } from './errors.ts';
import { Processes, exitOf } from './processes.ts';
import type { Child } from './processes.ts';
import { plain } from './text.ts';

const maxOutput = 64 << 10, maxLink = 16_384, maxCode = 4096;
/** Where the browser is not handed to the system, it can be a child of the agent: ending a sign-in must not close it. */
const alone = process.platform !== 'darwin';

/** The sign-in page in what the command printed, only if it is on one of the maker's own sites. */
export function signInLink(output: string, hosts: ReadonlyArray<string>) {
	// The space after it tells that the link arrived whole.
	for (const [text] of plain(output).matchAll(/https?:\/\/[^\s"'<>]+(?=\s)/g)) {
		// A backslash ends the host for some readers of a link and not for others.
		const url = text.length <= maxLink && !text.includes('\\') && URL.canParse(text) ? new URL(text) : undefined;
		if (url?.protocol === 'https:' && !url.username && !url.password && !url.port && hosts.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
			return url.href;
		}
	}
	return undefined;
}

/** An agent that can sign in from the chat. */
export type SigningAgent = Agent & { readonly signIn: SignInFlow };
export const canSignIn = (agent: Agent | undefined): agent is SigningAgent => agent?.signIn !== undefined;

type Stage = Data.TaggedEnum<{
	Starting: object;
	/** For the browser, or for a code. */
	Waiting: { readonly child: Child; readonly link: string; readonly error?: string };
	/** The command looks at the code it got. */
	Sent: { readonly child: Child; readonly link: string };
	/** The command is done, and the agent says whether it is signed in. */
	Checking: object;
	Done: { readonly account: string | undefined };
	Failed: { readonly error: string };
}>;
const { Starting, Waiting, Sent, Checking, Done, Failed, $is, $match } = Data.taggedEnum<Stage>();

interface Attempt {
	readonly agent: SigningAgent;
	stage: Stage;
	/** What the command printed since it started, or since it got a code. */
	output: string;
	fiber?: Fiber.Fiber<void>;
}

/** The agent of a sign-in, as the page shows it. */
interface SignInAgent {
	readonly id: string;
	readonly name: string;
	/** Whether it can also sign in in a terminal. */
	readonly terminal: boolean;
	readonly others: string;
	readonly ways: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}
/** What the page shows. It does not hear the link. */
export type SignInState =
	| { readonly phase: 'idle' }
	| { readonly phase: 'starting' | 'checking'; readonly agent: SignInAgent }
	/** For the browser. The error is about the code before. */
	| { readonly phase: 'waiting'; readonly agent: SignInAgent; readonly error: string | undefined }
	| { readonly phase: 'done'; readonly agent: SignInAgent; readonly account: string | undefined }
	| { readonly phase: 'failed'; readonly agent: SignInAgent; readonly error: string };

const idle: SignInState = { phase: 'idle' };
function stateOf({ agent: { id, name, login, signIn: { others, ways } }, stage }: Attempt) {
	const agent: SignInAgent = { id, name, terminal: !!login, others, ways: ways.map(way => ({ id: way.id, name: way.name })) };
	return $match(stage, {
		Starting: (): SignInState => ({ phase: 'starting', agent }),
		Waiting: ({ error }): SignInState => ({ phase: 'waiting', agent, error }),
		Sent: (): SignInState => ({ phase: 'checking', agent }),
		Checking: (): SignInState => ({ phase: 'checking', agent }),
		Done: ({ account }): SignInState => ({ phase: 'done', agent, account }),
		Failed: ({ error }): SignInState => ({ phase: 'failed', agent, error }),
	});
}
const over = ({ stage }: Attempt) => $is('Done')(stage) || $is('Failed')(stage);

export interface SignInHost {
	readonly changed: (state: SignInState) => void;
	/** What a sign-in that worked brings about. Runs once for it, and who waits for the sign-in waits for this too. */
	readonly done: Effect.Effect<void>;
	readonly timeout?: number;
	readonly grace?: number;
}

export interface SignIn {
	readonly state: SignInState;
	/** The page to open again when the browser did not. */
	readonly link: string | undefined;
	readonly pid: number | undefined;
	/** Gives the state it ends in. A second call for the same agent joins the one that runs. */
	readonly start: (agent: SigningAgent, way?: string) => Effect.Effect<SignInState>;
	/** Passes on the code the browser showed. Returns whether it looks like one. */
	readonly submit: (text: string) => boolean;
	/** Ends a running sign-in, or clears what the last one said. */
	readonly cancel: Effect.Effect<void>;
}

/** One sign-in at a time. */
export const makeSignIn = Effect.fnUntraced(function* (host: SignInHost) {
	const agents = yield* Agents, processes = yield* Processes;
	const scope = yield* Effect.scope;
	let attempt: Attempt | undefined;

	/** One that was cancelled can go on for a moment, but nobody hears of it. */
	const move = (own: Attempt, stage: Stage) => {
		own.stage = stage;
		if (attempt === own) {
			host.changed(stateOf(own));
		}
	};

	const read = (own: Attempt, child: Child, text: string) => {
		own.output = (own.output + text).slice(-maxOutput);
		const { stage } = own;
		if ($is('Starting')(stage)) {
			const link = signInLink(own.output, own.agent.signIn.hosts);
			if (link) {
				move(own, Waiting({ child, link }));
			}
		} else if ($is('Sent')(stage) && /invalid code/i.test(plain(own.output))) {
			// It asks again after a code that is not whole, and ends after one that is wrong.
			move(own, Waiting({ child, link: stage.link, error: 'That code is not complete. Copy the whole code from the browser.' }));
		}
	};

	/** Gives the stage it ends in. */
	const run = Effect.fnUntraced(function* (own: Attempt, args: ReadonlyArray<string>) {
		const child = yield* processes.start({ ...yield* agents.locate(own.agent), args, cwd: os.homedir() });
		child.stdin.on('error', () => { /* it ended before it read the code */ });
		for (const stream of [child.stdout, child.stderr]) {
			stream.setEncoding('utf8');
			stream.on('data', (text: string) => { read(own, child, text); });
		}
		const code = yield* exitOf(child).pipe(
			Effect.onInterrupt(() => processes.stopTree(child, { grace: host.grace, alone })),
			Effect.timeoutOption(host.timeout ?? 10 * 60_000));
		if (Option.isNone(code)) {
			return Failed({ error: 'The sign-in took too long. Start again to get a new link.' });
		}
		if (code.value !== 0) {
			return Failed({ error: $is('Sent')(own.stage) ? 'That code did not work, or it expired. Start again to get a new one.' : reason(own.output) });
		}
		move(own, Checking());
		const [info] = yield* agents.detect([own.agent]);
		return info?.signedIn ? Done({ account: info.account }) : Failed({ error: 'The sign-in ended, but the agent still says you are signed out.' });
	}, Effect.catchDefect(defect => Effect.logError('A sign-in failed:', defect).pipe(Effect.as(Failed({ error: messageOf(defect) })))), Effect.catch(error => Effect.logWarning('A sign-in failed:', Cause.fail(error)).pipe(Effect.as(Failed({ error: error.message })))));

	const cancel = Effect.suspend(() => {
		const ending = attempt;
		attempt = undefined;
		host.changed(idle);
		// What follows a sign-in that worked goes on.
		return ending?.fiber && !over(ending) ? Fiber.interrupt(ending.fiber) : Effect.void;
	});

	const start = Effect.fn('SignIn.start')(function* (agent: SigningAgent, way?: string) {
		if (attempt && attempt.agent.id !== agent.id) {
			yield* cancel;
		}
		let own = attempt;
		if (!own || over(own)) {
			const { ways } = agent.signIn, { args } = ways.find(each => each.id === way) ?? ways[0];
			const next: Attempt = { agent, stage: Starting(), output: '' };
			own = attempt = next;
			host.changed(stateOf(next));
			next.fiber = yield* run(next, args).pipe(
				Effect.flatMap(stage => {
					move(next, stage);
					return $is('Done')(stage) ? host.done : Effect.void;
				}),
				Effect.forkIn(scope));
		}
		if (own.fiber) {
			yield* Fiber.await(own.fiber);
		}
		return attempt === own ? stateOf(own) : idle;
	});

	const submit = (text: string) => {
		const code = text.trim(), stage = attempt?.stage;
		// Two halves on one printable line: anything more could answer a question the user does not see.
		if (!attempt || !stage || !$is('Waiting')(stage) || code.length > maxCode || !/^[!-~]+$/.test(code) || !/^[^#]+#[^#]+$/.test(code)) {
			return false;
		}
		const { child, link } = stage;
		attempt.output = '';
		child.stdin.write(`${code}\n`);
		move(attempt, Sent({ child, link }));
		return true;
	};

	const signIn: SignIn = {
		get state() { return attempt ? stateOf(attempt) : idle; },
		get link() { return attempt?.stage._tag === 'Waiting' ? attempt.stage.link : undefined; },
		get pid() { return attempt && 'child' in attempt.stage ? attempt.stage.child.pid : undefined; },
		start, submit, cancel,
	};
	return signIn;
});

/** Why the command failed, in its own words but without its links. */
function reason(output: string) {
	const line = plain(output).split('\n').map(each => each.trim()).findLast(each => /fail|error|denied|expired|unknown|invalid/i.test(each));
	return line ? line.replaceAll(/https?:\/\/\S+/g, '').trim().slice(0, 200) : 'The sign-in ended before it was done.';
}
