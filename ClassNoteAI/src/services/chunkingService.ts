/**
 * 文本分塊服務
 * 將長文本分割為適合 embedding 的小塊
 */

export interface TextChunk {
    id: string;
    text: string;
    lectureId: string;
    sourceType: 'pdf' | 'transcript';
    position: number;      // 在原文中的起始位置
    pageNumber?: number;   // PDF 頁碼 (僅 PDF)
    metadata?: Record<string, any>;
}

export interface ChunkingOptions {
    chunkSize: number;      // 每個 chunk 的最大字符數
    chunkOverlap: number;   // chunk 之間的重疊字符數
    /** @deprecated Retained for older callers. Short pages and tails are always kept. */
    minChunkSize: number;
}

const DEFAULT_OPTIONS: ChunkingOptions = {
    chunkSize: 512,
    chunkOverlap: 50,
    minChunkSize: 100,
};

class ChunkingService {
    /**
     * 將文本分割為 chunks (支援頁面標記)
     * PDF 文本格式: [PAGE:1]\n內容\n\n[PAGE:2]\n內容...
     */
    public chunkText(
        text: string,
        lectureId: string,
        sourceType: 'pdf' | 'transcript',
        options: Partial<ChunkingOptions> = {}
    ): TextChunk[] {
        const opts = { ...DEFAULT_OPTIONS, ...options };
        if (!text?.trim()) return [];
        const size = Math.max(2, Math.floor(opts.chunkSize));
        const overlap = Math.max(0, Math.min(Math.floor(opts.chunkOverlap), Math.floor(size / 2)));
        const chunks: TextChunk[] = [];

        // Slice the original text to preserve spaces, word boundaries and
        // offsets. Even punctuation-free text must fit the encoder window.
        const addRange = (begin: number, end: number, pageNumber?: number) => {
            while (end > begin && /\s/.test(text[end - 1])) end--;
            let start = begin;
            while (start < end) {
                while (start < end && /\s/.test(text[start])) start++;
                if (start >= end) break;
                let stop = Math.min(start + size, end);
                if (stop < end) {
                    const floor = start + Math.max(overlap + 1, Math.floor(size * 0.6));
                    while (stop > floor && !/[\s。！？.!?]/.test(text[stop - 1])) stop--;
                    if (stop <= floor) stop = start + size;
                    if (/[\uD800-\uDBFF]/.test(text[stop - 1])) stop--;
                }
                chunks.push({
                    id: lectureId + '_' + sourceType + '_' + chunks.length,
                    text: text.slice(start, stop).trimEnd(),
                    lectureId, sourceType, position: start, pageNumber,
                });
                if (stop >= end) break;
                start = Math.max(start + 1, stop - overlap);
                if (/[\uDC00-\uDFFF]/.test(text[start])) start++;
            }
        };

        let start = 0;
        let pageNumber: number | undefined;
        if (sourceType === 'pdf') {
            for (const marker of text.matchAll(/\[PAGE:(\d+)\]/g)) {
                addRange(start, marker.index!, pageNumber);
                start = marker.index! + marker[0].length;
                pageNumber = Number(marker[1]);
            }
        }
        addRange(start, text.length, pageNumber);
        return chunks;
    }

    /**
     * 將 PDF 按頁面分塊
     */
    public chunkPdfByPages(
        pages: { pageNumber: number; text: string }[],
        lectureId: string,
        options: Partial<ChunkingOptions> = {}
    ): TextChunk[] {
        const allChunks: TextChunk[] = [];

        for (const page of pages) {
            const pageChunks = this.chunkText(page.text, lectureId, 'pdf', options);

            // 添加頁碼信息
            for (const chunk of pageChunks) {
                chunk.pageNumber = page.pageNumber;
                chunk.id = `${lectureId}_pdf_p${page.pageNumber}_${allChunks.length}`;
                allChunks.push(chunk);
            }
        }

        return allChunks;
    }
}

export const chunkingService = new ChunkingService();
