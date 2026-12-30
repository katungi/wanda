// Starting and ending what an agent runs. A signal to the agent alone leaves its children behind, and some agents ignore it.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { execFile, spawn } from 'node:child_process';
import { Context, Effect, Fiber, Layer, Option, Schedule } from 'effect';
import { AgentClosed, messageOf } from './errors.ts';

const windows = process.platform === 'win32';
/** The extension host has 5 seconds to end, so the force has to come before that. */
const defaultGrace = 3000;

export interface Launch {
	readonly command: string;
	readonly args: ReadonlyArray<string>;
	readonly env: NodeJS.ProcessEnv;
	readonly cwd: string;
}
export type Child = ChildProcessWithoutNullStreams;

export interface StopOptions {
	/** Milliseconds between asking and making it end. */
	readonly grace?: number | undefined;
	/** Spares what the process started. */
	readonly alone?: boolean;
}

/** What a command printed, and whether it ran to its end without an error. Some say something useful and still fail, so both count. */
export interface Output {
	readonly text: string;
	readonly succeeded: boolean;
}

/** Runs a command to its end, or until it takes too long. */
export const output = (command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv, timeout = 10_000, maxBuffer = 1 << 20) => Effect.callback<Output>(resume => {
	const child = execFile(command, args, { env, timeout, maxBuffer }, (error, stdout, stderr) => resume(Effect.succeed({ text: stdout + stderr, succeeded: !error })));
	child.stdin?.end();
	return Effect.sync(() => child.kill());
});

/** How a process ended. A child of it can hold its output open, so what it wrote is waited for only a moment. */
export const exitOf = (child: Child) => {
	const closed = Effect.callback<number | null, AgentClosed>(resume => {
		child.on('error', cause => resume(Effect.fail(new AgentClosed({ message: cause.message, reason: 'spawn', cause }))));
		child.on('close', code => resume(Effect.succeed(code)));
	});
	const exited = Effect.callback<number | null>(resume => { child.on('exit', code => resume(Effect.succeed(code))); });
	return Effect.raceFirst(closed, exited.pipe(Effect.tap(() => Effect.sleep(500))));
};

interface Listed {
	readonly pid: number;
	readonly parent: number;
	readonly group: number;
	readonly started: string;
}

const processes = output('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='], process.env, 2000, 8 << 20).pipe(Effect.map(({ text }) => text.split('\n').flatMap((line): Array<Listed> => {
	const [, pid, parent, group, started] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line) ?? [];
	return started ? [{ pid: Number(pid), parent: Number(parent), group: Number(group), started }] : [];
})));

/** What `pid` started that left its process group, as a shell's background jobs do. */
function strays(all: ReadonlyArray<Listed>, pid: number) {
	const tree = new Set([pid]);
	for (let size = 0; size !== tree.size;) {
		size = tree.size;
		for (const each of all) {
			if (tree.has(each.parent) || each.group === pid) { tree.add(each.pid); }
		}
	}
	return all.filter(each => tree.has(each.pid) && each.group !== pid && each.pid !== pid);
}

/** Whether there was something to signal. */
function signal(pid: number, name: NodeJS.Signals | 0) {
	try {
		return process.kill(pid, name);
	} catch {
		return false;
	}
}

const stopProcess = Effect.fnUntraced(function* (pid: number, { grace = defaultGrace, alone = false }: StopOptions) {
	if (windows) {
		yield* output('taskkill', ['/pid', String(pid), ...alone ? [] : ['/T'], '/F'], process.env, 2000);
		return;
	}
	const others = alone ? [] : strays(yield* processes, pid);
	const target = alone ? pid : -pid;
	signal(target, 'SIGTERM');
	for (const other of others) { signal(other.pid, 'SIGTERM'); }
	const gone = (time: number) => Effect.sync(() => [target, ...others.map(other => other.pid)].some(each => signal(each, 0))).pipe(
		Effect.repeat({ while: left => left, schedule: Schedule.spaced(20) }), Effect.timeoutOption(time), Effect.map(Option.isSome));
	if (yield* gone(grace)) {
		return;
	}
	signal(target, 'SIGKILL');
	if (others.some(other => signal(other.pid, 0))) {
		// The same number can by now be someone else's process, which its start time tells.
		const left = yield* processes;
		for (const other of others) {
			if (left.some(each => each.pid === other.pid && each.started === other.started)) { signal(other.pid, 'SIGKILL'); }
		}
	}
	yield* gone(500);
});

/** The processes Wanda starts. Its scope closes once every one that was asked to end is gone, so the extension host does not exit before. */
export class Processes extends Context.Service<Processes, {
	/** Starts a command that `stopTree` can end together with everything it starts. */
	readonly start: (launch: Launch) => Effect.Effect<Child, AgentClosed>;
	/** Asks a process from `start` and all it started to end, then makes whatever is left end. It goes on when its caller is interrupted. */
	readonly stopTree: (child: { readonly pid?: number | undefined }, options?: StopOptions) => Effect.Effect<void>;
}>()('wanda/Processes') {
	static readonly layer = Layer.effect(Processes, Effect.gen(function* () {
		const stops = new Set<Fiber.Fiber<void>>();
		yield* Effect.addFinalizer(() => Effect.suspend(() => Fiber.awaitAll(stops)));

		const start = Effect.fn('Processes.start')(({ command, args, env, cwd }: Launch) => Effect.try({
			try: (): Child => spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: !windows, windowsHide: true }),
			catch: cause => new AgentClosed({ message: messageOf(cause), reason: 'spawn', cause }),
		}));

		const stopTree = Effect.fn('Processes.stopTree')(function* ({ pid }: { readonly pid?: number | undefined }, options: StopOptions = {}) {
			if (!pid) {
				return;
			}
			const stop = yield* Effect.forkDetach(stopProcess(pid, options));
			stops.add(stop);
			stop.addObserver(() => stops.delete(stop));
			yield* Fiber.await(stop);
		});

		return Processes.of({ start, stopTree });
	}));
}
