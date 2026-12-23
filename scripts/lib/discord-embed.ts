/**
 * Discord Component Embeds: the card Discord shows for a shared link, with link buttons, from a
 * `<script id="discord:component-embed">` in the page's `<head>`. The Open Graph tags stay as
 * the fallback. https://docs.discord.com/developers/link-previews/component-embeds
 *
 * Discord drops the whole embed, without saying so, when any part of it is invalid, so the limits
 * are enforced here.
 */
import { escapeJson } from './html';

/** Limit on the JSON as it appears in the page, `\u003c` escapes included */
export const MAX_EMBED_BYTES = 3000;
const MAX_COMPONENTS = 40;
const MAX_LABEL_LENGTH = 80;
const MAX_URL_LENGTH = 512;
const BUTTONS_PER_ROW = 5;

const COMPONENT = { actionRow: 1, button: 2, textDisplay: 10, mediaGallery: 12, container: 17 };
const LINK_STYLE = 5;

export type EmbedButton = { label: string; url: string };

/**
 * A part of the card, top to bottom. When the card is too big for Discord, blocks with a `drop`
 * number are left out, the highest first, until it fits.
 */
export type EmbedBlock = { drop?: number } & (
	{ text: string } | { image: string; alt: string } | { buttons: EmbedButton[] }
);

export type DiscordEmbed = EmbedBlock[];

type Component = { type: number; components?: Component[]; [key: string]: unknown };

/** Text that Discord's markdown shows as it is */
export function escapeMarkdown(value: string): string {
	return value.replace(/[\\*_~`|[\]<>]/g, '\\$&').replace(/^(\s*)([#>+-])/gm, '$1\\$2');
}

/** A markdown link; previews are off, as the card is already one */
export function markdownLink(label: string, url: string): string {
	return `[${escapeMarkdown(label)}](${url})`;
}

function truncate(value: string, length: number): string {
	return value.length > length ? `${value.slice(0, length - 1).trimEnd()}…` : value;
}

function blockComponents(block: EmbedBlock): Component[] {
	if ('text' in block) {
		return block.text ? [{ type: COMPONENT.textDisplay, content: block.text }] : [];
	}
	if ('image' in block) {
		return [
			{
				type: COMPONENT.mediaGallery,
				items: [{ media: { url: block.image }, description: truncate(block.alt, 1024) }]
			}
		];
	}
	const buttons = block.buttons
		.filter((button) => button.label && button.url.length <= MAX_URL_LENGTH)
		.map(({ label, url }) => ({
			type: COMPONENT.button,
			style: LINK_STYLE,
			label: truncate(label, MAX_LABEL_LENGTH),
			url
		}));
	const rows: Component[] = [];
	for (let index = 0; index < buttons.length; index += BUTTONS_PER_ROW) {
		rows.push({
			type: COMPONENT.actionRow,
			components: buttons.slice(index, index + BUTTONS_PER_ROW)
		});
	}
	return rows;
}

function countComponents(components: Component[]): number {
	return components.reduce(
		(sum, component) => sum + 1 + countComponents(component.components ?? []),
		0
	);
}

/** The embed's JSON, ready for the script tag, or null when even the required blocks don't fit */
export function discordEmbedJson(embed: DiscordEmbed): string | null {
	const blocks = [...embed];
	for (;;) {
		const component = {
			type: COMPONENT.container,
			components: blocks.flatMap(blockComponents)
		};
		const json = escapeJson({ component });
		if (
			component.components.length &&
			Buffer.byteLength(json) <= MAX_EMBED_BYTES &&
			countComponents([component]) <= MAX_COMPONENTS
		) {
			return json;
		}
		const drop = Math.max(0, ...blocks.map((block) => block.drop ?? 0));
		if (!drop) return null;
		blocks.splice(
			blocks.findLastIndex((block) => block.drop === drop),
			1
		);
	}
}
