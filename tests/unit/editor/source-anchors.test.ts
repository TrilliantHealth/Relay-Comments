import { describe, expect, it } from "@jest/globals";
import { EditorState } from "@codemirror/state";
import { EditorView, type DecorationSet } from "@codemirror/view";
import {
	createReviewEditorExtension,
	mapSourceAnchors,
	setSourceAnchors,
	type ReviewEditorController,
} from "src/editor/extension";

jest.mock("obsidian", () => {
	const { StateField } = jest.requireActual<typeof import("@codemirror/state")>("@codemirror/state");
	return {
		requireApiVersion: () => true,
		editorInfoField: StateField.define({ create: () => null, update: (v: unknown) => v }),
		// Source mode: CriticMarkup decorations are off, source anchors still show.
		editorLivePreviewField: StateField.define({ create: () => false, update: (v: unknown) => v }),
	};
}, { virtual: true });

function sourceAnchorRanges(state: EditorState): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	for (const set of state.facet(EditorView.decorations) as DecorationSet[]) {
		set.between(0, state.doc.length, (from, to, decoration) => {
			if (String(decoration.spec.class).includes("cm-relay-source-anchor")) ranges.push([from, to]);
		});
	}
	return ranges;
}

describe("source anchors in the editor", () => {
	function stateWith(anchors: Array<{ from: number; to: number }>): EditorState {
		const controller = {
			getDisplayMode: () => "review",
			sourceAnchors: () => anchors,
		} as unknown as ReviewEditorController;
		return EditorState.create({
			doc: "one two three",
			extensions: createReviewEditorExtension(controller).extension,
		});
	}

	it("highlights a source's anchors in source mode", () => {
		const state = stateWith([{ from: 4, to: 7 }]);

		expect(sourceAnchorRanges(state)).toEqual([[4, 7]]);
	});

	it("follows the text as it moves, and takes a source's new anchors", () => {
		const typed = stateWith([{ from: 4, to: 7 }]).update({ changes: { from: 0, insert: ">> " } }).state;
		const replaced = typed.update({ effects: setSourceAnchors.of([{ from: 0, to: 2 }]) }).state;

		expect(sourceAnchorRanges(typed)).toEqual([[7, 10]]);
		expect(sourceAnchorRanges(replaced)).toEqual([[0, 2]]);
	});
});

describe("mapSourceAnchors", () => {
	const state = EditorState.create({ doc: "one two three" });

	it("moves an anchor with text inserted before it", () => {
		const tr = state.update({ changes: { from: 0, insert: "zero " } });

		expect(mapSourceAnchors([{ from: 4, to: 7 }], tr)).toEqual([{ from: 9, to: 12 }]);
	});

	it("keeps text typed at either edge outside the anchor", () => {
		const tr = state.update({ changes: [{ from: 4, insert: "<" }, { from: 7, insert: ">" }] });

		expect(mapSourceAnchors([{ from: 4, to: 7 }], tr)).toEqual([{ from: 5, to: 8 }]);
	});

	it("drops an anchor whose text was deleted", () => {
		const tr = state.update({ changes: { from: 3, to: 8 } });

		expect(mapSourceAnchors([{ from: 4, to: 7 }], tr)).toEqual([]);
	});
});


describe("anchors that don't fit the editor's text", () => {
	it("are dropped, so the next edit still goes through", () => {
		const controller = {
			getDisplayMode: () => "review",
			// From the file before an unsaved deletion: past the end of the editor's text.
			sourceAnchors: () => [{ from: 40, to: 50 }, { from: 0, to: 3 }],
		} as unknown as ReviewEditorController;
		const state = EditorState.create({
			doc: "short",
			extensions: createReviewEditorExtension(controller).extension,
		});

		const typed = state.update({ changes: { from: 5, insert: "!" } }).state;
		const replaced = typed.update({ effects: setSourceAnchors.of([{ from: 2, to: 99 }]) }).state;

		expect(sourceAnchorRanges(typed)).toEqual([[0, 3]]);
		expect(sourceAnchorRanges(replaced.update({ changes: { from: 0, insert: "x" } }).state)).toEqual([]);
	});
});
