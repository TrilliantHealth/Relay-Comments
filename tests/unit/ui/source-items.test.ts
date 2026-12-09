import { reviewItemsFor } from "src/ui/ReviewSidebarView";
import { parseCriticMarkup } from "src/critic/parse";
import type { ActiveReviewState } from "src/main";
import type { SourceThread, ThreadSource } from "src/api/thread-source";

jest.mock("obsidian", () => ({
	ItemView: class {},
	Modal: class {},
	Scope: class {},
	Platform: { isMacOS: false },
}), { virtual: true });

const source = { id: "pith" } as ThreadSource;

function thread(id: string, anchor: { from: number; to: number } | null): SourceThread {
	return {
		id,
		anchor,
		comments: [{ id, parentId: null, depth: 0, author: "Sam", body: "b", resolved: false, unread: false }],
	};
}

function state(text: string, threads: SourceThread[]): ActiveReviewState {
	return {
		file: { path: "note.md" },
		text,
		marks: parseCriticMarkup(text),
		nativeHighlights: [],
		sourceThreads: threads.map((t) => ({ source, thread: t })),
	} as unknown as ActiveReviewState;
}

test("a source's threads sit among CriticMarkup's by position, orphans last", () => {
	const text = "first {==middle==}{>>a CriticMarkup comment<<} last";

	const items = reviewItemsFor(state(text, [thread("gone", null), thread("end", { from: 47, to: 51 }), thread("start", { from: 0, to: 5 })]));

	expect(items.map((item) => item.kind === "source-thread" ? item.thread.id : item.kind)).toEqual([
		"start",
		"anchored-comment",
		"end",
		"gone",
	]);
});

test("a source's anchor that no longer fits the note is shown as an orphan", () => {
	const items = reviewItemsFor(state("short", [thread("past-the-end", { from: 3, to: 40 })]));

	expect(items).toMatchObject([{ kind: "source-thread", anchorText: null, path: "note.md" }]);
});
