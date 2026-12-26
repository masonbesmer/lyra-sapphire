import { container } from '@sapphire/framework';
import { ChannelType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { setCommandPermission } from '../../src/lib/config';
import { UserPrecondition as RolePermission } from '../../src/preconditions/RolePermission';
import { buildPrecondition, guildMember, settled } from '../helpers/discord';

/**
 * Runs Sapphire's real `UserPermissions` and `RunIn` preconditions, plus Lyra's `RolePermission`,
 * against the mute and warn commands, so the runtime gate is checked rather than just the
 * slash command's default visibility (which a server admin can override in Integrations).
 */

// The framework's built-in preconditions aren't in its `exports` map; load the same files it registers.
const frameworkRequire = createRequire(__filename);
const CORE = join(dirname(frameworkRequire.resolve('@sapphire/framework')), 'preconditions');
const { CorePrecondition: UserPermissions } = frameworkRequire(join(CORE, 'UserPermissions.cjs'));
const { CorePrecondition: RunIn } = frameworkRequire(join(CORE, 'RunIn.cjs'));

const DIR = join(__dirname, '../../src/commands/Moderation');
const F = PermissionFlagsBits;

const EXPECTED: Record<string, bigint> = {
	warn: F.ModerateMembers,
	timeout: F.ModerateMembers,
	untimeout: F.ModerateMembers,
	note: F.ModerateMembers,
	modlogs: F.ModerateMembers,
	case: F.ModerateMembers,
	warnconfig: F.ManageGuild,
	vmute: F.MuteMembers,
	vdeafen: F.DeafenMembers
};

type Entry = { name: string; context: Record<string, unknown> };
const commands = new Map<string, { name: string; preconditions: { entries: Entry[] } }>();
const userPermissions = buildPrecondition(UserPermissions as never, 'UserPermissions') as any;
const runIn = buildPrecondition(RunIn as never, 'RunIn') as any;
const rolePermission = buildPrecondition(RolePermission, 'RolePermission');

beforeAll(async () => {
	(container as any).logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
	(container as any).client ??= { options: {} };
	for (const name of Object.keys(EXPECTED)) {
		const module = (await import(join(DIR, `${name}.ts`))) as Record<string, new (context: never, options: never) => any>;
		const Ctor = Object.values(module).find((value) => typeof value === 'function')!;
		commands.set(name, new Ctor({ name, path: join(DIR, `${name}.ts`), root: DIR, store: null } as never, {} as never));
	}
});

function entry(name: string, precondition: string): Entry | undefined {
	return commands.get(name)!.preconditions.entries.find((e) => e.name === precondition);
}

function required(name: string): PermissionsBitField {
	return entry(name, 'UserPermissions')!.context.permissions as PermissionsBitField;
}

const asMessage = (bits: bigint) => ({ guild: {}, author: {}, channel: { permissionsFor: () => new PermissionsBitField(bits) } });
const asSlash = (bits: bigint) => ({ guildId: '1', memberPermissions: new PermissionsBitField(bits) });

function allowed(name: string, bits: bigint) {
	const context = { permissions: required(name) };
	const message = settled(userPermissions.messageRun(asMessage(bits), commands.get(name), context)).isOk();
	const slash = settled(userPermissions.chatInputRun(asSlash(bits), commands.get(name), context)).isOk();
	expect(message, `${name}: message and slash forms disagree`).toBe(slash);
	return slash;
}

const MEMBER = F.ViewChannel | F.SendMessages | F.ReadMessageHistory | F.Connect | F.Speak;

describe.each(Object.keys(EXPECTED))('/%s', (name) => {
	it('requires the expected Discord permission at runtime', () => {
		expect(required(name).bitfield).toBe(EXPECTED[name]);
	});

	it('is guild-only for message and slash forms', () => {
		const types = entry(name, 'RunIn')!.context.types as ChannelType[];
		expect(types).not.toContain(ChannelType.DM);
		const dm = { channel: { type: ChannelType.DM } };
		expect(settled(runIn.messageRun(dm, commands.get(name), { types })).isErr()).toBe(true);
	});

	it('denies a regular member', () => {
		expect(allowed(name, MEMBER)).toBe(false);
		expect(allowed(name, 0n)).toBe(false);
	});

	it('allows a member holding exactly that permission', () => {
		expect(allowed(name, MEMBER | EXPECTED[name])).toBe(true);
	});

	it('allows an Administrator', () => {
		expect(allowed(name, F.Administrator)).toBe(true);
	});
});

describe('mute and warn permissions do not overlap', () => {
	it('Moderate Members does not grant voice mute; Mute Members does not grant warn or timeout', () => {
		expect(allowed('vmute', MEMBER | F.ModerateMembers)).toBe(false);
		expect(allowed('warn', MEMBER | F.MuteMembers)).toBe(false);
		expect(allowed('timeout', MEMBER | F.MuteMembers)).toBe(false);
	});

	it('the moderator-level permissions do not grant /warnconfig', () => {
		expect(allowed('warnconfig', MEMBER | F.ModerateMembers | F.MuteMembers | F.KickMembers | F.BanMembers)).toBe(false);
	});
});

describe('/permissions role gates stack on top', () => {
	const roles = (ids: string[]) => guildMember({ roles: { cache: new Map(ids.map((id) => [id, {}])) } });
	const slash = (ids: string[]) =>
		({ member: roles(ids), guildId: 'gate-guild', options: { getSubcommandGroup: () => null, getSubcommand: () => null } }) as never;

	it('a gate on warn shuts out a moderator without the role', () => {
		setCommandPermission('gate-guild', 'warn', 'mods');
		expect(settled(rolePermission.chatInputRun(slash([]), { name: 'warn' } as never)).isErr()).toBe(true);
		expect(settled(rolePermission.chatInputRun(slash(['mods']), { name: 'warn' } as never)).isOk()).toBe(true);
		// Ungated commands in the same guild are unaffected.
		expect(settled(rolePermission.chatInputRun(slash([]), { name: 'timeout' } as never)).isOk()).toBe(true);
	});
});
