/// <reference types="vite/client" />

/**
 * 建置時常數：設了 VITE_CNAI_DEV_AUDIO_FILE 的測試建置才是 true。
 * 正式版是 false，用它包住的程式（測試用音檔來源）會被整段移除。
 * 單元測試環境沒有定義它，所以使用處一律先用 typeof 判斷。
 */
declare const __CNAI_DEV_AUDIO__: boolean;
