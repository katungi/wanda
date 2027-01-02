import { expect, it } from '@effect/vitest';
import type { AgentInfo } from '../src/agents.ts';
import { choiceAfterLook } from '../src/pages/agent-choice.ts';

const agent = (id: string, more: Partial<AgentInfo> = {}): AgentInfo => ({ id, name: id, plan: '', signIn: false, installed: true, ...more });

it('the setup page starts on the agent that is ready, and only at its first look', () => {
	const found = [agent('absent', { installed: false }), agent('old', { outdated: true, signedIn: true }), agent('signed-out'), agent('ready', { signedIn: true })];
	const first = { chosen: undefined, looked: false, agents: [] };
	expect(choiceAfterLook(first, found)?.id).toBe('ready');
	expect(choiceAfterLook(first, found.slice(0, 3))?.id).toBe('signed-out');
	expect(choiceAfterLook(first, found.slice(0, 2))).toBeUndefined();
	expect(choiceAfterLook({ ...first, looked: true }, found)).toBeUndefined();
});

it('the setup page tells its choice again only when that agent can be used at last, so one made in the chat stays', () => {
	const absent = [agent('a', { installed: false }), agent('b')], installed = [agent('a'), agent('b')];
	expect(choiceAfterLook({ chosen: 'a', looked: true, agents: absent }, installed)?.id).toBe('a');
	expect(choiceAfterLook({ chosen: 'a', looked: true, agents: absent }, absent)).toBeUndefined();
	expect(choiceAfterLook({ chosen: 'a', looked: true, agents: installed }, installed)).toBeUndefined();
	// The choice of an earlier window, which the extension told the page itself.
	expect(choiceAfterLook({ chosen: 'a', looked: false, agents: [] }, installed)).toBeUndefined();
});
