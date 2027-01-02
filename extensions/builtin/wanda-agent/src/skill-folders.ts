import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { file } from './files.ts';

const skillsIn = (folder: string) => file(() => fs.readdir(folder)).pipe(
	Effect.flatMap(names => Effect.filter(names, name => file(() => fs.access(path.join(folder, name, 'SKILL.md'))).pipe(Effect.as(true), Effect.orElseSucceed(() => false)), { concurrency: 16 })),
	Effect.orElseSucceed((): ReadonlyArray<string> => []));

/**
 * The names of the skills that are installed for any agent, here and for the user.
 * An agent reads only its own folders, so this tells a skill it lacks from a word that is none.
 */
export const installedSkills = Effect.fn('installedSkills')(function* (cwd: string | undefined, home: string = os.homedir()) {
	const folders = [home, ...cwd ? [cwd] : []].flatMap(root => ['.claude', '.codex', '.agents'].map(name => path.join(root, name, 'skills')));
	const found = yield* Effect.forEach(folders, skillsIn, { concurrency: 'unbounded' });
	return [...new Set(found.flat())].toSorted();
});
