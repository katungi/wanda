// Which agent the setup page chooses by itself. Without the page, so the tests can ask it too.
import type { AgentInfo } from '../agents.ts';

export const usable = (agent: AgentInfo | undefined) => !!agent?.installed && !agent.outdated;

/** What the page knew when a new look at the computer came in. */
interface Known {
	readonly chosen: string | undefined;
	/** Whether the computer was looked at before. */
	readonly looked: boolean;
	readonly agents: ReadonlyArray<AgentInfo>;
}
/**
 * The agent to tell the extension about after a new look, if any: the first time the one that is ready to use, later the chosen one
 * once it can be used. Every other look is silent, because the user can have chosen another one in the chat since.
 */
export function choiceAfterLook({ chosen, looked, agents }: Known, found: ReadonlyArray<AgentInfo>) {
	if (!chosen) {
		return looked ? undefined : found.find(agent => usable(agent) && agent.signedIn) ?? found.find(usable);
	}
	const before = agents.find(({ id }) => id === chosen), now = found.find(({ id }) => id === chosen);
	return before && !usable(before) && usable(now) ? now : undefined;
}
