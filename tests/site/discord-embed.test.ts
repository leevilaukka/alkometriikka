import { describe, expect, it } from 'bun:test';
import {
	discordEmbedJson,
	escapeMarkdown,
	MAX_EMBED_BYTES,
	type DiscordEmbed
} from '../../scripts/lib/discord-embed';

const button = (index: number) => ({ label: `B${index}`, url: `https://a.fi/${index}` });

describe('discordEmbedJson', () => {
	it('wraps the blocks in a container, five buttons to a row', () => {
		const json = discordEmbedJson([
			{ text: '## <b>' },
			{ buttons: Array.from({ length: 6 }, (_, index) => button(index)) }
		])!;
		expect(json).not.toContain('<');
		const { component } = JSON.parse(json);
		expect(component.type).toBe(17);
		expect(component.components.map((item: { type: number }) => item.type)).toEqual([10, 1, 1]);
		expect(component.components[1].components).toHaveLength(5);
		expect(component.components[1].components[0]).toEqual({
			type: 2,
			style: 5,
			label: 'B0',
			url: 'https://a.fi/0'
		});
	});

	it('leaves out the highest-numbered droppable blocks until the card fits', () => {
		const long = 'ä'.repeat(1000);
		const json = discordEmbedJson([
			{ text: 'keep' },
			{ text: `first ${long}`, drop: 1 },
			{ text: `second ${long}`, drop: 2 }
		])!;
		expect(Buffer.byteLength(json)).toBeLessThanOrEqual(MAX_EMBED_BYTES);
		expect(json).toContain('first');
		expect(json).not.toContain('second');
	});

	it('gives up when the required blocks alone are over a limit', () => {
		expect(discordEmbedJson([{ text: 'x'.repeat(MAX_EMBED_BYTES) }])).toBeNull();
		const embed: DiscordEmbed = [{ buttons: Array.from({ length: 40 }, (_, i) => button(i)) }];
		expect(discordEmbedJson(embed)).toBeNull();
	});

	it('escapes markdown in names', () => {
		expect(escapeMarkdown('#1 [Extra] *Dry*_')).toBe('\\#1 \\[Extra\\] \\*Dry\\*\\_');
	});
});
