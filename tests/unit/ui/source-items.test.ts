import { replyPlaceholder, reviewItemsFor, selectedQuote, sourceReplyTarget } from "src/ui/ReviewSidebarView";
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
		comments: [{ id, parentId: null, level: 0, author: "Sam", body: "b", resolved: false, unread: false }],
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

test.each([
	["  some\n  selected   text ", "some selected text"],
	["   ", null],
])("selectedQuote(%j) is %j", (selected, expected) => {
	expect(selectedQuote(selected)).toBe(expected);
});

test.each([
	[true, undefined, "Reply…"],
	[false, undefined, "Reply to Ann, “the cache is rebuilt nightly”…"],
	[false, "this part", "Reply to Ann about “this part”…"],
	[true, "a quote far longer than forty characters, cut short", "Reply to Ann about “a quote far longer than forty character…”…"],
])("the composer of a reply to the last comment: %j, about %j, says %j", (isLast, quote, expected) => {
	expect(replyPlaceholder({ author: "Ann", body: "the **cache** is\nrebuilt nightly" }, isLast, quote)).toBe(expected);
});

test("a picked comment with a long opening is cut short in the composer", () => {
	const target = { author: "Ann", body: "Here's the beginning of a message that goes on for a while" };

	expect(replyPlaceholder(target, false, undefined)).toBe("Reply to Ann, “Here's the beginning of a message that…”…");
});

test.each([
	["the source's choice, when the reader picked none", "open", undefined, "open"],
	["the reader's pick over the source's choice", "open", "q", "q"],
	["the last comment, when the source names one not in the thread", "gone", undefined, "closed"],
])("a card's reply goes to %s", (_label, replyTo, picked, expected) => {
	const comment = (id: string, parentId: string | null) => ({ id, parentId, level: 0, author: "Sam", body: "b", resolved: false, unread: false });
	const thread = { id: "q", anchor: null, replyTo, comments: [comment("q", null), comment("open", "q"), comment("closed", "q")] };

	const result = sourceReplyTarget(thread, picked);

	expect(result?.id).toBe(expected);
});
