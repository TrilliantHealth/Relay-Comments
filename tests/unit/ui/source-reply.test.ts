import { ReviewSidebarView } from "src/ui/ReviewSidebarView";
import { Notice } from "obsidian";

jest.mock("obsidian", () => ({
	ItemView: class {},
	Modal: class {},
	Scope: class {},
	Platform: { isMacOS: false },
	Notice: jest.fn(),
}), { virtual: true });

type Sender = { sendSourceReply(item: unknown, value: string): Promise<boolean> };

test("after a refused send to a deleted pick, sending again replies to the thread, with no redraw", async () => {
	const reply = jest.fn(async () => undefined);
	const comment = (id: string, parentId: string | null) => ({ id, parentId, author: "Sam", body: id, resolved: false, unread: false });
	const item = {
		kind: "source-thread",
		id: "source:marj:note.md:a",
		path: "note.md",
		source: { id: "marj", reply },
		thread: { id: "a", anchor: null, comments: [comment("a", null)] },
	};
	const view = Object.assign(Object.create(ReviewSidebarView.prototype), {
		sourceReplyTargets: new Map([[item.id, "deleted"]]),
		sourceReplyQuotes: new Map(),
	}) as Sender;

	const first = await view.sendSourceReply(item, "hello");
	const second = await view.sendSourceReply(item, "hello");

	expect([first, second]).toEqual([false, true]);
	expect(Notice).toHaveBeenCalledTimes(1);
	expect(reply).toHaveBeenCalledTimes(1);
	expect(reply).toHaveBeenCalledWith("note.md", { threadId: "a", commentId: null }, "hello", undefined);
});
