import { replyPlaceholder, reviewItemsFor, selectedQuote, sourceReplyTarget, toDraftTarget } from "src/ui/ReviewSidebarView";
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
		comments: [{ id, parentId: null, author: "Sam", body: "b", resolved: false, unread: false }],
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
	[undefined, "Reply to Ann, “the cache is rebuilt nightly”…"],
	["this part", "Reply to Ann about “this part”…"],
	["a quote far longer than forty characters, cut short", "Reply to Ann about “a quote far longer than forty character…”…"],
])("the composer of a reply to a picked comment, about %j, says %j", (quote, expected) => {
	expect(replyPlaceholder({ author: "Ann", body: "the **cache** is\nrebuilt nightly" }, quote)).toBe(expected);
});

test("a picked comment with a long opening is cut short in the composer", () => {
	const target = { author: "Ann", body: "Here's the beginning of a message that goes on for a while" };

	expect(replyPlaceholder(target, undefined)).toBe("Reply to Ann, “Here's the beginning of a message that…”…");
});

test("a copied note's thread is its own card, with its own draft", () => {
	const original = reviewItemsFor({ ...state("a note", [thread("abc", { from: 0, to: 1 })]), file: { path: "note.md" } } as ActiveReviewState);
	const copy = reviewItemsFor({ ...state("a note", [thread("abc", { from: 0, to: 1 })]), file: { path: "note copy.md" } } as ActiveReviewState);

	const ids = [original[0]?.id, copy[0]?.id];
	const signatures = [toDraftTarget(original[0]!).signature, toDraftTarget(copy[0]!).signature];

	expect(ids[0]).not.toBe(ids[1]);
	expect(signatures[0]).not.toBe(signatures[1]);
});

test.each([
	["the thread, when the reader picked none", undefined, { kind: "thread" }],
	["the comment the reader picked", "b", { kind: "picked", comment: expect.objectContaining({ id: "b" }) }],
	["nothing, when the picked comment was deleted while they wrote", "gone", { kind: "gone" }],
])("a card's reply goes to %s", (_label, pickedId, expected) => {
	const comment = (id: string, parentId: string | null) => ({ id, parentId, author: "Sam", body: "b", resolved: false, unread: false });
	const thread = { id: "a", anchor: null, comments: [comment("a", null), comment("b", "a")] };

	const result = sourceReplyTarget(thread, pickedId);

	expect(result).toEqual(expected);
});
