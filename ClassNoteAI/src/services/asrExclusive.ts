/**
 * 辨識引擎一次只能給一件事用：錄音，或「從錄音重新產生字幕」。
 *
 * 這把鎖是同步取得的（沒有 await），所以連按兩次、或重轉到一半按開始錄音，
 * 第二個一定拿不到。拿到的人離開時（成功、失敗、取消）都要 release。
 */

export type AsrOwner = 'recording' | 'retranscribe';

let owner: AsrOwner | null = null;
let detail: string | null = null;

/** 拿得到回 true；已經被別人拿走回 false。 */
export function acquireAsr(next: AsrOwner, what?: string): boolean {
    if (owner) return false;
    owner = next;
    detail = what ?? null;
    return true;
}

/** 只有持有的人能放；放別人的鎖沒有作用。 */
export function releaseAsr(current: AsrOwner): void {
    if (owner !== current) return;
    owner = null;
    detail = null;
}

export function asrOwner(): AsrOwner | null {
    return owner;
}

/** 目前持有鎖的那件事的附註（重轉時是課堂編號）。 */
export function asrOwnerDetail(): string | null {
    return detail;
}

/** 測試用：回到沒人持有。 */
export function resetAsrExclusiveForTest(): void {
    owner = null;
    detail = null;
}
