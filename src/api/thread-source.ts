/**
 * Thread sources: comment threads another plugin keeps in its own format, which the
 * review sidebar draws beside CriticMarkup threads and whose actions it hands back.
 *
 * Relay Comments never reads or writes a source's markup. A source gives its threads
 * for a note, anchored on ranges of the note's text, and performs every action on
 * them; the sidebar only presents them.
 */

export interface SourceComment {
	id: string;
	/** The comment this one answers; null for a thread's first comment. */
	parentId: string | null;
	/**
	 * How far the sidebar indents the comment: 0 for a thread's first comment, its parent's
	 * level for an only reply, one more than its parent's for each reply of a comment with
	 * several. So a back-and-forth stays flat, and a thread indents only where it branches;
	 * the sidebar draws branch lines there (`src/ui/source-branches.ts`).
	 */
	level: number;
	/** The name shown when `authorId` resolves to no identity. */
	author: string;
	/** Resolved to a name, picture and colour, as a CriticMarkup `authorId` is. */
	authorId?: string;
	/** ISO 8601. */
	timestamp?: string;
	/** Markdown. */
	body: string;
	resolved: boolean;
	unread: boolean;
	/** The part of the parent's body this comment is about. */
	quote?: string;
}

export interface SourceAnchor {
	/** Offsets in the note's text, as the editor holds it. */
	from: number;
	to: number;
}

export interface SourceThread {
	id: string;
	/** null for an orphan, a thread whose anchored text is gone. */
	anchor: SourceAnchor | null;
	/** In tree order: each comment after its parent. */
	comments: SourceComment[];
	/**
	 * The comment a reply to the thread answers when the reader picks none, such as the end
	 * of the latest open exchange; the thread's last comment when unset or not in it.
	 */
	replyTo?: string;
}

export interface SourceReplyTarget {
	/** The text selected in the parent's body, when the reply is about part of it. */
	quote: string;
}

export interface ThreadSource {
	/** Unique among registered sources, such as "pith". */
	id: string;
	handles(path: string): boolean;
	/** A snapshot, read on every render; keep it cheap. */
	threads(path: string): SourceThread[];
	/** Called with a note's path whenever its threads change. Returns an unsubscribe. */
	onChange(listener: (path: string) => void): () => void;
	/** When true for a note, "Add comment" there writes through `addComment`. */
	acceptsNewComments?(path: string): boolean;
	addComment?(path: string, anchor: SourceAnchor, body: string): Promise<void>;
	reply(path: string, commentId: string, body: string, about?: SourceReplyTarget): Promise<void>;
	/** Resolves the comment and every reply below it; the first comment's id resolves the thread. */
	resolve(path: string, commentId: string): Promise<void>;
	delete?(path: string, commentId: string): Promise<void>;
	seen?(path: string, commentIds: string[]): void;
}

export interface RelayCommentsApi {
	version: 1;
	/** Returns an unregister function. Registering an id that is taken throws. */
	registerThreadSource(source: ThreadSource): () => void;
}

/** Fired on the workspace once the API exists, for a source that loads first. */
export const API_READY_EVENT = "relay-comments:api-ready";

export interface SourceThreadEntry {
	source: ThreadSource;
	thread: SourceThread;
}

/**
 * The registered sources. A source that throws is left out of what it was asked
 * for and reported to `onError`, so one broken source can't take down the sidebar.
 */
export class ThreadSourceRegistry {
	private readonly sources = new Map<string, { source: ThreadSource; unsubscribe: () => void }>();

	constructor(
		private readonly onChange: (path: string | null) => void,
		private readonly onError: (sourceId: string, error: unknown) => void = () => {},
	) {}

	register(source: ThreadSource): () => void {
		if (this.sources.has(source.id)) {
			throw new Error(`a thread source named "${source.id}" is already registered`);
		}
		const unsubscribe = source.onChange((path) => this.onChange(path));
		this.sources.set(source.id, { source, unsubscribe });
		this.onChange(null);
		return () => {
			const entry = this.sources.get(source.id);
			if (entry?.source !== source) return;
			this.sources.delete(source.id);
			entry.unsubscribe();
			this.onChange(null);
		};
	}

	clear(): void {
		for (const { unsubscribe } of this.sources.values()) unsubscribe();
		this.sources.clear();
	}

	/** Every handling source's threads for the note, anchored threads first by position, orphans last. */
	threadsFor(path: string): SourceThreadEntry[] {
		const entries: SourceThreadEntry[] = [];
		for (const { source } of this.sources.values()) {
			try {
				if (!source.handles(path)) continue;
				for (const thread of source.threads(path)) entries.push({ source, thread });
			} catch (error) {
				this.onError(source.id, error);
			}
		}
		return entries.sort(compareByAnchor);
	}

	/** The first source that takes new comments for the note, if any. */
	newCommentSource(path: string): ThreadSource | null {
		for (const { source } of this.sources.values()) {
			try {
				if (source.addComment && source.handles(path) && source.acceptsNewComments?.(path)) return source;
			} catch (error) {
				this.onError(source.id, error);
			}
		}
		return null;
	}
}

function compareByAnchor(left: SourceThreadEntry, right: SourceThreadEntry): number {
	const a = left.thread.anchor;
	const b = right.thread.anchor;
	if (a && b) return a.from - b.from || a.to - b.to;
	if (a) return -1;
	if (b) return 1;
	return 0;
}

/** The text a thread's anchor covers in `text`, or null when the range no longer fits it. */
export function anchoredText(text: string, anchor: SourceAnchor | null): string | null {
	if (!anchor || anchor.from < 0 || anchor.to > text.length || anchor.from > anchor.to) return null;
	return text.slice(anchor.from, anchor.to);
}
