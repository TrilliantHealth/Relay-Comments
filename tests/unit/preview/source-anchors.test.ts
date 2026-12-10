import { describe, expect, it } from "@jest/globals";
import { shownText, shownTextSpan } from "src/preview/postprocessor";

jest.mock("obsidian", () => ({}), { virtual: true });

describe("shownText", () => {
	it.each([
		["Markdown emphasis is hidden", "- second **bold** item", 2, 22, "second bold item"],
		["a pith marker at a paragraph's start is hidden", "<wbr><!-- [lma:X] wbr -->this is a new note", 0, 43, "this is a new note"],
		["a link shows its text", "see [the spec](spec.md) now", 0, 27, "see the spec now"],
		["list markers on later lines are hidden", "- one\n- two", 2, 11, "one two"],
		["quote markers on later lines are hidden", "> quoted line\n> next line", 2, 25, "quoted line next line"],
		["numbered markers on later lines are hidden", "1. first\n2. second", 3, 18, "first second"],
		["entities show as their characters", "Tom &amp; Jerry", 0, 15, "Tom & Jerry"],
	])("%s", (_label, text, from, to, expected) => {
		expect(shownText(text, from, to)).toBe(expected);
	});
});

describe("shownTextSpan", () => {
	it("finds text split across nodes by inline formatting", () => {
		const span = shownTextSpan(["second ", "bold", " item, and more"], "second bold item");

		expect(span).toEqual([
			{ node: 0, from: 0, to: 7 },
			{ node: 1, from: 0, to: 4 },
			{ node: 2, from: 0, to: 5 },
		]);
	});

	it("matches across a line break Reading view renders as whitespace", () => {
		expect(shownTextSpan(["one\n", "two"], "one two")).toEqual([
			{ node: 0, from: 0, to: 4 },
			{ node: 1, from: 0, to: 3 },
		]);
	});

	it("takes the copy nearest where the anchor is, not the first", () => {
		// "the cat saw the dog", anchored on the second "the"; the text before it shows as "the cat saw".
		expect(shownTextSpan(["the cat saw the dog"], "the", "the cat saw".length)).toEqual([
			{ node: 0, from: 12, to: 15 },
		]);
	});

	it("matches across paragraphs, whose break holds no text", () => {
		expect(shownTextSpan(["one", "and two"], "one and two", 0, new Set([1]))).toEqual([
			{ node: 0, from: 0, to: 3 },
			{ node: 1, from: 0, to: 7 },
		]);
		expect(shownTextSpan(["one", "and two"], "one and two")).toBeNull();
	});

	it("finds nothing for text the section doesn't show", () => {
		expect(shownTextSpan(["something else"], "dee dah")).toBeNull();
	});
});
