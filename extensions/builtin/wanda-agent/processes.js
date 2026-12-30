'use strict';
// Starting and ending what an agent runs. A signal to the agent alone leaves its children behind, and some agents ignore it.
const { execFile, spawn } = require('node:child_process');

const windows = process.platform === 'win32';
/** The extension host has 5 seconds to end, so the force has to come before that. */
const defaultGrace = 3000;

/** Starts a command that `stopTree` can end together with everything it starts. */
function start({ command, args, env, cwd }) {
	return spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: !windows, windowsHide: true });
}

const run = (command, args) => new Promise(resolve => { execFile(command, args, { maxBuffer: 8 << 20, timeout: 2000 }, (error, stdout) => resolve(error ? '' : stdout)); });

/** @returns {Promise<{pid: number, parent: number, group: number, started: string}[]>} */
async function processes() {
	return (await run('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='])).split('\n').map(line => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line)).filter(Boolean)
		.map(([, pid, parent, group, started]) => ({ pid: Number(pid), parent: Number(parent), group: Number(group), started }));
}

/** What `pid` started that left its process group, as a shell's background jobs do. */
function strays(all, pid) {
	const tree = new Set([pid]);
	for (let size = 0; size !== tree.size;) {
		size = tree.size;
		all.forEach(each => { if (tree.has(each.parent) || each.group === pid) { tree.add(each.pid); } });
	}
	return all.filter(each => tree.has(each.pid) && each.group !== pid && each.pid !== pid);
}

/** Whether there was something to signal. */
function signal(pid, name) {
	try {
		return process.kill(pid, name);
	} catch {
		return false;
	}
}

const stops = new Set();

/** Asks a process from `start` and all it started to end, then makes whatever is left end. `alone` spares what it started. */
function stopTree({ pid }, grace = defaultGrace, alone = false) {
	const stop = pid ? stopProcess(pid, grace, alone) : Promise.resolve();
	stops.add(stop);
	return stop.finally(() => stops.delete(stop));
}

/** Resolves once every `stopTree` is through, so the extension host does not exit before a process was made to end. */
const stopsDone = () => Promise.allSettled(stops);

async function stopProcess(pid, grace, alone) {
	if (windows) {
		await run('taskkill', ['/pid', String(pid), ...alone ? [] : ['/T'], '/F']);
		return;
	}
	const others = alone ? [] : strays(await processes(), pid);
	const target = alone ? pid : -pid;
	signal(target, 'SIGTERM');
	others.forEach(other => signal(other.pid, 'SIGTERM'));
	const gone = async time => {
		for (const deadline = Date.now() + time; [target, ...others.map(other => other.pid)].some(each => signal(each, 0));) {
			if (Date.now() >= deadline) {
				return false;
			}
			await new Promise(resolve => { setTimeout(resolve, 20); });
		}
		return true;
	};
	if (await gone(grace)) {
		return;
	}
	signal(target, 'SIGKILL');
	if (others.some(other => signal(other.pid, 0))) {
		// The same number can by now be someone else's process, which its start time tells.
		const left = await processes();
		others.filter(other => left.some(each => each.pid === other.pid && each.started === other.started)).forEach(other => signal(other.pid, 'SIGKILL'));
	}
	await gone(500);
}

module.exports = { start, stopTree, stopsDone };
