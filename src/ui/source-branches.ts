/**
 * How a source thread is drawn: flat until it branches. `treeLevels` gives each comment's
 * level from the tree: 0 for the first comment, its parent's level for an only reply, one
 * more than its parent's for each reply of a comment with several (resolved replies count
 * too). A reply one level deeper than its parent starts a branch, and a reply at its
 * parent's level carries on its parent's line. Each comment gets one column per level,
 * drawn as
 *
 *     Sam · rename this function?
 *     ├ reviewer · to_fraction reads better       start   (a later branch follows)
 *     │ ├ author · agreed, renamed it             through, start
 *     │ └ Sam · or kitchen_fraction?              through, last
 *     │   reviewer · fine by me                   through, none
 *     └ author · it's used in three places        last
 *
 * Only the comments shown count: a branch is the last when no later shown comment starts
 * a branch from the same parent, so a hidden branch leaves no line running to nothing.
 * Past `maxColumns`, only the outermost columns are kept, so a deep thread leaves room for
 * its text in a narrow sidebar: the branches it descends from keep their lines, and only
 * the marks of the deepest branches are left out (keeping the innermost instead would
 * shift columns as the level crosses the cap, and join lines of different branches).
 */

export type BranchColumn = "start" | "last" | "through" | "none";

export interface BranchComment {
	id: string;
	parentId: string | null;
	level: number;
}

/** Each comment's level, for a whole thread given in tree order (each comment after its parent). */
export function treeLevels(comments: readonly { id: string; parentId: string | null }[]): Map<string, number> {
	const replies = new Map<string, number>();
	for (const comment of comments) {
		if (comment.parentId !== null) replies.set(comment.parentId, (replies.get(comment.parentId) ?? 0) + 1);
	}
	const levels = new Map<string, number>();
	for (const comment of comments) {
		const parentLevel = comment.parentId === null ? undefined : levels.get(comment.parentId);
		if (parentLevel === undefined) levels.set(comment.id, 0);
		else levels.set(comment.id, parentLevel + ((replies.get(comment.parentId ?? "") ?? 0) > 1 ? 1 : 0));
	}
	return levels;
}

/** For each comment, in the order given (tree order), its columns from the outermost in. */
export function branchColumns(comments: readonly BranchComment[], maxColumns = 6): BranchColumn[][] {
	const byId = new Map(comments.map((comment) => [comment.id, comment]));
	const startsBranch = (comment: BranchComment): boolean => {
		const parent = comment.parentId === null ? undefined : byId.get(comment.parentId);
		return parent !== undefined && comment.level > parent.level;
	};
	// A branch is the last of its parent's when no later comment starts one from that parent.
	const lastBranch = new Set<string>();
	const seenParents = new Set<string>();
	for (const comment of [...comments].reverse()) {
		if (!startsBranch(comment) || comment.parentId === null) continue;
		if (!seenParents.has(comment.parentId)) lastBranch.add(comment.id);
		seenParents.add(comment.parentId);
	}

	return comments.map((comment) => {
		// The comment that starts the branch at each level, from this comment up.
		const startAt = new Map<number, BranchComment>();
		for (let at: BranchComment | undefined = comment; at; at = at.parentId === null ? undefined : byId.get(at.parentId)) {
			if (startsBranch(at) && !startAt.has(at.level)) startAt.set(at.level, at);
		}
		const columns: BranchColumn[] = [];
		for (let level = 1; level <= comment.level; level += 1) {
			const start = startAt.get(level);
			const last = start === undefined || lastBranch.has(start.id);
			if (start === comment) columns.push(last ? "last" : "start");
			else columns.push(last ? "none" : "through");
		}
		return columns.slice(0, maxColumns);
	});
}

/**
 * The comments whose branches hang from them: each has a shown reply that starts a branch
 * in a column that is drawn. The sidebar indents such a comment's body one column and
 * draws the branches' line down beside it, so they read as hanging from it:
 *
 *     Sam · why eighths and not thirds?
 *     │ body of Sam's comment
 *     ├ reviewer · thirds are common
 *     └ author · eighths match a standard cup set
 */
export function branchesHangFrom(comments: readonly BranchComment[], maxColumns = 6): Set<string> {
	const byId = new Map(comments.map((comment) => [comment.id, comment]));
	const hanging = new Set<string>();
	for (const comment of comments) {
		const parent = comment.parentId === null ? undefined : byId.get(comment.parentId);
		if (parent && comment.level > parent.level && comment.level <= maxColumns) hanging.add(parent.id);
	}
	return hanging;
}
