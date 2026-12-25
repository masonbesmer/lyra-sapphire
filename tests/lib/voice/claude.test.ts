import { container } from '@sapphire/framework';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askClaude, claudeConfigured, forgetConversations, toolIntent, toolPayload, type ClaudeContext } from '../../../src/lib/voice/claude';

interface Sent {
	headers: Record<string, string>;
	body: { model: string; messages: Array<{ role: string; content: unknown }>; tools: Array<{ name: string; type?: string }> };
}

let sent: Sent[];
let replies: Array<() => Response>;

function json(body: unknown, status = 200): () => Response {
	return () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function context(overrides: Partial<ClaudeContext> = {}): ClaudeContext {
	return {
		guildId: 'g1',
		userId: 'u1',
		speakerName: 'Speaker',
		transcript: 'put on some lofi and turn it down',
		execute: vi.fn(async () => ({ ok: true as const, message: 'done.', data: undefined })),
		...overrides
	};
}

beforeEach(() => {
	sent = [];
	replies = [];
	forgetConversations();
	(container as any).logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
	vi.stubEnv('ANTHROPIC_API_KEY', 'sk-test');
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_input: string, init: RequestInit) => {
			sent.push({ headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
			const next = replies.shift();
			if (!next) throw new Error('unexpected request');
			return next();
		})
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe('claudeConfigured', () => {
	it('is off without a key', () => {
		vi.stubEnv('ANTHROPIC_API_KEY', '');
		expect(claudeConfigured('g1')).toBe(false);
	});

	it('is on for every guild when no allowlist is set', () => {
		expect(claudeConfigured('anything')).toBe(true);
	});

	it('honours the guild allowlist', () => {
		vi.stubEnv('CLAUDE_GUILD_IDS', ' g1 , g2');
		expect(claudeConfigured('g2')).toBe(true);
		expect(claudeConfigured('g3')).toBe(false);
	});
});

describe('tools', () => {
	it('includes web search unless turned off', () => {
		expect(toolPayload()).toContainEqual(expect.objectContaining({ name: 'web_search' }));
		vi.stubEnv('CLAUDE_WEB_SEARCH', 'false');
		expect(toolPayload()).not.toContainEqual(expect.objectContaining({ name: 'web_search' }));
	});

	it('maps tool calls onto grammar intents and slots', () => {
		expect(toolIntent('play_music', { query: 'lofi' }, 't')).toMatchObject({ intent: 'play', slots: { query: 'lofi' } });
		expect(toolIntent('set_volume', { level: 30 }, 't')).toMatchObject({ intent: 'volume_set', slots: { n: '30' } });
		expect(toolIntent('adjust_volume', { direction: 'down' }, 't')).toMatchObject({ intent: 'volume_rel', slots: { dir: 'down' } });
		expect(toolIntent('set_timer', { seconds: 90 }, 't')).toMatchObject({ intent: 'timer_set', slots: { ms: '90000' } });
		expect(toolIntent('set_alarm', { in_seconds: 60 }, 't')).toMatchObject({ intent: 'alarm_set', slots: { ms: '60000' } });
		expect(toolIntent('set_alarm', { hour: 19, minute: 30, tomorrow: true }, 't')).toMatchObject({
			intent: 'alarm_set',
			slots: { h: '19', m: '30', meridiem: 'pm', day: 'tomorrow' }
		});
		expect(toolIntent('set_alarm', { hour: 7 }, 't')).toMatchObject({ slots: { h: '7', m: '0', meridiem: 'am' } });
		expect(toolIntent('cancel_timers', { kind: 'alarm' }, 't')).toMatchObject({ intent: 'timer_cancel', slots: { kind: 'alarm' } });
		expect(toolIntent('weather_forecast', { place: 'Tokyo', day: 'weekend' }, 't')).toMatchObject({
			intent: 'weather_forecast',
			slots: { place: 'Tokyo', day: 'weekend' }
		});
		expect(toolIntent('nope', {}, 't')).toBeNull();
	});
});

describe('askClaude', () => {
	it('answers plainly, with the key and version headers', async () => {
		replies.push(json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'It is **sunny** today.' }] }));
		const answer = await askClaude(context({ transcript: 'how is it' }));
		expect(answer).toEqual({ answer: 'It is sunny today.', url: undefined, actions: [] });
		expect(sent[0].headers).toMatchObject({ 'x-api-key': 'sk-test', 'anthropic-version': '2023-06-01' });
		expect(sent[0].body.model).toBe('claude-sonnet-5-5');
	});

	it('uses CLAUDE_MODEL when set', async () => {
		vi.stubEnv('CLAUDE_MODEL', 'claude-haiku-5-5');
		replies.push(json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Hi.' }] }));
		await askClaude(context());
		expect(sent[0].body.model).toBe('claude-haiku-5-5');
	});

	it('runs tool calls in order and feeds the results back', async () => {
		const execute = vi.fn(async () => ({ ok: true as const, message: 'volume set to 30.', data: undefined }));
		replies.push(
			json({
				stop_reason: 'tool_use',
				content: [
					{ type: 'text', text: 'On it.' },
					{ type: 'tool_use', id: 't1', name: 'play_music', input: { query: 'lofi' } },
					{ type: 'tool_use', id: 't2', name: 'set_volume', input: { level: 30 } }
				]
			}),
			json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Playing lofi at thirty percent.' }] })
		);

		const answer = await askClaude(context({ execute }));

		expect(execute.mock.calls.map(([parsed]: any) => parsed.intent)).toEqual(['play', 'volume_set']);
		expect(answer).toEqual({ answer: 'Playing lofi at thirty percent.', url: undefined, actions: ['play', 'volume_set'] });
		const results = sent[1].body.messages.at(-1)!;
		expect(results.role).toBe('user');
		expect(results.content).toEqual([
			{ type: 'tool_result', tool_use_id: 't1', content: 'volume set to 30.' },
			{ type: 'tool_result', tool_use_id: 't2', content: 'volume set to 30.' }
		]);
	});

	it('reports a refused or failed action to Claude as a tool error', async () => {
		const execute = vi.fn(async () => ({ ok: false as const, error: 'the speaker needs the DJ role for that.', code: 'bad_input' as const }));
		replies.push(
			json({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'skip_track', input: {} }] }),
			json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'You need the DJ role to skip.' }] })
		);
		await askClaude(context({ execute }));
		expect(sent[1].body.messages.at(-1)!.content).toEqual([
			{ type: 'tool_result', tool_use_id: 't1', content: 'Error (bad_input): the speaker needs the DJ role for that.', is_error: true }
		]);
	});

	it('resumes a paused turn and picks up a search citation', async () => {
		replies.push(
			json({ stop_reason: 'pause_turn', content: [{ type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'score' } }] }),
			json({
				stop_reason: 'end_turn',
				content: [{ type: 'text', text: 'They won three to one.', citations: [{ url: 'https://example.com/score' }] }]
			})
		);
		const answer = await askClaude(context());
		expect(answer).toMatchObject({ answer: 'They won three to one.', url: 'https://example.com/score' });
		expect(sent[1].body.messages.at(-1)).toMatchObject({ role: 'assistant' });
	});

	it('remembers the last exchange for a follow-up', async () => {
		replies.push(
			json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sunny in Chicago.' }] }),
			json({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Rain tomorrow.' }] })
		);
		await askClaude(context({ transcript: 'weather in chicago' }));
		await askClaude(context({ transcript: 'and tomorrow' }));
		expect(sent[1].body.messages).toEqual([
			{ role: 'user', content: 'weather in chicago' },
			{ role: 'assistant', content: 'Sunny in Chicago.' },
			{ role: 'user', content: 'and tomorrow' }
		]);
	});

	it('returns error on an API failure without throwing', async () => {
		replies.push(json({ error: { message: 'overloaded' } }, 529));
		expect(await askClaude(context())).toBe('error');
	});

	it('returns null when Claude says nothing and did nothing', async () => {
		replies.push(json({ stop_reason: 'end_turn', content: [] }));
		expect(await askClaude(context())).toBeNull();
	});
});
