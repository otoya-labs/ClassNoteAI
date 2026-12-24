/**
 * Themed confirm dialog, as a promise-returning service mirroring the
 * native `window.confirm` shape. Native `confirm` broke the app's
 * dark/purple design system (it's an OS-chrome popup with a white
 * background and system font), so we replace every call site with
 *
 *   await confirmService.ask({ title, message, confirmLabel, variant })
 *
 * that resolves to `true` when the user hits 「確定」 / `false` on
 * Cancel or Escape.
 *
 * Backed by the same subscriber pattern `toastService` uses — the
 * mounted `ConfirmDialog` component subscribes on mount, unmounts
 * rendering when there's no active request, and imperatively calls
 * `accept()` / `dismiss()` to resolve the waiting promise.
 */

export type ConfirmVariant = 'default' | 'danger';

export interface ConfirmRequest {
    title: string;
    message: string;
    confirmLabel?: string;
    cancelLabel?: string;
    variant?: ConfirmVariant;
}

type Choice = 'confirm' | 'alternative' | 'cancel';

interface ActiveRequest extends ConfirmRequest {
    id: number;
    alternativeLabel?: string;
    resolve: (choice: Choice) => void;
}

type Listener = (active: ActiveRequest | null) => void;

class ConfirmService {
    private active: ActiveRequest | null = null;
    private listeners = new Set<Listener>();
    private nextId = 1;

    /** Opens a themed confirm dialog. Returns `true` if the user
     *  confirmed, `false` on cancel / Escape / backdrop-click. */
    ask(req: ConfirmRequest): Promise<boolean> {
        return this.present(req).then(choice => choice === 'confirm');
    }

    /** Offer two explicit actions in addition to cancelling the dialog. */
    choose(req: ConfirmRequest & { alternativeLabel: string }): Promise<Choice> {
        return this.present(req);
    }

    private present(req: ConfirmRequest & { alternativeLabel?: string }): Promise<Choice> {
        return new Promise((resolve) => {
            this.active?.resolve('cancel');
            this.active = { ...req, id: this.nextId++, resolve };
            this.emit();
        });
    }

    accept() {
        this.settle('confirm');
    }

    alternative() {
        if (this.active?.alternativeLabel) this.settle('alternative');
    }

    dismiss() {
        this.settle('cancel');
    }

    private settle(choice: Choice) {
        if (!this.active) return;
        const r = this.active;
        this.active = null;
        this.emit();
        r.resolve(choice);
    }

    current(): ActiveRequest | null {
        return this.active;
    }

    /** False when no dialog is mounted (e.g. after a render crash). A
     *  request made then would never be answered. */
    canAsk(): boolean {
        return this.listeners.size > 0;
    }

    subscribe(cb: Listener): () => void {
        this.listeners.add(cb);
        return () => {
            this.listeners.delete(cb);
            // Nobody is left to answer. Cancel, or the caller waits forever.
            if (this.listeners.size === 0) this.dismiss();
        };
    }

    private emit() {
        for (const l of this.listeners) {
            try {
                l(this.active);
            } catch (err) {
                console.warn('[confirmService] listener threw:', err);
            }
        }
    }
}

export const confirmService = new ConfirmService();
