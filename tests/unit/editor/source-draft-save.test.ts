import RelayCommentsPlugin from "src/main";
import { Notice } from "obsidian";

jest.mock("obsidian", () => ({
	Plugin: class {}, Component: class {}, ItemView: class {}, Modal: class {}, PluginSettingTab: class {},
	Notice: jest.fn(), Platform: {}, requireApiVersion: () => false,
}), { virtual: true });

function fixture(text: string) {
	let current = text;
	const editor = { getValue: () => current };
	const surface = { file: { path: "note.md" }, editor };
	const from = text.indexOf("target");
	const draft = { id: 1, filePath: "note.md", from, to: from + 6, selectedText: "target", nativeHighlight: false, sourceId: "marj" };
	const addComment = jest.fn(async () => undefined);
	const plugin = Object.assign(Object.create(RelayCommentsPlugin.prototype), {
		commentDraft: draft,
		threadSources: { newCommentSource: () => ({ id: "marj", addComment }) },
		findReviewEditorSurfaceByPath: () => surface,
		refuseIfReadOnly: () => false,
		refreshReviewSidebars: jest.fn(),
		clearCommentDraftAnchor: jest.fn(),
	});
	return { plugin, draft, addComment, replaceDocument: (doc: string) => (current = doc) };
}

test("a draft for a thread source is sent on the passage it was started on", async () => {
	const { plugin, draft, addComment } = fixture("- target and more");

	await plugin.commitCommentDraft("body");

	expect(addComment).toHaveBeenCalledWith("note.md", { from: draft.from, to: draft.to }, "body");
});

test("a draft for a thread source is kept when the note was replaced under its offsets", async () => {
	const { plugin, draft, addComment, replaceDocument } = fixture("- target and more");
	replaceDocument("- budget and more");

	await plugin.commitCommentDraft("body");

	expect(addComment).not.toHaveBeenCalled();
	expect(plugin.commentDraft).toBe(draft);
	expect(Notice).toHaveBeenCalledWith("The commented text changed; select it again.");
});
