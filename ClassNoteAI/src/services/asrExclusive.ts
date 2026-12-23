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

/**
 * 辨識引擎卡住了：有一個呼叫超過期限還沒回來。
 *
 * 這時鎖會照常放掉（不能因為清理卡住就永遠不能錄音），但那個呼叫還占著引擎：
 * 前端的呼叫是排隊的、後端的引擎也只有一把鎖，新的錄音排在它後面一樣不會動。
 * 所以不假裝可以錄，而是讓開始錄音時明講「字幕引擎沒有回應，請重新開啟 App」。
 * 卡住的呼叫如果後來自己回來了，標記會自動解除。
 */
export const ASR_ENGINE_STUCK_MESSAGE = '字幕引擎沒有回應，請重新開啟 App 後再錄音。';

let stuckCalls = 0;

/** 登記一個逾時還沒回來的引擎呼叫；它回來（成功或失敗）時自動除名。 */
export function markAsrEngineStuck(hung: Promise<unknown>): void {
    stuckCalls += 1;
    const clear = () => {
        stuckCalls = Math.max(0, stuckCalls - 1);
    };
    hung.then(clear, clear);
}

export function isAsrEngineStuck(): boolean {
    return stuckCalls > 0;
}

/** 測試用：回到沒人持有、引擎正常。 */
export function resetAsrExclusiveForTest(): void {
    owner = null;
    detail = null;
    stuckCalls = 0;
}
