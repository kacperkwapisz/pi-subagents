import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Pi queues a message just after its `input` event; don't end a wait before it is in the queue. */
const QUEUE_MS = 100;

/**
 * Knows when the user has sent a message (Enter) that Pi holds back until the running tool call
 * ends, so a wait for agents can end for it. Follow-ups (Alt+Enter) don't count: the user sends
 * those to be handled after the current work.
 */
export class UserInput {
	private waiting = 0;
	private sentAt = 0;

	constructor(pi: ExtensionAPI) {
		pi.on("input", (event) => {
			if (event.streamingBehavior !== "steer" || event.source === "extension") return;
			this.waiting++;
			this.sentAt = Date.now();
		});
		// Delivered to the model.
		pi.on("message_start", (event) => {
			if (event.message.role === "user" && this.waiting > 0) this.waiting--;
		});
	}

	/** Whether a message from the user is waiting for the current tool call to end. */
	isWaiting(ctx: ExtensionContext | undefined): boolean {
		if (!ctx || this.waiting === 0 || Date.now() - this.sentAt < QUEUE_MS) return false;
		// Taken back into the editor (Alt+Up), or handled by another extension.
		if (!ctx.hasPendingMessages()) this.waiting = 0;
		return this.waiting > 0;
	}
}
