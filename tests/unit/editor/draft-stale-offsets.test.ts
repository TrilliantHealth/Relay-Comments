import { ChangeSet, EditorState } from "@codemirror/state";
import { mapCommentDraftAnchor } from "src/editor/comment-draft-anchor";
import RelayCommentsPlugin from "src/main";
import { Notice } from "obsidian";

jest.mock("obsidian", () => {
	const { StateField } = jest.requireActual<typeof import("@codemirror/state")>("@codemirror/state");
	return {
		Plugin: class {}, Component: class {}, ItemView: class {}, Modal: class {}, PluginSettingTab: class {},
		Notice: jest.fn(), Platform: {}, requireApiVersion: () => false,
		editorInfoField: StateField.define({ create: () => ({ file: { path: "note.md" } }), update: (value) => value }),
		editorLivePreviewField: StateField.define({ create: () => true, update: (value) => value }),
	};
}, { virtual: true });

function fixture(text: string, nativeHighlight = false) {
	let state = EditorState.create({ doc: text });
	const editor = {
		getValue: () => state.doc.toString(),
		offsetToPos: (offset: number) => {
			const line = state.doc.lineAt(offset);
			return { line: line.number - 1, ch: offset - line.from };
		},
		replaceRange: jest.fn(),
	};
	const editorView = { dom: { isConnected: false } };
	const surface = { file: { path: "note.md" }, editor, editorView };
	const from = text.indexOf("target");
	const draft = { id: 1, filePath: "note.md", from, to: from + 6, selectedText: "target", nativeHighlight };
	const plugin = Object.assign(Object.create(RelayCommentsPlugin.prototype), {
		commentDraft: draft,
		commentDraftEditorView: editorView,
		findReviewEditorSurface: () => surface,
		findReviewEditorSurfaceByPath: () => surface,
		getCurrentReviewerIdentityAsync: async () => ({ name: "Reviewer", source: "local" }),
		refuseIfReadOnly: () => false,
		syncReadingModeBeforeEdit: () => {},
		syncReadingModeAfterEdit: () => {},
		formatAttachedCommentMarkup: (body: string) => `{>>${body}<<}`,
		refreshReviewSidebars: jest.fn(),
		clearCommentDraftAnchor: jest.fn(),
	});
	return { plugin, draft, editor, replaceDocument: (doc: string) => (state = EditorState.create({ doc })) };
}

test("saves a comment on the selected passage", async () => {
	const { plugin, editor } = fixture("- target and more");
	await plugin.commitCommentDraft("body");
	expect(editor.replaceRange).toHaveBeenCalledTimes(1);
});

test("keeps the draft when the editor's document was replaced without updating the draft", async () => {
	const { plugin, draft, editor, replaceDocument } = fixture("- target and more");
	replaceDocument("an unrelated note whose text sits where the draft's offsets point");
	await plugin.commitCommentDraft("body");
	expect(editor.replaceRange).not.toHaveBeenCalled();
	expect(plugin.commentDraft).toBe(draft);
	expect(Notice).toHaveBeenCalledWith("The commented text changed; select it again.");
});

test("saves a comment on an unchanged native highlight", async () => {
	const { plugin, editor } = fixture("==target==", true);
	await plugin.commitCommentDraft("body");
	expect(editor.replaceRange).toHaveBeenCalledTimes(1);
});

test("keeps the draft when a different native highlight sits at the draft's offsets", async () => {
	const { plugin, draft, editor, replaceDocument } = fixture("==target==", true);
	replaceDocument("==budget==");
	await plugin.commitCommentDraft("body");
	expect(editor.replaceRange).not.toHaveBeenCalled();
	expect(plugin.commentDraft).toBe(draft);
});

function remap(before: string, after: string, from: number, to: number) {
	return mapCommentDraftAnchor(
		{ id: 1, filePath: "note.md", from, to },
		ChangeSet.of({ from: 0, to: before.length, insert: after }, before.length),
		EditorState.create({ doc: before }).doc,
	);
}

test("a rewrite that swallows the passage and text on both sides invalidates the draft", () => {
	expect(remap("one target two", "new target end", 4, 10).invalidated).toBe(true);
});

test.each([
	["replacing just the passage", "one target two", "one changed two"],
	["editing only text before it", "one target two", "new target two"],
	["editing only text after it", "one target two", "one target end"],
])("%s leaves the draft valid", (_name, before, after) => {
	expect(remap(before, after, 4, 10).invalidated).toBe(false);
});

test("keeps the draft after a rewrite that swallowed the passage and its surroundings", async () => {
	const { plugin, draft, editor } = fixture("one target two");
	draft.invalidated = true;
	await plugin.commitCommentDraft("body");
	expect(editor.replaceRange).not.toHaveBeenCalled();
	expect(plugin.commentDraft).toBe(draft);
});

test("keeps the draft when a reload wraps its passage in a native highlight", async () => {
	const { plugin, draft, editor, replaceDocument } = fixture("a target b");
	replaceDocument("a ==target== b");
	draft.from = 4;
	draft.to = 10;
	await plugin.commitCommentDraft("body");
	expect(editor.replaceRange).not.toHaveBeenCalled();
	expect(plugin.commentDraft).toBe(draft);
});

test("keeps a draft for a thread source after a rewrite that swallowed its passage", async () => {
	const { plugin, draft } = fixture("one target two");
	const addComment = jest.fn(async () => undefined);
	plugin.threadSources = { newCommentSource: () => ({ id: "marj", addComment }) };
	Object.assign(draft, { sourceId: "marj", invalidated: true });

	await plugin.commitCommentDraft("body");

	expect(addComment).not.toHaveBeenCalled();
	expect(plugin.commentDraft).toBe(draft);
});

test("keeps a draft for a thread source when the note was replaced under its offsets", async () => {
	const { plugin, draft, replaceDocument } = fixture("- target and more");
	const addComment = jest.fn(async () => undefined);
	plugin.threadSources = { newCommentSource: () => ({ id: "marj", addComment }) };
	Object.assign(draft, { sourceId: "marj" });
	replaceDocument("- budget and more");

	await plugin.commitCommentDraft("body");

	expect(addComment).not.toHaveBeenCalled();
	expect(plugin.commentDraft).toBe(draft);
	expect(Notice).toHaveBeenCalledWith("The commented text changed; select it again.");
});

test("sends a draft for a thread source on the passage it was started on", async () => {
	const { plugin, draft } = fixture("- target and more");
	const addComment = jest.fn(async () => undefined);
	plugin.threadSources = { newCommentSource: () => ({ id: "marj", addComment }) };
	Object.assign(draft, { sourceId: "marj" });

	await plugin.commitCommentDraft("body");

	expect(addComment).toHaveBeenCalledWith("note.md", { from: draft.from, to: draft.to }, "body");
});
