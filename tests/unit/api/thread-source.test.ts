import { describe, expect, it, jest } from "@jest/globals";
import {
	ThreadSourceRegistry,
	anchoredText,
	type SourceThread,
	type ThreadSource,
} from "src/api/thread-source";

function thread(id: string, anchor: { from: number; to: number } | null): SourceThread {
	return {
		id,
		anchor,
		comments: [{ id, parentId: null, depth: 0, author: "Sam", body: "b", resolved: false, unread: false }],
	};
}

function source(id: string, threads: SourceThread[], overrides: Partial<ThreadSource> = {}): ThreadSource & { emit(path: string): void } {
	const listeners = new Set<(path: string) => void>();
	return {
		id,
		handles: (path) => path.endsWith(".md"),
		threads: () => threads,
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		reply: async () => {},
		resolve: async () => {},
		emit: (path) => listeners.forEach((listener) => listener(path)),
		...overrides,
	};
}

describe("ThreadSourceRegistry", () => {
	it("orders threads from every source by anchor, orphans last", () => {
		const registry = new ThreadSourceRegistry(() => {});
		registry.register(source("a", [thread("late", { from: 40, to: 45 }), thread("orphan", null)]));
		registry.register(source("b", [thread("early", { from: 3, to: 9 })]));

		const ids = registry.threadsFor("note.md").map((entry) => entry.thread.id);

		expect(ids).toEqual(["early", "late", "orphan"]);
	});

	it("asks only sources that handle the note", () => {
		const registry = new ThreadSourceRegistry(() => {});
		registry.register(source("a", [thread("t", { from: 0, to: 1 })]));

		expect(registry.threadsFor("canvas.canvas")).toEqual([]);
	});

	it("reports a source's changes and its registration", () => {
		const onChange = jest.fn();
		const registry = new ThreadSourceRegistry(onChange);
		const a = source("a", []);
		const unregister = registry.register(a);
		a.emit("note.md");
		unregister();
		a.emit("note.md");

		expect(onChange.mock.calls).toEqual([[null], ["note.md"], [null]]);
	});

	it("refuses a second source with the same id", () => {
		const registry = new ThreadSourceRegistry(() => {});
		registry.register(source("a", []));

		expect(() => registry.register(source("a", []))).toThrow(/already registered/);
	});

	it("leaves out a source that throws, and reports it", () => {
		const onError = jest.fn();
		const registry = new ThreadSourceRegistry(() => {}, onError);
		registry.register(source("broken", [], { threads: () => { throw new Error("boom"); } }));
		registry.register(source("fine", [thread("t", { from: 0, to: 1 })]));

		const ids = registry.threadsFor("note.md").map((entry) => entry.thread.id);

		expect(ids).toEqual(["t"]);
		expect(onError).toHaveBeenCalledWith("broken", expect.any(Error));
	});

	it("picks the source that takes new comments for a note", () => {
		const registry = new ThreadSourceRegistry(() => {});
		registry.register(source("reader", []));
		const writer = source("writer", [], { acceptsNewComments: () => true, addComment: async () => {} });
		registry.register(writer);

		expect(registry.newCommentSource("note.md")).toBe(writer);
		expect(registry.newCommentSource("other.txt")).toBeNull();
	});
});

describe("anchoredText", () => {
	it.each([
		[{ from: 2, to: 5 }, "llo"],
		[{ from: 3, to: 99 }, null],
		[null, null],
	])("reads %j as %j", (anchor, expected) => {
		expect(anchoredText("hello", anchor)).toBe(expected);
	});
});
