import {
	Component,
	ItemView,
	Menu,
	Modal,
	Notice,
	Platform,
	Scope,
	setIcon,
	setTooltip,
	type App,
	type HoverPopover,
	type IconName,
	type WorkspaceLeaf,
} from "obsidian";
import { branchColumns, branchesHangFrom, treeLevels, type BranchColumn } from "./source-branches";
import { renderCommentBody } from "./comment-body";
import {
	findPrecedingWordRange,
	formatDateText,
	formatMarkDate,
	isSuggestionMark,
	normalizeWhitespace,
	normalizeQuoteText,
} from "../critic/display";
import {
	formatComposerSubmitHint,
	getComposerSubmitScopeBinding,
	isComposerSubmitKey,
} from "./composer-keys";
import { replacementForMark, type CriticAction } from "../critic/transform";
import type { CriticMark, CriticMarkType } from "../critic/types";
import {
	buildReviewRuns,
	reviewAnchorFrom,
	reviewAnchorId,
	reviewAnchorLine,
	reviewAnchorRaw,
	reviewAnchorTo,
	reviewAnchorType,
	type ReviewAnchor,
} from "../critic/review-runs";
import type RelayCommentsPlugin from "../main";
import type {
	ActiveReviewState,
	CommentDraft,
	ReviewerIdentity,
} from "../main";
import {
	groupExternalCommentComponents,
	type ExternalCommentComponent,
	type ExternalCommentGroup,
	type ExternalCommentState,
} from "../dom/comment-components";
import {
	reconcileDraftTarget,
	type DraftTarget,
} from "./draft-reconciliation";
import { sidebarScrollTopForRender, sidebarSourceChanged } from "./sidebar-scroll";
import { commentDraftKey } from "../editor/comment-draft-anchor";
import { markText } from "../preview/postprocessor";
import {
	anchoredText,
	type SourceComment,
	type SourceThread,
	type SourceThreadEntry,
	type ThreadSource,
} from "../api/thread-source";
import {
	highlightColorClass,
	highlightPresentation,
	type HighlightColor,
	type NativeHighlight,
} from "../markdown/highlights";

export const VIEW_TYPE_CRITIC_REVIEW = "relay-comments-review-sidebar";

type ReviewItem =
	| {
			kind: "anchored-comment";
			id: string;
			type: CriticMarkType;
			anchor: ReviewAnchor;
			/** The word a comment without a highlight is shown against, as the editor marks it. */
			anchorWord: string | null;
			comment: CriticMark;
			comments: CriticMark[];
			from: number;
			to: number;
			line: number;
	  }
	| {
			kind: "native-highlight";
			id: string;
			type: "highlight";
			highlight: NativeHighlight;
			from: number;
			to: number;
			line: number;
	  }
	| {
			kind: "mark";
			id: string;
			type: CriticMarkType;
			mark: CriticMark;
			from: number;
			to: number;
			line: number;
	  }
	| {
			/** A thread another plugin keeps (src/api/thread-source.ts); it performs every action. */
			kind: "source-thread";
			id: string;
			type: "comment";
			source: ThreadSource;
			thread: SourceThread;
			/** The text the anchor covers now; null for an orphan. */
			anchorText: string | null;
			/** The note the thread is in, which every action on it names. */
			path: string;
			/** An orphan sorts after every anchored item. */
			from: number;
			to: number;
			line: number;
	  };

interface CommentHeaderOptions {
	identity: ReviewerIdentity;
	mark?: CriticMark;
	/** A date for a header without a mark, as stored (ISO 8601). */
	date?: string;
	onEdit?: () => void;
}

const MARK_TYPE_LABELS: Partial<Record<CriticMarkType, string>> = {
	addition: "Suggested addition",
	deletion: "Suggested deletion",
	substitution: "Suggested replacement",
	highlight: "Highlight",
	comment: "Comment",
};

interface PendingFocus {
	kind: "edit" | "draft";
	key: string;
}

export class ReviewSidebarView extends ItemView {
	private closed = false;
	/** HoverParent for page previews spawned from links in comments. */
	hoverPopover: HoverPopover | null = null;
	private selectedItemId: string | null = null;
	/** The note the picked card belongs to; a pick made for an incoming note survives the switch. */
	private pickSourceKey: string | null = null;
	private readOnly = false;
	/** For a source thread, the id of the comment its composer answers, when the reader picked one. */
	private readonly sourceReplyTargets = new Map<string, string>();
	/** For a source thread, the part of the picked comment the reply is about, when the reader selected one. */
	private readonly sourceReplyQuotes = new Map<string, string>();
	/** Source comments already reported read, so a redraw doesn't report them again. */
	private readonly sourceSeenSent = new Set<string>();
	private replyDraftItemId: string | null = null;
	private replyDraftTarget: DraftTarget | null = null;
	private editingCommentId: string | null = null;
	private replyDrafts = new Map<string, string>();
	private editDrafts = new Map<string, string>();
	private draftText = "";
	private pendingFocus: PendingFocus | null = null;
	private lastDraftKey: string | null = null;
	private lastRenderedSourceKey: string | null = null;

	private removeOutsideClickListener: (() => void) | null = null;
	private composerSubmits = new WeakMap<HTMLTextAreaElement, () => void>();
	private composerHintId = 0;
	private commentRenderScope: Component | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private plugin: RelayCommentsPlugin,
	) {
		super(leaf);
		// The scope gives the configured submit key first chance before
		// Obsidian's global keymaps can consume it.
		const submitKey = getComposerSubmitScopeBinding();
		this.scope = new Scope(this.app.scope);
		this.scope.register(submitKey.modifiers, submitKey.key, (event) => {
			if (isComposerSubmitKey(event) && this.submitFocusedComposer()) {
				event.preventDefault();
				return false;
			}
			return true;
		});
	}

	private submitFocusedComposer(): boolean {
		const active = document.activeElement;
		if (
			!(active instanceof HTMLTextAreaElement) ||
			!this.contentEl.contains(active)
		) {
			return false;
		}
		const submit = this.composerSubmits.get(active);
		if (!submit) return false;
		submit();
		return true;
	}

	getViewType(): string {
		return VIEW_TYPE_CRITIC_REVIEW;
	}

	getDisplayText(): string {
		return "Relay Comments";
	}

	getIcon(): IconName {
		return "message-square-text";
	}

	protected async onOpen(): Promise<void> {
		this.installOutsideClickListener();
		// Focusing a composer must make this leaf active: otherwise Obsidian
		// treats the Markdown editor as the hotkey target and its global
		// Mod+Enter binding consumes the keydown before the textarea sees it.
		this.registerDomEvent(this.contentEl, "focusin", (event) => {
			if (!(event.target instanceof HTMLTextAreaElement)) return;
			if (
				this.app.workspace.getActiveViewOfType(ReviewSidebarView) === this
			) {
				return;
			}
			this.app.workspace.setActiveLeaf(this.leaf, { focus: false });
		});
		this.render();
	}

	protected async onClose(): Promise<void> {
		this.dispose();
	}

	/** Release our UI while Obsidian keeps the leaf's position for re-enabling. */
	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		this.clearCommentRenderScope();
		this.removeOutsideClickListener?.();
		this.removeOutsideClickListener = null;
		this.replyDrafts.clear();
		this.editDrafts.clear();
		this.composerSubmits = new WeakMap();
		this.draftText = "";
		this.replyDraftTarget = null;
		this.pendingFocus = null;
		this.selectedItemId = this.pickSourceKey = this.replyDraftItemId = null;
		this.editingCommentId = this.lastDraftKey = this.lastRenderedSourceKey = null;
		this.hoverPopover?.unload();
		this.hoverPopover = null;
		this.contentEl.empty();
	}

	refresh(): void {
		this.render();
	}

	activateThreadForRange(
		from: number,
		to: number,
		options?: { focusReply?: boolean },
	): void {
		const state = this.plugin.getActiveReviewState();
		if (!state) return;

		const items = reviewItemsFor(state);
		// A source's anchor is highlighted where edits have mapped it, which can be ahead of
		// the range its source last reported; the thread whose anchor overlaps it is the one.
		const item =
			items.find((candidate) => {
				const target = getItemTargetRange(candidate);
				return target.from === from && target.to === to;
			}) ??
			items.find(
				(candidate) =>
					candidate.kind === "source-thread" &&
					candidate.anchorText !== null &&
					candidate.from < to &&
					candidate.to > from,
			);
		if (!item) return;

		this.selectedItemId = item.id;
		this.pickSourceKey = sourceKeyOf(state, null);
		this.replyDraftItemId = item.id;
		this.replyDraftTarget = toDraftTarget(item);
		this.render();
		if (options?.focusReply) {
			this.containerEl
				.querySelector<HTMLTextAreaElement>(
					`[data-critic-item-id="${CSS.escape(item.id)}"] .critic-thread-textarea`,
				)
				?.focus();
		}
	}

	private render(): void {
		if (this.closed) return;
		this.captureComposerValues();
		const focusSnapshot = this.captureComposerFocus();
		this.renderContent();
		this.restoreComposerFocus(focusSnapshot);
	}

	private captureComposerValues(): void {
		const draft = this.contentEl.querySelector<HTMLTextAreaElement>(
			".critic-draft-textarea",
		);
		if (draft) this.draftText = draft.value;

		this.contentEl
			.querySelectorAll<HTMLTextAreaElement>(".critic-thread-textarea")
			.forEach((textarea) => {
				const itemId = textarea
					.closest("[data-critic-item-id]")
					?.getAttribute("data-critic-item-id");
				if (itemId) this.replyDrafts.set(itemId, textarea.value);
			});
	}

	/**
	 * Keep the caret in a composer across re-renders (e.g. a collaborator's
	 * edit refreshing the sidebar while the user is typing).
	 */
	private captureComposerFocus(): {
		selector: string;
		kind: "draft" | "edit" | "thread";
		start: number;
		end: number;
	} | null {
		const active = document.activeElement;
		if (
			!(active instanceof HTMLTextAreaElement) ||
			!this.contentEl.contains(active)
		) {
			return null;
		}
		let selector: string | null = null;
		let kind: "draft" | "edit" | "thread" | null = null;
		if (active.classList.contains("critic-draft-textarea")) {
			selector = ".critic-draft-textarea";
			kind = "draft";
		} else if (active.classList.contains("critic-edit-textarea")) {
			selector = ".critic-edit-textarea";
			kind = "edit";
		} else if (active.classList.contains("critic-thread-textarea")) {
			const card = active.closest("[data-critic-item-id]");
			const itemId = card?.getAttribute("data-critic-item-id");
			if (itemId) {
				selector = `[data-critic-item-id="${CSS.escape(itemId)}"] .critic-thread-textarea`;
				kind = "thread";
			}
		}
		if (!selector || !kind) return null;
		return {
			selector,
			kind,
			start: active.selectionStart,
			end: active.selectionEnd,
		};
	}

	private restoreComposerFocus(
		snapshot: {
			selector: string;
			kind: "draft" | "edit" | "thread";
			start: number;
			end: number;
		} | null,
	): void {
		if (!snapshot) return;
		let textarea = this.contentEl.querySelector<HTMLTextAreaElement>(
			snapshot.selector,
		);
		if (!textarea && snapshot.kind === "thread" && this.replyDraftItemId) {
			textarea = this.contentEl.querySelector<HTMLTextAreaElement>(
				`[data-critic-item-id="${CSS.escape(this.replyDraftItemId)}"] .critic-thread-textarea`,
			);
		}
		if (!textarea) return;
		textarea.focus();
		const length = textarea.value.length;
		textarea.setSelectionRange(
			Math.min(snapshot.start, length),
			Math.min(snapshot.end, length),
		);
	}

	private renderContent(): void {
		const root = this.contentEl;
		const state = this.plugin.getActiveReviewState();
		this.readOnly = state?.readOnly ?? false;
		const externalState = state
			? null
			: this.plugin.getActiveExternalCommentState();
		const sourceKey = sourceKeyOf(state, externalState);
		// Emptying the scroller collapses it and zeroes scrollTop; put it back
		// once the new content exists so a rebuild doesn't move the viewport.
		const scrollTop = sidebarScrollTopForRender(
			this.lastRenderedSourceKey,
			sourceKey,
			root.scrollTop,
		);
		// A pick belongs to the note it was made in. When another note takes
		// over, drop it unless it was made for that note, as an activation from
		// a hover preview is.
		if (
			sidebarSourceChanged(this.lastRenderedSourceKey, sourceKey) &&
			this.pickSourceKey !== sourceKey
		) {
			this.selectedItemId = null;
			this.replyDraftItemId = null;
			this.replyDraftTarget = null;
			this.editingCommentId = null;
		}
		this.resetCommentRenderScope();
		root.empty();
		root.addClass("critic-sidebar");
		const selectedId = this.renderBody(root, state, externalState);
		this.lastRenderedSourceKey = sourceKey;
		root.scrollTop = scrollTop;
		this.scrollSelectedIntoView(root, selectedId);
	}

	/** Returns the id of the visibly selected card, if any. */
	private renderBody(
		root: HTMLElement,
		state: ActiveReviewState | null,
		externalState: ExternalCommentState | null,
	): string | null {
		if (!state) {
			if (externalState) {
				this.renderHeader(root, externalState.title);
				this.renderExternalComments(root, externalState);
				return null;
			}
		}
		this.renderHeader(root, state?.file.basename ?? "Relay Comments");
		if (!state) {
			this.renderEmptyState(root, "Open a Markdown note to review comments and suggestions.");
			return null;
		}

		const items = reviewItemsFor(state);
		this.reconcileReplyDraft(items);
		if (items.length > 0) {
			root.createDiv({
				cls: "critic-sidebar-counts",
				text: formatCounts(items),
			});
		}

		this.syncDraftFocus(state.commentDraft);
		const draft = state.commentDraft;

		if (items.length === 0) {
			if (draft) {
				this.renderDraft(root, draft);
			} else {
				this.renderEmptyState(
					root,
					"No comments or suggestions in this note yet. Select text and choose “Add comment” to start a discussion.",
				);
			}
			return null;
		}

		const list = root.createDiv({ cls: "critic-sidebar-list" });
		let visiblySelectedId: string | null = null;
		// The draft renders at the list position its comment will occupy
		// once saved (document order), so saving never reorders the card
		// out from under the author.
		let draftRendered = false;
		for (const item of items) {
			if (draft && !draftRendered && draft.from <= item.from) {
				this.renderDraft(list, draft);
				draftRendered = true;
			}
			const selected = this.renderItem(
				list,
				item,
				isSelected(item, state.activeMarkId),
				state.file.path,
			);
			// The card the user picked wins over the one the editor cursor
			// happens to sit in; both render as selected.
			if (selected && (!visiblySelectedId || item.id === this.selectedItemId)) {
				visiblySelectedId = item.id;
			}
		}
		if (draft && !draftRendered) {
			this.renderDraft(list, draft);
		}
		return visiblySelectedId;
	}

	private renderExternalComments(
		root: HTMLElement,
		state: ExternalCommentState,
	): void {
		const groups = groupExternalCommentComponents(state.comments);
		if (state.comments.length === 0) {
			this.renderEmptyState(root, "No rendered comments in this view.");
			return;
		}

		root.createDiv({
			cls: "critic-sidebar-counts",
			text: `${state.comments.length} ${
				state.comments.length === 1 ? "comment" : "comments"
			} from this view`,
		});
		const list = root.createDiv({ cls: "critic-sidebar-list" });
		for (const group of groups) {
			this.renderExternalCommentGroup(list, group, state.filePath);
		}
	}

	private reconcileReplyDraft(items: ReviewItem[]): void {
		if (!this.replyDraftItemId || !this.replyDraftTarget) return;
		const replacement = reconcileDraftTarget(
			this.replyDraftTarget,
			items.map(toDraftTarget),
		);
		if (!replacement) return;

		const previousId = this.replyDraftItemId;
		if (replacement.id !== previousId) {
			if (this.replyDrafts.has(previousId)) {
				this.replyDrafts.set(
					replacement.id,
					this.replyDrafts.get(previousId) ?? "",
				);
				this.replyDrafts.delete(previousId);
			}
			if (this.selectedItemId === previousId) {
				this.selectedItemId = replacement.id;
			}
			this.replyDraftItemId = replacement.id;
		}
		this.replyDraftTarget = replacement;
	}

	private renderExternalCommentGroup(
		parent: HTMLElement,
		group: ExternalCommentGroup,
		filePath: string | null,
	): void {
		const itemId = `external:${group.snapshotKey}`;
		const selected = this.selectedItemId === itemId;
		const card = parent.createDiv({
			cls: selected
				? "critic-card critic-card-selected critic-external-card"
				: "critic-card critic-external-card",
			attr: {
				tabindex: "0",
				role: "button",
				"data-critic-item-id": itemId,
				"data-critic-type": "comment",
				...(group.status
					? { "data-critic-status": group.status }
					: {}),
			},
		});
		card.addEventListener("mousedown", (event) => {
			if (event.button !== 0) return;
			if ((event.target as HTMLElement).closest("button, textarea, input, a")) {
				return;
			}
			if (selected) return;
			this.locateExternalComment(itemId, group.comments[0]);
		});
		card.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			if (
				(event.target as HTMLElement).closest("button, textarea, input, a")
			) {
				return;
			}
			event.preventDefault();
			this.locateExternalComment(itemId, group.comments[0]);
		});

		if (group.label || group.status === "resolved") {
			const eyebrow = card.createDiv({ cls: "critic-card-eyebrow" });
			if (group.label) {
				eyebrow.createSpan({
					cls: "critic-eyebrow-label",
					text: group.label,
				});
			}
			if (group.status === "resolved") {
				eyebrow.createSpan({
					cls: "critic-thread-preview-badge",
					text: "Resolved",
				});
			}
		}

		const messages = card.createDiv({ cls: "critic-thread-messages" });
		for (const comment of group.comments) {
			this.renderExternalCommentMessage(messages, comment, filePath);
		}
	}

	private renderExternalCommentMessage(
		parent: HTMLElement,
		comment: ExternalCommentComponent,
		filePath: string | null,
	): void {
		const message = parent.createDiv({ cls: "critic-thread-message" });
		const identity = this.plugin.getReviewerIdentityForExternalAuthor(
			comment.author,
			filePath,
		);
		if (identity.source !== "fallback") {
			this.renderCommentHeader(message, { identity });
		}
		message.createDiv({
			cls: "critic-message-text",
			text: comment.bodyText,
		});
	}

	private locateExternalComment(
		itemId: string,
		comment: ExternalCommentComponent,
	): void {
		this.selectedItemId = itemId;
		this.pickSourceKey = this.lastRenderedSourceKey;
		this.replyDraftItemId = null;
		this.replyDraftTarget = null;
		this.editingCommentId = null;
		this.plugin.revealExternalComment(comment);
		this.render();
	}

	private renderHeader(root: HTMLElement, title: string): void {
		const header = root.createDiv({ cls: "critic-sidebar-header" });
		header.createEl("h3", { text: title });
		if (this.readOnly) {
			header.createSpan({ cls: "critic-sidebar-readonly", text: "Read-only" });
		}
		const closeButton = header.createEl("button", {
			cls: "critic-icon-button critic-sidebar-close-button",
			attr: { "aria-label": "Close review sidebar" },
		});
		setTooltip(closeButton, "Close review sidebar");
		setIcon(closeButton, "x");
		closeButton.addEventListener("click", (event) => {
			event.stopPropagation();
			this.plugin.closeReviewSidebar(this.leaf);
		});
	}

	private renderEmptyState(root: HTMLElement, text: string): void {
		const empty = root.createDiv({ cls: "critic-sidebar-empty" });
		const icon = empty.createDiv({ cls: "critic-sidebar-empty-icon" });
		setIcon(icon, "message-square-text");
		empty.createDiv({ cls: "critic-sidebar-empty-text", text });
	}

	private syncDraftFocus(draft: CommentDraft | null): void {
		const draftKey = draft ? commentDraftKey(draft) : null;
		if (draftKey !== this.lastDraftKey) {
			this.draftText = "";
			if (draftKey) {
				this.pendingFocus = { kind: "draft", key: draftKey };
			}
		}
		this.lastDraftKey = draftKey;
	}

	private scrollSelectedIntoView(
		root: HTMLElement,
		selectedId: string | null,
	): void {
		if (!selectedId) return;

		root
			.querySelector(`[data-critic-item-id="${CSS.escape(selectedId)}"]`)
			?.scrollIntoView({ block: "nearest" });
	}

	private installOutsideClickListener(): void {
		if (this.removeOutsideClickListener) return;
		const handler = (event: MouseEvent) => {
			if (!this.selectedItemId && !this.replyDraftItemId && !this.editingCommentId) return;
			const target = event.target as HTMLElement | null;
			if (!target) return;
			if (this.contentEl.contains(target)) {
				// Keep Close mounted between mousedown and click. Detaching
				// the leaf will dispose the selected thread and its drafts.
				if (target.closest(".critic-sidebar-close-button")) return;
				const clickedCard = target.closest(".critic-card");
				if (clickedCard && this.contentEl.contains(clickedCard)) return;
			}
			if (target.closest(".cm-critic-thread-anchor")) {
				return;
			}

			this.selectedItemId = null;
			this.replyDraftItemId = null;
			this.replyDraftTarget = null;
			this.editingCommentId = null;
			this.render();
		};
		document.addEventListener("mousedown", handler, true);
		this.removeOutsideClickListener = () => {
			document.removeEventListener("mousedown", handler, true);
		};
	}

	private renderDraft(parent: HTMLElement, draft: CommentDraft): void {
		const draftKey = commentDraftKey(draft);
		const card = parent.createDiv({
			cls: "critic-card critic-draft-card critic-composer-shell",
		});
		this.renderCommentHeader(card, {
			identity: this.plugin.getCurrentReviewerIdentity(),
		});

		// Gate on the normalized text: a marker-only selection normalizes
		// to nothing, and an empty quote block is just a stray rail.
		const draftQuote = normalizeQuoteText(draft.selectedText);
		if (draftQuote.length > 0) {
			card.createDiv({
				cls: "critic-card-quote",
				text: draftQuote,
			});
		}
		const textarea = card.createEl("textarea", {
			cls: "critic-composer-textarea critic-draft-textarea",
			attr: { placeholder: "Write a comment…" },
		});
		textarea.value = this.draftText;
		this.installTextareaEventGuards(textarea);
		textarea.addEventListener("input", () => {
			this.draftText = textarea.value;
		});
		this.renderComposerHint(card, textarea);
		this.keepComposerVisible(textarea, card);
		const actions = card.createDiv({ cls: "critic-composer-actions" });
		const submit = this.addTextButton(
			actions,
			"Comment",
			() => this.commitDraftComment(textarea),
			{ primary: true },
		);
		this.addTextButton(actions, "Cancel", () => {
			void this.cancelDraftComment(textarea);
		});
		this.addComposerHelpButton(actions);
		bindSubmitToContent(textarea, submit, card);
		this.composerSubmits.set(textarea, () => {
			if (!submit.disabled) {
				this.commitDraftComment(textarea);
			}
		});
		textarea.addEventListener("keydown", (event) => {
			event.stopPropagation();
			if (event.key === "Escape") {
				event.preventDefault();
				void this.cancelDraftComment(textarea);
				return;
			}
			if (!isComposerSubmitKey(event)) return;
			event.preventDefault();
			if (!submit.disabled) {
				this.commitDraftComment(textarea);
			}
		});
		this.consumePendingFocus("draft", draftKey, textarea);
	}

	private async cancelDraftComment(textarea: HTMLTextAreaElement): Promise<void> {
		if (!(await this.confirmDiscardIfNeeded(textarea.value.trim().length > 0))) {
			textarea.focus();
			return;
		}
		if (!this.closed) this.plugin.cancelCommentDraft();
	}

	private commitDraftComment(textarea: HTMLTextAreaElement): void {
		const value = textarea.value.trim();
		if (value.length === 0) return;
		void this.plugin.commitCommentDraft(value);
	}

	private renderItem(
		parent: HTMLElement,
		item: ReviewItem,
		selected: boolean,
		filePath: string,
	): boolean {
		const isThreadSelected =
			selected || this.selectedItemId === item.id || this.replyDraftItemId === item.id;
		const card = parent.createDiv({
			cls: [
				"critic-card",
				...(isThreadSelected ? ["critic-card-selected"] : []),
				...(this.selectedItemId === item.id ? ["critic-card-current"] : []),
			],
			attr: {
				tabindex: "0",
				role: "button",
				"data-critic-item-id": item.id,
				"data-critic-type": item.type,
			},
		});
		// Select on mousedown: selecting a card changes the layout (reply box
		// appears/disappears), and waiting for a full click would let the card
		// move out from under the cursor before mouseup.
		card.addEventListener("mousedown", (event) => {
			if (event.button !== 0) return;
			if ((event.target as HTMLElement).closest("button, textarea, input, a")) {
				return;
			}
			// A source comment's body selects its card on click instead, so text can be selected.
			if (item.kind === "source-thread" && (event.target as HTMLElement).closest(".critic-message-text")) {
				return;
			}
			if (this.selectedItemId === item.id) return;
			this.locateItem(item);
		});
		card.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			if (
				(event.target as HTMLElement).closest("button, textarea, input, a")
			) {
				return;
			}
			event.preventDefault();
			this.locateItem(item);
		});

		if (item.kind === "anchored-comment") {
			this.renderAnchoredThread(card, item, isThreadSelected, filePath);
			return isThreadSelected;
		}
		if (item.kind === "source-thread") {
			this.renderSourceThread(card, item, isThreadSelected, filePath);
			return isThreadSelected;
		}
		if (item.kind === "native-highlight") {
			const toolbar = card.createDiv({ cls: "critic-thread-toolbar" });
			this.addCardActions(toolbar, item);
			this.renderTypeEyebrow(card, "highlight");
			this.renderHighlightQuote(
				card,
				item.highlight.text,
				item.highlight.color,
			);
			this.renderReplyComposer(
				card,
				item,
				(value) => this.plugin.insertReplyToMark(item.highlight, value),
				isThreadSelected,
			);
			return isThreadSelected;
		}

		const toolbar = card.createDiv({ cls: "critic-thread-toolbar" });
		this.addCardActions(toolbar, item);
		this.renderTypeEyebrow(card, item.mark.type);
		const identity = this.plugin.getReviewerIdentityForMark(item.mark, filePath);
		if (identity.source !== "fallback") {
			this.renderCommentHeader(card, { identity, mark: item.mark });
		}
		this.renderMarkBody(card, item.mark);
		this.renderReplyComposer(
			card,
			item,
			(value) => this.plugin.insertReplyToMark(item.mark, value),
			isThreadSelected,
		);
		return isThreadSelected;
	}

	private renderAnchoredThread(
		card: HTMLElement,
		item: Extract<ReviewItem, { kind: "anchored-comment" }>,
		selected: boolean,
		filePath: string,
	): void {
		const toolbar = card.createDiv({ cls: "critic-thread-toolbar" });
		this.addCardActions(toolbar, item);

		if (reviewAnchorType(item.anchor) === "highlight") {
			const presentation = reviewAnchorHighlight(item.anchor);
			this.renderHighlightQuote(
				card,
				presentation.text,
				presentation.color,
			);
		} else if (
			item.anchor.kind === "critic" &&
			isSuggestionMark(item.anchor.mark)
		) {
			this.renderTypeEyebrow(card, item.anchor.mark.type);
			const identity = this.plugin.getReviewerIdentityForMark(
				item.anchor.mark,
				filePath,
			);
			if (identity.source !== "fallback") {
				this.renderCommentHeader(card, { identity, mark: item.anchor.mark });
			}
			this.renderMarkBody(card, item.anchor.mark);
		} else if (item.anchorWord) {
			this.renderHighlightQuote(card, item.anchorWord, "default");
		} else {
			// Nothing in the note stands for this thread, so the card says
			// what it is; the row also keeps the first message clear of the
			// floating toolbar.
			this.renderTypeEyebrow(card, "comment");
		}

		this.renderThreadMessages(card, item.comments, filePath, item);
		if (!this.isEditingInItem(item)) {
			const target =
				item.comments[item.comments.length - 1] ?? reviewAnchorTarget(item.anchor);
			this.renderReplyComposer(
				card,
				item,
				(value) => this.plugin.insertReplyToMark(target, value),
				selected,
			);
		}
	}

	private renderSourceThread(
		card: HTMLElement,
		item: Extract<ReviewItem, { kind: "source-thread" }>,
		selected: boolean,
		filePath: string,
	): void {
		card.addClass("critic-source-thread");
		const toolbar = card.createDiv({ cls: "critic-thread-toolbar" });
		this.addCardActions(toolbar, item);
		const root = item.thread.comments[0];
		const resolved = Boolean(root?.resolved);
		if (item.anchorText) {
			this.renderHighlightQuote(card, item.anchorText, "default");
		} else {
			const eyebrow = card.createDiv({ cls: "critic-card-eyebrow" });
			eyebrow.createSpan({
				cls: "critic-eyebrow-label",
				text: item.thread.anchor ? "Comment" : "Comment on text that is gone",
			});
		}
		if (resolved) {
			card.addClass("critic-source-thread-resolved");
			card.createDiv({ cls: "critic-card-eyebrow" }).createSpan({
				cls: "critic-thread-preview-badge",
				text: "Resolved",
			});
		}

		const unread = item.thread.comments.filter((comment) => comment.unread);
		// A resolved thread shows its first comment only, unless a reply in it is unread.
		const shown = resolved && unread.length === 0 && !selected
			? item.thread.comments.slice(0, 1)
			: item.thread.comments;
		const messages = card.createDiv({ cls: "critic-thread-messages" });
		const bodies = new Map<string, { body: HTMLElement; rendered: Promise<void> }>();
		const levels = treeLevels(item.thread.comments);
		const laidOut = shown.map((comment) => ({ ...comment, level: levels.get(comment.id) ?? 0 }));
		const columns = branchColumns(laidOut);
		const hanging = branchesHangFrom(laidOut);
		shown.forEach((comment, index) => {
			bodies.set(
				comment.id,
				this.renderSourceMessage(messages, item, comment, filePath, columns[index] ?? [], hanging.has(comment.id)),
			);
		});
		// A reply about part of its parent marks that part in the parent's body, once that body is rendered.
		for (const comment of shown) {
			const parent = comment.quote && comment.parentId ? bodies.get(comment.parentId) : undefined;
			// The page collapses whitespace, so the quote is searched for collapsed too.
			const quote = comment.quote?.replace(/\s+/g, " ").trim();
			if (!parent || !quote) continue;
			void parent.rendered.then(() => {
				if (!parent.body.isConnected) return;
				markText(parent.body, quote, 0, (mark) => mark.addClass("critic-source-quoted"));
			});
		}
		if (selected && unread.length > 0) {
			this.markSourceCommentsSeen(item, unread);
		}

		const target = sourceReplyTarget(item.thread, this.sourceReplyTargets.get(item.id));
		const picked = target.kind === "picked" ? target.comment : undefined;
		const quote = picked ? this.sourceReplyQuotes.get(item.id) : undefined;
		this.renderReplyComposer(
			card,
			item,
			(value) => this.sendSourceReply(item, value),
			selected,
			picked ? replyPlaceholder(picked, quote) : "Reply…",
		);
	}

	/**
	 * Send a reply from a source thread's card, to the target as it is when it's sent, not as
	 * it was when the card was drawn: a pick forgotten after a refusal must let the next send
	 * go to the thread, with no redraw in between.
	 */
	private async sendSourceReply(item: Extract<ReviewItem, { kind: "source-thread" }>, value: string): Promise<boolean> {
		const target = sourceReplyTarget(item.thread, this.sourceReplyTargets.get(item.id));
		if (target.kind === "gone") {
			// Sending it to the thread instead could put it on another branch: keep the draft.
			new Notice("The comment you chose to answer is gone; choose one again, or send to reply to the thread.");
			this.forgetSourceReplyTarget(item.id);
			return false;
		}
		const picked = target.kind === "picked" ? target.comment : undefined;
		const quote = picked ? this.sourceReplyQuotes.get(item.id) : undefined;
		const sent = await this.runSourceAction("reply", () =>
			item.source.reply(
				item.path,
				{ threadId: item.thread.id, commentId: picked?.id ?? null },
				value,
				quote ? { quote } : undefined,
			),
		);
		if (sent) this.forgetSourceReplyTarget(item.id);
		return sent;
	}

	private forgetSourceReplyTarget(itemId: string): void {
		this.sourceReplyTargets.delete(itemId);
		this.sourceReplyQuotes.delete(itemId);
	}

	private renderSourceMessage(
		parent: HTMLElement,
		item: Extract<ReviewItem, { kind: "source-thread" }>,
		comment: SourceComment,
		filePath: string,
		columns: readonly BranchColumn[],
		branchesHang: boolean,
	): { body: HTMLElement; rendered: Promise<void> } {
		const message = parent.createDiv({
			cls: [
				"critic-thread-message",
				"critic-source-message",
				...(branchesHang ? ["critic-source-branches-hang"] : []),
				...(comment.unread ? ["critic-source-unread"] : []),
				...(comment.resolved ? ["critic-source-resolved"] : []),
			],
		});
		message.setCssProps({ "--critic-source-level": String(columns.length) });
		if (columns.length > 0) {
			const gutter = message.createDiv({ cls: "critic-source-branches", attr: { "aria-hidden": "true" } });
			for (const column of columns) gutter.createSpan({ cls: `critic-source-branch critic-source-branch-${column}` });
		}
		const identity = this.plugin.getReviewerIdentityForSourceComment(comment, filePath);
		this.renderCommentHeader(message, { identity, date: comment.timestamp });
		if (columns.length > 0) alignBranchTick(message);
		// The quote and body, which the line of a comment's branches runs down beside.
		const content = message.createDiv({ cls: "critic-source-content" });
		if (comment.quote) {
			content.createDiv({ cls: "critic-source-reply-quote", text: comment.quote });
		}
		const body = content.createDiv({ cls: "critic-message-text" });
		const rendered = renderCommentBody(body, comment.body, {
			app: this.app,
			component: this.getCommentRenderScope(),
			sourcePath: filePath,
			hoverParent: this,
			openInternalLinks: true,
		});
		if (!this.readOnly) this.addSourceMessageActions(message, item, comment, body);
		// The card's mousedown leaves a press in a body alone, so a first drag over an
		// unselected card selects text; a click without a selection selects the card.
		body.addEventListener("click", (event) => {
			// A link or a checkbox in the comment does its own thing.
			if ((event.target as HTMLElement).closest("button, textarea, input, a")) return;
			if (this.selectedItemId === item.id || selectionIn(body) !== null) return;
			this.locateItem(item);
		});
		return { body, rendered };
	}

	private addSourceMessageActions(
		message: HTMLElement,
		item: Extract<ReviewItem, { kind: "source-thread" }>,
		comment: SourceComment,
		body: HTMLElement,
	): void {
		const header = message.querySelector<HTMLElement>(".critic-comment-header");
		if (!header) return;
		const actions = header.createDiv({ cls: "critic-card-actions critic-message-actions" });
		const button = actions.createEl("button", {
			cls: "critic-icon-button",
			attr: { "aria-label": "More actions" },
		});
		setTooltip(button, "More actions");
		setIcon(button, "more-horizontal");
		// Pressing the button mustn't collapse the reader's selection before the click reads it.
		button.addEventListener("mousedown", (event) => event.preventDefault());
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			const menu = new Menu();
			const about = selectionIn(body);
			if (about) {
				menu.addItem((menuItem) => {
					menuItem.setTitle("Reply to the selected text").setIcon("text-quote").onClick(() => {
						this.pickSourceReplyTarget(item, comment, about);
					});
				});
			}
			menu.addItem((menuItem) => {
				menuItem.setTitle("Reply to this comment").setIcon("reply").onClick(() => {
					this.pickSourceReplyTarget(item, comment, null);
				});
			});
			menu.addItem((menuItem) => {
				menuItem.setTitle("Resolve").setIcon("check").onClick(() => {
					void this.runSourceAction("resolve", () =>
						item.source.resolve(item.path, comment.id),
					);
				});
			});
			if (item.source.delete) this.addSourceDeleteItem(menu, item, comment, "Delete");
			menu.showAtMouseEvent(event);
		});
	}

	private pickSourceReplyTarget(
		item: Extract<ReviewItem, { kind: "source-thread" }>,
		comment: SourceComment,
		quote: string | null,
	): void {
		this.sourceReplyTargets.set(item.id, comment.id);
		if (quote) this.sourceReplyQuotes.set(item.id, quote);
		else this.sourceReplyQuotes.delete(item.id);
		this.selectedItemId = item.id;
		this.replyDraftItemId = item.id;
		this.replyDraftTarget = toDraftTarget(item);
		this.render();
		// Picking whom to answer means writing next; the placeholder still shows until typing starts.
		this.containerEl
			.querySelector<HTMLTextAreaElement>(
				`[data-critic-item-id="${CSS.escape(item.id)}"] .critic-thread-textarea`,
			)
			?.focus();
	}

	private addSourceDeleteItem(
		menu: Menu,
		item: Extract<ReviewItem, { kind: "source-thread" }>,
		comment: SourceComment | undefined,
		title: string,
	): void {
		const remove = item.source.delete?.bind(item.source);
		if (!comment || !remove) return;
		menu.addItem((menuItem) => {
			menuItem.setTitle(title).setIcon("trash").onClick(async () => {
				if (!(await confirmDeleteComment(this.app))) return;
				await this.runSourceAction("delete", () => remove(item.path, comment.id));
			});
		});
	}

	private markSourceCommentsSeen(
		item: Extract<ReviewItem, { kind: "source-thread" }>,
		unread: SourceComment[],
	): void {
		const fresh = unread.filter((comment) => !this.sourceSeenSent.has(`${item.id}\u0000${comment.id}`));
		if (fresh.length === 0 || !item.source.seen) return;
		try {
			item.source.seen(item.path, fresh.map((comment) => comment.id));
			for (const comment of fresh) this.sourceSeenSent.add(`${item.id}\u0000${comment.id}`);
		} catch (error) {
			console.error(`[Relay Comments] thread source "${item.source.id}" failed to mark comments read`, error);
		}
	}

	/** Runs a source's action; a failure is reported and returns false, so a reply's text is kept. */
	private async runSourceAction(label: string, action: () => Promise<void>): Promise<boolean> {
		try {
			await action();
			return true;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			new Notice(`Couldn't ${label}: ${message}`);
			return false;
		}
	}

	private renderThreadMessages(
		card: HTMLElement,
		comments: CriticMark[],
		filePath: string,
		item: ReviewItem,
	): void {
		const thread = card.createDiv({ cls: "critic-thread-messages" });
		for (const comment of comments) {
			this.renderThreadMessage(thread, comment, filePath, item);
		}
	}

	private renderThreadMessage(
		parent: HTMLElement,
		comment: CriticMark,
		filePath: string,
		item: ReviewItem,
	): void {
		const author = this.plugin.getReviewerIdentityForMark(comment, filePath);
		const message = parent.createDiv({ cls: "critic-thread-message" });
		this.renderCommentHeader(message, {
			identity: author,
			mark: comment,
			onEdit: () => this.startEditingComment(comment, item),
		});
		if (this.editingCommentId === comment.id) {
			this.renderCommentEditor(message, item, comment);
		} else {
			void renderCommentBody(
				message.createDiv({ cls: "critic-message-text" }),
				comment.content,
				{
					app: this.app,
					component: this.getCommentRenderScope(),
					sourcePath: filePath,
					hoverParent: this,
					openInternalLinks: true,
				},
			);
		}
	}

	private resetCommentRenderScope(): void {
		this.clearCommentRenderScope();
		this.commentRenderScope = this.addChild(new Component());
	}

	private clearCommentRenderScope(): void {
		if (!this.commentRenderScope) return;
		this.removeChild(this.commentRenderScope);
		this.commentRenderScope = null;
	}

	private getCommentRenderScope(): Component {
		if (!this.commentRenderScope) {
			this.commentRenderScope = this.addChild(new Component());
		}
		return this.commentRenderScope;
	}

	private renderCommentHeader(
		parent: HTMLElement,
		options: CommentHeaderOptions,
	): void {
		const header = parent.createDiv({ cls: "critic-comment-header" });
		const identity = header.createDiv({ cls: "critic-comment-identity" });
		this.renderAvatar(identity, options.identity);
		const byline = identity.createDiv({ cls: "critic-comment-byline" });
		byline.createDiv({ cls: "critic-comment-author", text: options.identity.name });
		const date = options.mark
			? formatMarkDate(options.mark)
			: formatDateText(options.date);
		if (date) {
			byline.createDiv({ cls: "critic-comment-date", text: date });
		}
		if (options.onEdit) {
			this.addCommentActions(header, options.onEdit);
		}
	}

	private renderTypeEyebrow(parent: HTMLElement, type: CriticMarkType): void {
		const label = MARK_TYPE_LABELS[type];
		if (!label) return;
		const eyebrow = parent.createDiv({ cls: "critic-card-eyebrow" });
		eyebrow.createSpan({ cls: "critic-eyebrow-label", text: label });
	}

	private renderAvatar(parent: HTMLElement, identity: ReviewerIdentity): void {
		if (identity.picture) {
			parent.createEl("img", {
				cls: "critic-avatar critic-avatar-image",
				attr: {
					src: identity.picture,
					alt: "",
				},
			});
			return;
		}

		const unknown = identity.source === "fallback";
		const avatar = parent.createDiv({
			cls: unknown ? "critic-avatar critic-avatar-unknown" : "critic-avatar",
			text: unknown ? "?" : initials(identity.name),
		});
		if (!unknown && identity.color) {
			avatar.setCssStyles({ backgroundColor: identity.color });
		}
	}

	private renderMarkBody(card: HTMLElement, mark: CriticMark): void {
		if (mark.type === "highlight") {
			const presentation = highlightPresentation(mark.content);
			this.renderHighlightQuote(card, presentation.text, presentation.color);
			return;
		}

		const body = card.createDiv({ cls: "critic-card-body critic-card-diff" });
		const addChip = (cls: string, text: string): void => {
			const content = normalizeWhitespace(text);
			if (content.length === 0) return;
			body.createSpan({ cls: `critic-chip ${cls}`, text: content });
		};
		switch (mark.type) {
			case "addition":
				addChip("critic-chip-new", mark.content);
				break;
			case "deletion":
				addChip("critic-chip-old", mark.content);
				break;
			case "substitution": {
				addChip("critic-chip-old", mark.oldText ?? "");
				if (
					normalizeWhitespace(mark.oldText ?? "").length > 0 &&
					normalizeWhitespace(mark.newText ?? "").length > 0
				) {
					body.createSpan({ cls: "critic-diff-arrow", text: "→" });
				}
				addChip("critic-chip-new", mark.newText ?? "");
				break;
			}
			default:
				body.setText(mark.content);
		}
	}

	private renderHighlightQuote(
		card: HTMLElement,
		text: string,
		color: HighlightColor,
	): void {
		const quote = normalizeQuoteText(text);
		if (quote.length === 0) return;
		card.createDiv({
			cls: `critic-card-quote ${highlightColorClass(color)}`,
			text: quote,
		});
	}

	private addCardActions(parent: HTMLElement, item: ReviewItem): void {
		if (this.readOnly) return;
		const actions = parent.createDiv({ cls: "critic-card-actions" });
		// A source thread that is resolved stays resolved; the API has no reopening.
		const resolvedSourceThread = item.kind === "source-thread" && Boolean(item.thread.comments[0]?.resolved);
		if (!resolvedSourceThread) this.addResolveButton(actions, item);
		if (itemHasSecondaryActions(item)) {
			this.addOverflowMenu(actions, item);
		}
	}

	private addResolveButton(parent: HTMLElement, item: ReviewItem): void {
		// setTooltip, never the title attribute: a title makes the browser's
		// native tooltip appear alongside Obsidian's styled one.
		const button = parent.createEl("button", {
			cls: "critic-icon-button critic-check-button",
			attr: { "aria-label": "Resolve" },
		});
		setTooltip(button, "Resolve");
		setIcon(button, "check");
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			this.resolveReviewItem(item);
		});
	}

	private addOverflowMenu(parent: HTMLElement, item: ReviewItem): void {
		const button = parent.createEl("button", {
			cls: "critic-icon-button",
			attr: { "aria-label": "More actions" },
		});
		setTooltip(button, "More actions");
		setIcon(button, "more-horizontal");
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			const menu = new Menu();
			const suggestion =
				item.kind === "anchored-comment"
					? item.anchor.kind === "critic" &&
						isSuggestionMark(item.anchor.mark)
						? item.anchor.mark
						: null
					: item.kind === "mark" && isSuggestionMark(item.mark)
						? item.mark
						: null;
			if (item.kind === "source-thread" && item.source.delete) {
				this.addSourceDeleteItem(menu, item, item.thread.comments[0], "Delete thread");
			}
			if (suggestion) {
				menu.addItem((menuItem) => {
					menuItem
						.setTitle("Accept suggestion")
						.setIcon("check")
						.onClick(() => this.applySuggestionAction(item, "accept"));
				});
				menu.addItem((menuItem) => {
					menuItem
						.setTitle("Reject suggestion")
						.setIcon("x")
						.onClick(() => this.applySuggestionAction(item, "reject"));
				});
			}
			menu.showAtMouseEvent(event);
		});
	}

	private addCommentActions(parent: HTMLElement, onEdit: () => void): void {
		if (this.readOnly) return;
		const actions = parent.createDiv({
			cls: "critic-card-actions critic-message-actions",
		});
		const button = actions.createEl("button", {
			cls: "critic-icon-button",
			attr: { "aria-label": "More actions" },
		});
		setTooltip(button, "More actions");
		setIcon(button, "more-horizontal");
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			const menu = new Menu();
			menu.addItem((menuItem) => {
				menuItem.setTitle("Edit").setIcon("pencil").onClick(onEdit);
			});
			menu.showAtMouseEvent(event);
		});
	}

	private addTextButton(
		parent: HTMLElement,
		label: string,
		callback: () => void,
		options: { primary?: boolean } = {},
	): HTMLButtonElement {
		const button = parent.createEl("button", {
			text: label,
			attr: { type: "button" },
		});
		button.addClass("critic-text-button");
		if (options.primary) {
			button.addClass("critic-button-primary");
		}
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			callback();
		});
		return button;
	}

	private renderComposerHint(
		parent: HTMLElement,
		textarea: HTMLTextAreaElement,
	): void {
		// Keyboard chords mean nothing on a phone; describe the visible
		// buttons for assistive tech instead.
		const hint = Platform.isMobile
			? "Use the buttons below the text field to submit or cancel"
			: formatComposerSubmitHint(Platform.isMacOS);
		const descriptionId = `relay-comments-composer-hint-${++this.composerHintId}`;
		textarea.setAttr("aria-describedby", descriptionId);
		const description = parent.createDiv({
			cls: "critic-composer-hint-sr",
			attr: { id: descriptionId },
		});
		description.setText(hint);
	}

	private addComposerHelpButton(
		parent: HTMLElement,
	): HTMLButtonElement | null {
		// The button's whole payload is a keyboard-shortcut tooltip;
		// there's nothing it can teach a phone.
		if (Platform.isMobile) return null;
		const hint = formatComposerSubmitHint(Platform.isMacOS);
		const tooltipId = `relay-comments-composer-help-${++this.composerHintId}`;
		const wrapper = parent.createSpan({ cls: "critic-composer-help" });
		const button = wrapper.createEl("button", {
			cls: "critic-icon-button critic-composer-help-button",
			attr: {
				type: "button",
				"aria-label": "Show composer shortcuts",
				"aria-describedby": tooltipId,
				"aria-expanded": "false",
			},
		});
		setIcon(button, "keyboard");
		wrapper.createDiv({
			cls: "critic-composer-help-tooltip",
			text: hint,
			attr: { id: tooltipId, role: "tooltip" },
		});

		const show = (): void => {
			wrapper.classList.remove("is-suppressed");
			button.setAttr("aria-expanded", "true");
		};
		const hide = (): void => button.setAttr("aria-expanded", "false");
		wrapper.addEventListener("mouseenter", show);
		wrapper.addEventListener("mouseleave", () => {
			if (document.activeElement !== button) hide();
		});
		button.addEventListener("focus", show);
		button.addEventListener("blur", hide);
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			button.focus();
			show();
		});
		button.addEventListener("keydown", (event) => {
			event.stopPropagation();
			if (event.key !== "Escape") return;
			event.preventDefault();
			wrapper.classList.add("is-suppressed");
			hide();
		});
		return button;
	}

	private installTextareaEventGuards(textarea: HTMLTextAreaElement): void {
		textarea.addEventListener("click", (event) => event.stopPropagation());
		textarea.addEventListener("keydown", (event) => event.stopPropagation());
		textarea.addEventListener("keypress", (event) => event.stopPropagation());
		textarea.addEventListener("keyup", (event) => event.stopPropagation());
	}

	private consumePendingFocus(
		kind: PendingFocus["kind"],
		key: string,
		textarea: HTMLTextAreaElement,
	): void {
		if (this.pendingFocus?.kind !== kind || this.pendingFocus.key !== key) {
			return;
		}
		window.setTimeout(() => {
			// A re-render may have replaced this textarea before the timeout
			// fired; keep the pending focus armed so the next render retries.
			if (!textarea.isConnected) return;
			if (this.pendingFocus?.kind === kind && this.pendingFocus.key === key) {
				this.pendingFocus = null;
			}
			textarea.focus();
			const end = textarea.value.length;
			textarea.setSelectionRange(end, end);
		}, 0);
	}

	private locateItem(item: ReviewItem): void {
		if (this.editingCommentId && !itemContainsComment(item, this.editingCommentId)) {
			this.editingCommentId = null;
		}
		this.selectedItemId = item.id;
		this.pickSourceKey = this.lastRenderedSourceKey;
		this.replyDraftItemId = item.id;
		this.replyDraftTarget = toDraftTarget(item);
		if (item.kind === "source-thread" && !item.anchorText) {
			this.render();
			return;
		}
		const range = getItemTargetRange(item);
		this.plugin.locateReviewRange(range.from, range.to, {
			focusEditor: false,
			select: false,
		});
	}

	private isEditingInItem(item: ReviewItem): boolean {
		return Boolean(this.editingCommentId && itemContainsComment(item, this.editingCommentId));
	}

	private startEditingComment(comment: CriticMark, item: ReviewItem): void {
		this.selectedItemId = item.id;
		this.replyDraftItemId = null;
		this.replyDraftTarget = null;
		this.editingCommentId = comment.id;
		this.editDrafts.set(comment.id, this.editDrafts.get(comment.id) ?? comment.content);
		this.pendingFocus = { kind: "edit", key: comment.id };
		const range = getItemTargetRange(item);
		this.plugin.locateReviewRange(range.from, range.to, {
			focusEditor: false,
			select: false,
		});
	}

	private renderCommentEditor(
		parent: HTMLElement,
		item: ReviewItem,
		comment: CriticMark,
	): void {
		const editor = parent.createDiv({
			cls: "critic-edit-composer critic-composer-shell",
		});
		const textarea = editor.createEl("textarea", {
			cls: "critic-composer-textarea critic-edit-textarea",
			attr: { placeholder: "Edit comment…" },
		});
		textarea.value = this.editDrafts.get(comment.id) ?? comment.content;
		this.installTextareaEventGuards(textarea);
		textarea.addEventListener("input", () => {
			this.editDrafts.set(comment.id, textarea.value);
		});
		this.renderComposerHint(editor, textarea);
		this.keepComposerVisible(textarea, editor);
		const actions = editor.createDiv({ cls: "critic-composer-actions" });
		const submit = this.addTextButton(
			actions,
			"Save",
			() => this.commitCommentEdit(item, comment, textarea),
			{ primary: true },
		);
		this.addTextButton(actions, "Cancel", () => {
			void this.cancelEditingComment(comment.id, textarea, comment.content);
		});
		this.addComposerHelpButton(actions);
		bindSubmitToContent(
			textarea,
			submit,
			editor,
			(value) => value.trim().length > 0 && value !== comment.content,
		);
		this.composerSubmits.set(textarea, () => {
			if (!submit.disabled) {
				this.commitCommentEdit(item, comment, textarea);
			}
		});
		textarea.addEventListener("keydown", (event) => {
			event.stopPropagation();
			if (event.key === "Escape") {
				event.preventDefault();
				void this.cancelEditingComment(comment.id, textarea, comment.content);
				return;
			}
			if (!isComposerSubmitKey(event)) return;
			event.preventDefault();
			if (!submit.disabled) {
				this.commitCommentEdit(item, comment, textarea);
			}
		});
		this.consumePendingFocus("edit", comment.id, textarea);
	}

	private async cancelEditingComment(
		commentId: string,
		textarea: HTMLTextAreaElement,
		originalValue: string,
	): Promise<void> {
		if (!(await this.confirmDiscardIfNeeded(textarea.value !== originalValue))) {
			textarea.focus();
			return;
		}
		this.editDrafts.delete(commentId);
		if (this.editingCommentId === commentId) {
			this.editingCommentId = null;
		}
		this.render();
	}

	private commitCommentEdit(
		item: ReviewItem,
		comment: CriticMark,
		textarea: HTMLTextAreaElement,
	): void {
		const value = textarea.value.trim();
		if (value.length === 0) return;
		const previousValue = textarea.value;
		textarea.value = "";
		this.editDrafts.delete(comment.id);
		this.editingCommentId = null;
		if (!this.plugin.updateCommentTextFromSidebar(comment, value)) {
			textarea.value = previousValue;
			this.editDrafts.set(comment.id, previousValue);
			this.editingCommentId = comment.id;
			this.selectedItemId = item.id;
			return;
		}
		this.selectedItemId = item.id;
		this.render();
	}

	private renderReplyComposer(
		card: HTMLElement,
		item: ReviewItem,
		send: (value: string) => Promise<boolean>,
		selected: boolean,
		placeholder = "Reply…",
	): void {
		if (!selected || this.readOnly) {
			return;
		}

		const composer = card.createDiv({
			cls: "critic-thread-composer critic-composer-shell",
		});
		const textarea = composer.createEl("textarea", {
			cls: "critic-thread-textarea",
			attr: { placeholder },
		});
		textarea.value = this.replyDrafts.get(item.id) ?? "";
		this.installTextareaEventGuards(textarea);
		textarea.addEventListener("input", () => {
			this.replyDrafts.set(item.id, textarea.value);
		});
		this.renderComposerHint(composer, textarea);
		this.keepComposerVisible(textarea, composer);
		const actions = composer.createDiv({ cls: "critic-composer-actions" });
		const submit = this.addTextButton(
			actions,
			"Reply",
			() => void this.commitThreadReply(item, send, textarea),
			{ primary: true },
		);
		this.addTextButton(actions, "Cancel", () => {
			void this.cancelThreadReply(item, textarea);
		});
		this.addComposerHelpButton(actions);
		bindSubmitToContent(textarea, submit, composer);
		this.composerSubmits.set(textarea, () => {
			if (!submit.disabled) {
				void this.commitThreadReply(item, send, textarea);
			}
		});
		textarea.addEventListener("keydown", (event) => {
			event.stopPropagation();
			if (event.key === "Escape") {
				event.preventDefault();
				void this.cancelThreadReply(item, textarea);
				return;
			}
			if (!isComposerSubmitKey(event)) return;
			event.preventDefault();
			if (!submit.disabled) {
				void this.commitThreadReply(item, send, textarea);
			}
		});
	}

	private async cancelThreadReply(
		item: ReviewItem,
		textarea: HTMLTextAreaElement,
	): Promise<void> {
		if (!(await this.confirmDiscardIfNeeded(textarea.value.trim().length > 0))) {
			textarea.focus();
			return;
		}
		this.replyDrafts.delete(item.id);
		this.forgetSourceReplyTarget(item.id);
		this.replyDraftItemId = null;
		this.replyDraftTarget = null;
		this.render();
	}

	private async confirmDiscardIfNeeded(hasChanges: boolean): Promise<boolean> {
		if (!hasChanges) return true;
		return confirmDiscardDraft(this.app);
	}

	private async commitThreadReply(
		item: ReviewItem,
		send: (value: string) => Promise<boolean>,
		textarea: HTMLTextAreaElement,
	): Promise<void> {
		const value = textarea.value.trim();
		if (value.length === 0) return;
		const previousValue = textarea.value;
		textarea.value = "";
		this.replyDrafts.delete(item.id);
		this.replyDraftItemId = null;
		this.replyDraftTarget = null;
		const inserted = await send(value);
		if (this.closed) return;
		if (!inserted) {
			textarea.value = previousValue;
			this.replyDrafts.set(item.id, previousValue);
			this.replyDraftItemId = item.id;
			this.replyDraftTarget = toDraftTarget(item);
			return;
		}
	}

	private keepComposerVisible(
		textarea: HTMLTextAreaElement,
		composer: HTMLElement,
	): void {
		textarea.addEventListener("focus", () => {
			window.requestAnimationFrame(() => {
				if (!textarea.isConnected || !composer.isConnected) return;
				composer.scrollIntoView({ block: "nearest", inline: "nearest" });
			});
		});
	}

	private resolveThread(
		item: Extract<ReviewItem, { kind: "anchored-comment" }>,
	): void {
		if (item.anchor.kind === "native-highlight") {
			this.plugin.replaceReviewRangeFromSidebar(
				item.anchor.highlight.to,
				item.to,
				"",
			);
		} else if (item.anchor.mark.type === "comment") {
			this.plugin.replaceReviewRangeFromSidebar(item.from, item.to, "");
		} else if (isSuggestionMark(item.anchor.mark)) {
			this.plugin.replaceReviewRangeFromSidebar(
				item.anchor.mark.to,
				item.to,
				"",
			);
		} else {
			this.plugin.replaceReviewRangeFromSidebar(
				item.from,
				item.to,
				replacementForMark(item.anchor.mark, "accept"),
			);
		}
		this.render();
	}

	private resolveReviewItem(item: ReviewItem): void {
		if (item.kind === "source-thread") {
			const root = item.thread.comments[0];
			if (root) {
				void this.runSourceAction("resolve", () =>
					item.source.resolve(item.path, root.id),
				);
			}
			return;
		}
		if (item.kind === "anchored-comment") {
			this.resolveThread(item);
		} else if (item.kind === "native-highlight") {
			this.plugin.replaceReviewRangeFromSidebar(
				item.highlight.from,
				item.highlight.to,
				item.highlight.text,
			);
			this.render();
		} else {
			this.applyMark(item.mark, "accept");
		}
	}

	private applySuggestionAction(item: ReviewItem, action: CriticAction): void {
		if (item.kind === "anchored-comment") {
			if (
				item.anchor.kind !== "critic" ||
				!isSuggestionMark(item.anchor.mark)
			) {
				return;
			}
			this.plugin.replaceReviewRangeFromSidebar(
				item.from,
				item.to,
				replacementForMark(item.anchor.mark, action),
			);
			this.render();
		} else if (item.kind === "mark") {
			this.applyMark(item.mark, action);
		}
	}

	private applyMark(mark: CriticMark, action: CriticAction): void {
		this.plugin.applyMarkActionFromSidebar(mark, action);
		this.render();
	}
}

function confirmDiscardDraft(app: App): Promise<boolean> {
	return new Promise((resolve) => {
		new DiscardDraftModal(app, resolve).open();
	});
}

function confirmDeleteComment(app: App): Promise<boolean> {
	return new Promise((resolve) => {
		new DiscardDraftModal(app, resolve, {
			title: "Delete this comment?",
			message: "The comment and every reply below it are removed from the note.",
			keep: "Keep",
			discard: "Delete",
		}).open();
	});
}

interface DiscardModalText {
	title: string;
	message: string;
	keep: string;
	discard: string;
}

const DISCARD_DRAFT_TEXT: DiscardModalText = {
	title: "Discard draft?",
	message: "Keep writing or discard this unsaved text.",
	keep: "Keep writing",
	discard: "Discard",
};

class DiscardDraftModal extends Modal {
	private resolved = false;

	constructor(
		app: App,
		private resolve: (discard: boolean) => void,
		private text: DiscardModalText = DISCARD_DRAFT_TEXT,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("critic-discard-modal");
		contentEl.createEl("h2", { text: this.text.title });
		contentEl.createDiv({
			cls: "critic-discard-message",
			text: this.text.message,
		});

		const actions = contentEl.createDiv({ cls: "critic-discard-actions" });
		const keepWriting = actions.createEl("button", {
			cls: "mod-cta",
			text: this.text.keep,
			attr: { type: "button" },
		});
		keepWriting.addEventListener("click", () => this.keepWriting());
		const discard = actions.createEl("button", {
			text: this.text.discard,
			attr: { type: "button" },
		});
		discard.addEventListener("click", () => this.discard());
		window.setTimeout(() => keepWriting.focus(), 0);
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolved = true;
			this.resolve(false);
		}
	}

	private keepWriting(): void {
		if (this.resolved) return;
		this.resolved = true;
		this.resolve(false);
		this.close();
	}

	private discard(): void {
		if (this.resolved) return;
		this.resolved = true;
		this.resolve(true);
		this.close();
	}
}

function getItemTargetRange(item: ReviewItem): { from: number; to: number } {
	if (item.kind === "source-thread") {
		return item.thread.anchor ?? { from: 0, to: 0 };
	}
	if (item.kind === "anchored-comment") {
		return {
			from: reviewAnchorFrom(item.anchor),
			to: reviewAnchorTo(item.anchor),
		};
	}
	if (item.kind === "native-highlight") {
		return { from: item.highlight.from, to: item.highlight.to };
	}
	return { from: item.mark.from, to: item.mark.to };
}

export function toDraftTarget(item: ReviewItem): DraftTarget {
	if (item.kind === "source-thread") {
		return {
			id: item.id,
			signature: `${item.kind}\u0000${item.source.id}\u0000${item.path}\u0000${item.thread.id}`,
			from: item.from,
		};
	}
	const type =
		item.kind === "anchored-comment"
			? reviewAnchorType(item.anchor)
			: item.type;
	const raw =
		item.kind === "anchored-comment"
			? reviewAnchorRaw(item.anchor)
			: item.kind === "native-highlight"
				? item.highlight.raw
				: item.mark.raw;
	return {
		id: item.id,
		signature: `${item.kind}\u0000${type}\u0000${raw}`,
		from: item.from,
	};
}

/** The text selected within `body` now, as a reply's quote; null when the selection is elsewhere or empty. */
function selectionIn(body: HTMLElement): string | null {
	const selection = body.ownerDocument.getSelection();
	if (!selection || selection.isCollapsed) return null;
	const { anchorNode, focusNode } = selection;
	if (!anchorNode || !focusNode || !body.contains(anchorNode) || !body.contains(focusNode)) return null;
	return selectedQuote(selection.toString());
}

/** A selection in a comment's body as a reply's quote: whitespace collapsed, or null when nothing is selected. */
export function selectedQuote(selected: string): string | null {
	const quote = selected.replace(/\s+/g, " ").trim();
	return quote.length > 0 ? quote : null;
}

/** What a source thread's composer says it answers. */
/**
 * What a reply from a source thread's card goes to: the comment the reader picked; the
 * thread, whose target the source chooses, when they picked none; or nothing, when the
 * comment they picked has left the thread (deleted while they wrote), since sending it to
 * the thread instead could put it on another branch.
 */
export function sourceReplyTarget(
	thread: SourceThread,
	pickedId: string | undefined,
): { kind: "picked"; comment: SourceComment } | { kind: "thread" } | { kind: "gone" } {
	if (pickedId === undefined) return { kind: "thread" };
	const comment = thread.comments.find((each) => each.id === pickedId);
	return comment ? { kind: "picked", comment } : { kind: "gone" };
}

/** The reply box's placeholder for a comment the reader picked from its menu, which may be anywhere in the thread. */
export function replyPlaceholder(target: { author: string; body: string }, quote: string | undefined): string {
	if (quote) return `Reply to ${target.author} about “${shortened(quote)}”…`;
	const opening = target.body.replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim();
	return opening ? `Reply to ${target.author}, “${shortened(opening)}”…` : `Reply to ${target.author}…`;
}

function shortened(text: string): string {
	return text.length > 40 ? `${text.slice(0, 39).trimEnd()}…` : text;
}

/** The note's items in document order: CriticMarkup's, then each source's threads merged in, orphans last. */
export function reviewItemsFor(state: ActiveReviewState): ReviewItem[] {
	const validMarks = state.marks
		.filter((mark) => mark.valid)
		.sort((a, b) => a.from - b.from || a.to - b.to);
	const items = buildReviewItems(validMarks, state.nativeHighlights, state.text);
	if (state.sourceThreads.length === 0) return items;
	const sourceItems = state.sourceThreads.map((entry) => sourceThreadItem(entry, state.text, state.file.path));
	return [...items, ...sourceItems].sort((a, b) => a.from - b.from || a.to - b.to);
}

function sourceThreadItem({ source, thread }: SourceThreadEntry, text: string, path: string): ReviewItem {
	const anchorText = anchoredText(text, thread.anchor);
	const from = anchorText !== null && thread.anchor ? thread.anchor.from : Number.MAX_SAFE_INTEGER;
	const to = anchorText !== null && thread.anchor ? thread.anchor.to : Number.MAX_SAFE_INTEGER;
	return {
		kind: "source-thread",
		// The note's path too: a copied note keeps its threads' ids, and its card mustn't share
		// a draft, a picked reply or read receipts with the original's.
		id: `source:${source.id}:${encodeURIComponent(path)}:${thread.id}`,
		type: "comment",
		source,
		thread,
		anchorText,
		path,
		from,
		to,
		line: anchorText === null ? 0 : text.slice(0, from).split("\n").length - 1,
	};
}

function buildReviewItems(
	marks: CriticMark[],
	nativeHighlights: NativeHighlight[],
	text: string,
): ReviewItem[] {
	const items: ReviewItem[] = [];

	for (const run of buildReviewRuns(text, marks, nativeHighlights)) {
		// Empty comments never render anywhere; the run's full extent is still
		// used for ranges so resolving a thread removes the markup completely.
		const visible = run.comments.filter(
			(comment) => comment.content.trim().length > 0,
		);

		if (visible.length > 0) {
			const word =
				run.anchor.kind === "critic" && run.anchor.mark.type === "comment"
					? findPrecedingWordRange(text, run.anchor.mark.from, marks)
					: null;
			items.push({
				kind: "anchored-comment",
				id: `thread:${reviewAnchorId(run.anchor)}`,
				type: reviewAnchorType(run.anchor),
				anchor: run.anchor,
				anchorWord: word ? text.slice(word[0], word[1]) : null,
				comment: visible[0],
				comments: visible,
				from: run.from,
				to: run.to,
				line: reviewAnchorLine(run.anchor),
			});
			continue;
		}
		if (run.anchor.kind === "critic" && run.anchor.mark.type === "comment") {
			// A run of only-empty comments: invisible markup, nothing to show.
			continue;
		}
		if (run.anchor.kind === "native-highlight") {
			const { highlight } = run.anchor;
			items.push({
				kind: "native-highlight",
				id: highlight.id,
				type: "highlight",
				highlight,
				from: highlight.from,
				to: highlight.to,
				line: highlight.line,
			});
			continue;
		}

		items.push({
			kind: "mark",
			id: run.anchor.mark.id,
			type: run.anchor.mark.type,
			mark: run.anchor.mark,
			from: run.anchor.mark.from,
			to: run.anchor.mark.to,
			line: run.anchor.mark.line,
		});
	}

	return items;
}

function isSelected(item: ReviewItem, activeMarkId: string | null): boolean {
	if (!activeMarkId || item.kind === "source-thread") return false;
	if (item.kind === "anchored-comment") {
		return (
			reviewAnchorId(item.anchor) === activeMarkId ||
			item.comments.some((comment) => comment.id === activeMarkId)
		);
	}
	if (item.kind === "native-highlight") {
		return item.highlight.id === activeMarkId;
	}
	return item.mark.id === activeMarkId;
}

function itemHasSecondaryActions(item: ReviewItem): boolean {
	return (
		(item.kind === "source-thread" && item.source.delete !== undefined) ||
		(item.kind === "anchored-comment" &&
			item.anchor.kind === "critic" &&
			isSuggestionMark(item.anchor.mark)) ||
		(item.kind === "mark" && isSuggestionMark(item.mark))
	);
}

function itemContainsComment(item: ReviewItem, commentId: string): boolean {
	if (item.kind === "anchored-comment") {
		return item.comments.some((comment) => comment.id === commentId);
	}
	return (
		item.kind === "mark" &&
		item.mark.type === "comment" &&
		item.mark.id === commentId
	);
}

function bindSubmitToContent(
	textarea: HTMLTextAreaElement,
	submit: HTMLButtonElement,
	composer?: HTMLElement,
	canSubmit: (value: string) => boolean = (value) => value.trim().length > 0,
): void {
	const update = () => {
		submit.disabled = !canSubmit(textarea.value);
		composer?.toggleClass("has-content", textarea.value.length > 0);
	};
	textarea.addEventListener("input", update);
	update();
}

function formatCounts(items: ReviewItem[]): string {
	const comments = items.reduce((count, item) => {
		if (item.kind === "anchored-comment") return count + item.comments.length;
		if (item.kind === "source-thread") return count + item.thread.comments.length;
		return count;
	}, 0);
	const suggestions = items.filter(
		(item) =>
			(item.kind === "mark" && isSuggestionMark(item.mark)) ||
			(item.kind === "anchored-comment" &&
				item.anchor.kind === "critic" &&
				isSuggestionMark(item.anchor.mark)),
	).length;
	const highlights = items.filter(
		(item) =>
			(item.kind === "mark" && item.type === "highlight") ||
			item.kind === "native-highlight",
	).length;
	const parts: string[] = [];
	if (comments > 0) parts.push(`${comments} ${comments === 1 ? "comment" : "comments"}`);
	if (suggestions > 0) {
		parts.push(`${suggestions} ${suggestions === 1 ? "suggestion" : "suggestions"}`);
	}
	if (highlights > 0) {
		parts.push(`${highlights} ${highlights === 1 ? "highlight" : "highlights"}`);
	}
	return parts.join(" · ");
}

function reviewAnchorTarget(anchor: ReviewAnchor): CriticMark | NativeHighlight {
	return anchor.kind === "critic" ? anchor.mark : anchor.highlight;
}

function reviewAnchorHighlight(anchor: ReviewAnchor): {
	text: string;
	color: HighlightColor;
} {
	if (anchor.kind === "native-highlight") {
		return {
			text: anchor.highlight.text,
			color: anchor.highlight.color,
		};
	}
	const presentation = highlightPresentation(anchor.mark.content);
	return { text: presentation.text, color: presentation.color };
}

function initials(name: string): string {
	const words = name.trim().split(/\s+/).filter(Boolean);
	if (words.length === 0) return "?";
	return words
		.slice(0, 2)
		.map((word) => word[0]?.toUpperCase() ?? "")
		.join("");
}

function sourceKeyOf(
	state: ActiveReviewState | null,
	externalState: { filePath?: string | null; title: string } | null,
): string {
	if (state) return `review:${state.file.path}`;
	if (externalState) return `external:${externalState.filePath ?? externalState.title}`;
	return "empty";
}

/**
 * Point a source message's branch tick at the middle of its author's first line, once the
 * message is laid out: where that line sits depends on the avatar and on whether a date
 * follows, so no fixed offset fits every byline. Until then, and if it can't be measured,
 * the stylesheet's offset stands.
 */
function alignBranchTick(message: HTMLElement): void {
	window.requestAnimationFrame(() => {
		const author = message.querySelector<HTMLElement>(".critic-comment-author");
		if (!message.isConnected || !author) return;
		const lineHeight = Number.parseFloat(window.getComputedStyle(author).lineHeight);
		if (!Number.isFinite(lineHeight)) return;
		// The gutter starts at the message's padding box, below its separator border.
		const paddingTop = message.getBoundingClientRect().top + message.clientTop;
		const tick = author.getBoundingClientRect().top - paddingTop + lineHeight / 2;
		message.setCssProps({ "--critic-source-tick": `${Math.round(tick)}px` });
	});
}
