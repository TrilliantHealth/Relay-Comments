import { branchColumns, branchesHangFrom, treeLevels, type BranchComment } from "src/ui/source-branches";

function c(id: string, parentId: string | null, level: number): BranchComment {
	return { id, parentId, level };
}

test("a thread that never branches has no lines", () => {
	const comments = [c("a", null, 0), c("b", "a", 0), c("c", "b", 0)];

	expect(branchColumns(comments)).toEqual([[], [], []]);
});

test("two branches from one comment: the first runs on down to the second", () => {
	const comments = [
		c("q", null, 0),
		c("r1", "q", 1),
		c("r1a", "r1", 1),
		c("r2", "q", 1),
		c("r2a", "r2", 1),
	];

	expect(branchColumns(comments)).toEqual([[], ["start"], ["through"], ["last"], ["none"]]);
});

test("a branch inside a branch adds a column only there", () => {
	const comments = [
		c("q", null, 0),
		c("rev", "q", 1),
		c("agree", "rev", 2),
		c("or", "rev", 2),
		c("fine", "or", 2),
		c("author", "q", 1),
	];

	expect(branchColumns(comments)).toEqual([
		[],
		["start"],
		["through", "start"],
		["through", "last"],
		["through", "none"],
		["last"],
	]);
});

test("a branch that starts below the top, after the conversation went on", () => {
	const comments = [
		c("q", null, 0),
		c("a", "q", 0),
		c("on", "a", 1),
		c("on2", "on", 1),
		c("which", "a", 1),
		c("set", "which", 1),
	];

	expect(branchColumns(comments)).toEqual([[], [], ["start"], ["through"], ["last"], ["none"]]);
});

test("a hidden branch leaves the last shown one ending the line", () => {
	// "r2", a resolved branch from "q", isn't shown; its level still counts it as a branch.
	const shown = [c("q", null, 0), c("r1", "q", 1), c("r1a", "r1", 1)];

	expect(branchColumns(shown)).toEqual([[], ["last"], ["none"]]);
});

test("past the cap, the branches above keep their columns and the deeper marks go", () => {
	// Each comment starts a branch with a later sibling; the cap is two columns.
	const comments = [
		c("q", null, 0),
		c("a", "q", 1),
		c("aa", "a", 2),
		c("aaa", "aa", 3),
		c("aab", "aa", 3),
		c("ab", "a", 2),
		c("b", "q", 1),
	];

	const result = branchColumns(comments, 2);

	expect(result).toEqual([
		[],
		["start"],
		["through", "start"],
		["through", "through"],
		["through", "through"],
		["through", "last"],
		["last"],
	]);
});

test("branches hang from the comment they branch from, and only where a branch is drawn", () => {
	const comments = [
		c("q", null, 0),
		c("a", "q", 0),
		c("on", "a", 1),
		c("on2", "on", 1),
		c("which", "a", 1),
		c("deep", "which", 2),
		c("deeper", "which", 2),
	];

	const result = branchesHangFrom(comments, 1);

	expect(result).toEqual(new Set(["a"]));
});

test("a thread is flat until it branches, and every reply of a comment with several goes one deeper", () => {
	const comments = [
		{ id: "q", parentId: null },
		{ id: "a", parentId: "q" },
		{ id: "on", parentId: "a" },
		{ id: "on2", parentId: "on" },
		{ id: "which", parentId: "a" },
		{ id: "set", parentId: "which" },
	];

	const result = treeLevels(comments);

	expect(Object.fromEntries(result)).toEqual({ q: 0, a: 0, on: 1, on2: 1, which: 1, set: 1 });
});
