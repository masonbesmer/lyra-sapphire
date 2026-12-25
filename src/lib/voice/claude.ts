/**
 * The conversational brain: anything the grammar can't place goes to Claude, which answers and
 * acts through the same actions the grammar dispatches — play, skip, volume, timers, weather.
 *
 * Plain `fetch` against the Messages API rather than the SDK, like the Gemini client: one
 * endpoint, a stubbable global in tests, and no new native-adjacent dependency in the image.
 *
 * Never throws: it runs on the utterance path, so a failed call costs one answer.
 */

import { container } from '@sapphire/framework';
import type { ActionResult } from '../musicActions';
import { formatDate, formatTime, resolveTimeZone } from './clock';
import type { Intent, ParsedIntent, Slots } from './intents';

const API_URL = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2023-06-01';
export const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-5';
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_TOKENS = 1024;
/** Tool round trips per utterance. Past this the speaker has waited too long anyway. */
const MAX_STEPS = 6;
const WEB_SEARCH_MAX_USES = 3;
const ANSWER_MAX = 600;
/** Follow-ups ("and tomorrow?") only make sense shortly after the question they follow. */
const MEMORY_TTL_MS = 3 * 60 * 1000;
const MEMORY_TURNS = 6;

// ── Wire types (the subset used) ────────────────────────────────────────────

interface TextBlock {
	type: 'text';
	text: string;
	citations?: Array<{ url?: string }> | null;
}
interface ToolUseBlock {
	type: 'tool_use';
	id: string;
	name: string;
	input: Record<string, unknown>;
}
interface ToolResultBlock {
	type: 'tool_result';
	tool_use_id: string;
	content: string;
	is_error?: boolean;
}
/** Server tool blocks (web search) are passed back untouched, so their shape is opaque here. */
type OtherBlock = { type: string; [key: string]: unknown };
type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | OtherBlock;

interface Message {
	role: 'user' | 'assistant';
	content: string | ContentBlock[];
}

interface MessagesResponse {
	content?: ContentBlock[];
	stop_reason?: string | null;
}

// ── Configuration ───────────────────────────────────────────────────────────

function apiKey(): string {
	return process.env.ANTHROPIC_API_KEY?.trim() ?? '';
}

export function claudeModel(): string {
	return process.env.CLAUDE_MODEL?.trim() || DEFAULT_CLAUDE_MODEL;
}

/**
 * True when Claude should answer in this guild: a key is set and, when `CLAUDE_GUILD_IDS` is,
 * the guild is on it. The key is the operator's, billed to their account, so the allowlist is
 * what keeps another server the bot was invited to from spending it.
 */
export function claudeConfigured(guildId: string): boolean {
	if (!apiKey()) return false;
	const allowed = (process.env.CLAUDE_GUILD_IDS ?? '')
		.split(',')
		.map((id) => id.trim())
		.filter(Boolean);
	return allowed.length === 0 || allowed.includes(guildId);
}

function webSearchEnabled(): boolean {
	return !/^(0|false|off|no)$/i.test(process.env.CLAUDE_WEB_SEARCH?.trim() ?? '');
}

// ── Tools ───────────────────────────────────────────────────────────────────

interface ToolDefinition {
	name: string;
	description: string;
	input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
	/** Maps the model's input onto the grammar's intent and slots, so both paths run one code path. */
	toIntent: (input: Record<string, unknown>) => { intent: Intent; slots: Slots };
}

const NO_INPUT = { type: 'object', properties: {} } as const;
const PLACE = { type: 'string', description: 'A place name such as "Chicago" or "Tokyo, Japan". Omit for the home location.' };

function str(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function int(value: unknown): number | undefined {
	const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
	return Number.isFinite(n) ? Math.round(n) : undefined;
}

function seconds(value: unknown): string | undefined {
	const n = int(value);
	return n === undefined || n <= 0 ? undefined : String(n * 1000);
}

const TOOLS: ToolDefinition[] = [
	{
		name: 'play_music',
		description: "Search for a song, artist, album or URL and play it (or add it to the queue) in the speaker's voice channel.",
		input_schema: { type: 'object', properties: { query: { type: 'string', description: 'What to search for.' } }, required: ['query'] },
		toIntent: (input) => ({ intent: 'play', slots: { query: str(input.query) ?? '' } })
	},
	{ name: 'skip_track', description: 'Skip the current track.', input_schema: NO_INPUT, toIntent: () => ({ intent: 'skip', slots: {} }) },
	{ name: 'pause_music', description: 'Pause playback.', input_schema: NO_INPUT, toIntent: () => ({ intent: 'pause', slots: {} }) },
	{ name: 'resume_music', description: 'Resume paused playback.', input_schema: NO_INPUT, toIntent: () => ({ intent: 'resume', slots: {} }) },
	{
		name: 'stop_music',
		description: 'Stop playback, clear the queue and disconnect the music player.',
		input_schema: NO_INPUT,
		toIntent: () => ({ intent: 'stop', slots: {} })
	},
	{
		name: 'set_volume',
		description: 'Set the music volume to an exact level.',
		input_schema: { type: 'object', properties: { level: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['level'] },
		toIntent: (input) => ({ intent: 'volume_set', slots: { n: String(int(input.level) ?? '') } })
	},
	{
		name: 'adjust_volume',
		description: 'Turn the music up or down one step.',
		input_schema: { type: 'object', properties: { direction: { type: 'string', enum: ['up', 'down'] } }, required: ['direction'] },
		toIntent: (input) => ({ intent: 'volume_rel', slots: { dir: input.direction === 'up' ? 'up' : 'down' } })
	},
	{ name: 'shuffle_queue', description: 'Shuffle the queue.', input_schema: NO_INPUT, toIntent: () => ({ intent: 'shuffle', slots: {} }) },
	{
		name: 'now_playing',
		description: 'Say what is playing right now.',
		input_schema: NO_INPUT,
		toIntent: () => ({ intent: 'nowplaying', slots: {} })
	},
	{ name: 'show_queue', description: 'List what is coming up next.', input_schema: NO_INPUT, toIntent: () => ({ intent: 'queue', slots: {} }) },
	{
		name: 'get_time',
		description: 'The current local time, at home or in a named place.',
		input_schema: { type: 'object', properties: { place: PLACE } },
		toIntent: (input) => ({ intent: 'time', slots: { place: str(input.place) } })
	},
	{
		name: 'set_timer',
		description: 'Start a countdown timer for the speaker. Rings in the voice channel when it ends. Up to 24 hours.',
		input_schema: { type: 'object', properties: { seconds: { type: 'integer', minimum: 1 } }, required: ['seconds'] },
		toIntent: (input) => ({ intent: 'timer_set', slots: { ms: seconds(input.seconds) } })
	},
	{
		name: 'set_alarm',
		description:
			'Set an alarm for the speaker within the next 24 hours, either at a clock time (hour, minute) or after a delay (in_seconds). Give one or the other.',
		input_schema: {
			type: 'object',
			properties: {
				hour: { type: 'integer', minimum: 0, maximum: 23, description: '24-hour clock hour.' },
				minute: { type: 'integer', minimum: 0, maximum: 59 },
				tomorrow: { type: 'boolean', description: 'True when the speaker said tomorrow.' },
				in_seconds: { type: 'integer', minimum: 1 }
			}
		},
		toIntent: (input) => {
			const hour = int(input.hour);
			if (hour === undefined) return { intent: 'alarm_set', slots: { ms: seconds(input.in_seconds) } };
			// A 24-hour hour carries its own meridiem, which `nextAlarmTime` reads from the hour.
			return {
				intent: 'alarm_set',
				slots: {
					h: String(hour),
					m: String(int(input.minute) ?? 0),
					meridiem: hour >= 12 ? 'pm' : 'am',
					day: input.tomorrow === true ? 'tomorrow' : undefined
				}
			};
		}
	},
	{
		name: 'cancel_timers',
		description: "Cancel all of the speaker's timers, or all of their alarms.",
		input_schema: { type: 'object', properties: { kind: { type: 'string', enum: ['timer', 'alarm'] } }, required: ['kind'] },
		toIntent: (input) => ({ intent: 'timer_cancel', slots: { kind: input.kind === 'alarm' ? 'alarm' : 'timer' } })
	},
	{
		name: 'list_timers',
		description: "How long is left on the speaker's timers and alarms.",
		input_schema: NO_INPUT,
		toIntent: () => ({ intent: 'timer_status', slots: {} })
	},
	{
		name: 'current_weather',
		description: "Current conditions and today's high and low.",
		input_schema: { type: 'object', properties: { place: PLACE } },
		toIntent: (input) => ({ intent: 'weather_current', slots: { place: str(input.place) } })
	},
	{
		name: 'weather_forecast',
		description: 'The forecast for one day, the weekend, or the next three days ("week").',
		input_schema: {
			type: 'object',
			properties: {
				place: PLACE,
				day: {
					type: 'string',
					enum: ['today', 'tomorrow', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'weekend', 'week']
				}
			}
		},
		toIntent: (input) => ({ intent: 'weather_forecast', slots: { place: str(input.place), day: str(input.day) } })
	}
];

const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

/** The tool list as sent on the wire. Exported for tests. */
export function toolPayload(): unknown[] {
	const tools: unknown[] = TOOLS.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
	if (webSearchEnabled()) tools.push({ type: 'web_search_20250305', name: 'web_search', max_uses: WEB_SEARCH_MAX_USES });
	return tools;
}

/** Maps one tool call onto a grammar intent. Null for a tool this side doesn't define. */
export function toolIntent(name: string, input: Record<string, unknown>, transcript: string): ParsedIntent | null {
	const tool = TOOLS_BY_NAME.get(name);
	if (!tool) return null;
	const { intent, slots } = tool.toIntent(input ?? {});
	return { intent, slots, confidence: 1, normalised: transcript };
}

function systemPrompt(speaker: string): string {
	const { zone } = resolveTimeZone();
	const now = new Date();
	return [
		'You are Lyra, a voice assistant living in a Discord voice channel. People wake you with a wake word and speak; a speech recognizer transcribes them, so expect small transcription errors and guess the obvious meaning.',
		`You are talking to ${speaker}. It is ${formatDate(now, zone)}, ${formatTime(now, zone)} (${zone}).`,
		'Use the tools to actually do things: play music, control playback and volume, set timers and alarms, check the time and weather. Never claim you did something a tool did not confirm. If a tool reports an error, say so plainly.',
		'Use web search for current facts, news, scores and anything you are unsure of.',
		'Your reply is read aloud by text to speech. Answer in one to three short, natural sentences. No markdown, lists, emoji or URLs. Spell out units.',
		'If the request is unclear, ask one short question back.'
	].join('\n');
}

// ── Conversation memory ─────────────────────────────────────────────────────

interface Memory {
	messages: Message[];
	updatedAt: number;
}

const memories = new Map<string, Memory>();

function recall(key: string): Message[] {
	const memory = memories.get(key);
	if (!memory) return [];
	if (Date.now() - memory.updatedAt > MEMORY_TTL_MS) {
		memories.delete(key);
		return [];
	}
	return [...memory.messages];
}

/** Text turns only: tool calls and search results stay out of memory to keep follow-ups cheap. */
function remember(key: string, question: string, answer: string): void {
	const messages = [...recall(key), { role: 'user' as const, content: question }, { role: 'assistant' as const, content: answer }];
	memories.set(key, { messages: messages.slice(-MEMORY_TURNS * 2), updatedAt: Date.now() });
}

export function forgetConversations(guildId?: string): void {
	if (!guildId) return memories.clear();
	for (const key of memories.keys()) if (key.startsWith(`${guildId}:`)) memories.delete(key);
}

// ── The loop ────────────────────────────────────────────────────────────────

export interface ClaudeContext {
	guildId: string;
	userId: string;
	speakerName: string;
	transcript: string;
	/** Runs one intent as the speaker, permission gates included. */
	execute: (parsed: ParsedIntent) => Promise<ActionResult<unknown>>;
}

export interface ClaudeAnswer {
	answer: string;
	/** A source link from web search, for the text form of the reply. */
	url?: string;
	/** The intents Claude ran, for the command log. */
	actions: Intent[];
}

/** Strips the markdown a model adds anyway, since the answer is spoken verbatim. */
function plain(text: string): string {
	const flat = text
		.replace(/[*_`#>]+/g, '')
		.replace(/\[(.+?)\]\(.+?\)/g, '$1')
		.replace(/\s+/g, ' ')
		.trim();
	return flat.length > ANSWER_MAX ? `${flat.slice(0, ANSWER_MAX).replace(/\s\S*$/, '')}…` : flat;
}

async function call(messages: Message[], system: string): Promise<MessagesResponse | 'error'> {
	const model = claudeModel();
	try {
		const response = await fetch(API_URL, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-api-key': apiKey(), 'anthropic-version': API_VERSION },
			body: JSON.stringify({ model, max_tokens: MAX_TOKENS, system, tools: toolPayload(), messages }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
		if (!response.ok) {
			// The error body names the model or limit at fault; it never echoes the key.
			const detail = (await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 400);
			container.logger.warn(`[voice/claude] ${model} returned ${response.status}: ${detail}`);
			return 'error';
		}
		return (await response.json()) as MessagesResponse;
	} catch (error) {
		container.logger.warn(`[voice/claude] request failed: ${String(error)}`);
		return 'error';
	}
}

async function runTool(block: ToolUseBlock, context: ClaudeContext, actions: Intent[]): Promise<ToolResultBlock> {
	const parsed = toolIntent(block.name, block.input, context.transcript);
	if (!parsed) return { type: 'tool_result', tool_use_id: block.id, content: `Unknown tool ${block.name}.`, is_error: true };
	actions.push(parsed.intent);
	let result: ActionResult<unknown>;
	try {
		result = await context.execute(parsed);
	} catch (error) {
		container.logger.error(`[voice/claude] ${block.name} failed: ${String(error)}`);
		result = { ok: false, error: 'that failed on the bot side.', code: 'internal' };
	}
	return result.ok
		? { type: 'tool_result', tool_use_id: block.id, content: result.message || 'Done.' }
		: { type: 'tool_result', tool_use_id: block.id, content: `Error (${result.code}): ${result.error}`, is_error: true };
}

/**
 * Answers one utterance, running whatever tools Claude asks for along the way. Null when it
 * said nothing, `'error'` when the API could not be reached.
 */
export async function askClaude(context: ClaudeContext): Promise<ClaudeAnswer | null | 'error'> {
	const key = `${context.guildId}:${context.userId}`;
	const system = systemPrompt(context.speakerName);
	const messages: Message[] = [...recall(key), { role: 'user', content: context.transcript }];
	const actions: Intent[] = [];
	let url: string | undefined;
	let answer = '';

	for (let step = 0; step < MAX_STEPS; step++) {
		const response = await call(messages, system);
		if (response === 'error') return 'error';
		const content = response.content ?? [];

		// Only the final turn's text is the answer: earlier text is narration ("let me check").
		const texts = content.filter((block): block is TextBlock => block.type === 'text');
		answer = texts.map((block) => block.text).join(' ');
		url ??= texts.flatMap((block) => block.citations ?? []).find((citation) => citation.url)?.url;

		// Server-side web search can pause a long turn; sending it back as-is resumes it.
		if (response.stop_reason === 'pause_turn') {
			messages.push({ role: 'assistant', content });
			continue;
		}
		if (response.stop_reason !== 'tool_use') break;

		messages.push({ role: 'assistant', content });
		const calls = content.filter((block): block is ToolUseBlock => block.type === 'tool_use');
		// One at a time, in order: "pause and turn it down" must not race on the player.
		const results: ToolResultBlock[] = [];
		for (const block of calls) results.push(await runTool(block, context, actions));
		messages.push({ role: 'user', content: results });
		answer = '';
	}

	const spoken = plain(answer);
	if (!spoken) return actions.length ? { answer: 'Done.', url, actions } : null;
	remember(key, context.transcript, spoken);
	return { answer: spoken, url, actions };
}
