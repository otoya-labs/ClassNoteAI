import { useState, useEffect, useRef, forwardRef, useImperativeHandle } from "react";
import * as pdfjsLib from "pdfjs-dist";
import { ZoomIn, ZoomOut, Maximize2, FileText } from "lucide-react";

// 設置 PDF.js worker
// 使用 Vite 的靜態資源導入
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

export interface PDFViewerHandle {
  scrollToPage: (pageNumber: number) => void;
  getCurrentPage: () => number;
}

interface PDFViewerProps {
  filePath?: string;
  pdfData?: ArrayBuffer;
  onTextExtract?: (text: string) => void;
  onPageChange?: (page: number) => void;
}

const PDFViewer = forwardRef<PDFViewerHandle, PDFViewerProps>(({ filePath, pdfData, onTextExtract, onPageChange }, ref) => {
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(0);
  const [fitScale, setFitScale] = useState(1);
  const [manualScale, setManualScale] = useState<number | null>(null);
  const scale = manualScale ?? fitScale;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canvasRefs = useRef<Map<number, HTMLCanvasElement>>(new Map());
  const containerRef = useRef<HTMLDivElement>(null);
  const currentPageRef = useRef(1);

  useImperativeHandle(ref, () => ({
    scrollToPage,
    getCurrentPage: () => currentPage,
  }));

  // 設置 IntersectionObserver 監聽頁面可見性
  useEffect(() => {
    if (!pdfDoc || loading) return;

    // Observer callbacks contain only changed pages, in no particular
    // order. Keep the other visible pages in the comparison.
    const visible = new Map<number, number>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const page = Number((entry.target as HTMLCanvasElement).dataset.pageNumber);
        if (entry.isIntersecting && entry.intersectionRatio > 0) {
          visible.set(page, entry.intersectionRatio);
        } else {
          visible.delete(page);
        }
      }
      let best = currentPageRef.current;
      for (const [page, ratio] of visible) {
        if (ratio > (visible.get(best) ?? 0)) best = page;
      }
      if (best !== currentPageRef.current) {
        currentPageRef.current = best;
        setCurrentPage(best);
        onPageChange?.(best);
      }
    }, {
      root: containerRef.current,
      threshold: Array.from({ length: 21 }, (_, i) => i / 20),
    });
    canvasRefs.current.forEach(canvas => observer.observe(canvas));
    return () => observer.disconnect();
  }, [pdfDoc, loading, totalPages, onPageChange]);

  // 加載 PDF 文檔
  useEffect(() => {
    // 優先使用 pdfData（ArrayBuffer），如果沒有則使用 filePath
    if (!pdfData && !filePath) {
      setPdfDoc(null);
      setCurrentPage(1);
      setTotalPages(0);
      return;
    }

    const loadPDF = async () => {
      setLoading(true);
      setError(null);
      try {
        let loadingTask;

        // 優先使用直接傳遞的 ArrayBuffer
        if (pdfData) {
          // Check if buffer is detached (byteLength will be 0)
          if (pdfData.byteLength === 0) {
            console.warn("[PDFViewer] ArrayBuffer is detached (byteLength=0), skipping reload");
            // If we already have a loaded document, keep using it
            if (pdfDoc) {
              console.log("[PDFViewer] Using previously loaded PDF document");
              setLoading(false);
              return;
            }
            // No existing doc and buffer is detached - this is an error state
            throw new Error("PDF buffer is detached and no cached document available");
          }

          console.log("[PDFViewer] 使用直接傳遞的 ArrayBuffer，大小:", pdfData.byteLength);
          // 創建一個完全獨立的 ArrayBuffer 副本，確保可以被正確序列化
          const sourceArray = new Uint8Array(pdfData);
          const newArrayBuffer = new ArrayBuffer(sourceArray.length);
          const newArray = new Uint8Array(newArrayBuffer);
          newArray.set(sourceArray);
          console.log("[PDFViewer] 創建獨立的 ArrayBuffer 副本，大小:", newArrayBuffer.byteLength);
          loadingTask = pdfjsLib.getDocument({
            data: newArrayBuffer,
          });
        } else if (filePath) {
          console.log("[PDFViewer] 開始加載 PDF，路徑:", filePath);

          if (filePath.startsWith('blob:')) {
            // 對於 blob URL，使用 fetch 獲取數據
            console.log("[PDFViewer] 檢測到 blob URL，開始獲取數據");
            try {
              const response = await fetch(filePath);

              if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
              }

              const arrayBuffer = await response.arrayBuffer();
              console.log("[PDFViewer] 獲取到 ArrayBuffer，大小:", arrayBuffer.byteLength);

              loadingTask = pdfjsLib.getDocument({
                data: arrayBuffer,
              });
            } catch (fetchError) {
              console.error("[PDFViewer] Fetch blob URL 失敗:", fetchError);
              // 如果 fetch 失敗，嘗試直接使用 blob URL
              console.log("[PDFViewer] 嘗試直接使用 blob URL");
              loadingTask = pdfjsLib.getDocument(filePath);
            }
          } else if (filePath.startsWith('http://') || filePath.startsWith('https://')) {
            // 對於 HTTP URL，使用 Tauri plugin-http fetch
            try {
              const { fetch: tauriFetch } = await import('@tauri-apps/plugin-http');
              const response = await tauriFetch(filePath);
              if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
              }
              const arrayBuffer = await response.arrayBuffer();
              loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
            } catch (e) {
              console.error("[PDFViewer] Tauri fetch 失敗:", e);
              // Fallback to pdfjs direct loading
              loadingTask = pdfjsLib.getDocument(filePath);
            }
          } else {
            // 對於本地文件路徑，使用 Tauri fs plugin
            try {
              const { readFile } = await import('@tauri-apps/plugin-fs');
              console.log("[PDFViewer] 使用 Tauri fs 讀取本地文件:", filePath);
              const fileData = await readFile(filePath);
              console.log("[PDFViewer] 讀取成功，大小:", fileData.byteLength);
              loadingTask = pdfjsLib.getDocument({ data: fileData });
            } catch (fsError) {
              console.error("[PDFViewer] Tauri fs 讀取失敗:", fsError);
              // Fallback: 嘗試使用 file:// URL
              loadingTask = pdfjsLib.getDocument({
                url: filePath.startsWith('file://') ? filePath : `file://${filePath}`,
                withCredentials: false,
              });
            }
          }
        }

        if (!loadingTask) {
          throw new Error("無法創建 PDF 加載任務");
        }

        const pdf = await loadingTask.promise;
        console.log("[PDFViewer] PDF 加載成功，頁數:", pdf.numPages);
        setPdfDoc(pdf);
        setTotalPages(pdf.numPages);
        currentPageRef.current = 1;
        setCurrentPage(1);
        setManualScale(null);
        onPageChange?.(1); // 初始加載時通知第一頁

        // 提取所有頁面的文字供 AI 使用 (帶頁碼標記)
        if (onTextExtract) {
          try {
            const allTexts: string[] = [];
            for (let i = 1; i <= pdf.numPages; i++) {
              const page = await pdf.getPage(i);
              const textContent = await page.getTextContent();
              const pageText = textContent.items
                .map((item: any) => item.str)
                .join(" ");
              // 添加頁面標記，供 chunkingService 解析
              allTexts.push(`[PAGE:${i}]\n${pageText}`);
            }
            const fullText = allTexts.join("\n\n");
            console.log("[PDFViewer] 提取完整文本，長度:", fullText.length, "字元, 頁數:", pdf.numPages);
            onTextExtract(fullText);
          } catch (textErr) {
            console.error("[PDFViewer] 文本提取失敗:", textErr);
          }
        }
      } catch (err) {
        console.error("PDF 加載失敗:", err);
        setError(err instanceof Error ? err.message : "PDF 加載失敗");
        setPdfDoc(null);
      } finally {
        setLoading(false);
      }
    };

    loadPDF();

    // 清理 blob URL（如果使用）
    return () => {
      if (filePath && filePath.startsWith('blob:')) {
        URL.revokeObjectURL(filePath);
      }
    };
  }, [filePath, pdfData]);

  // Default to the available width. Manual zoom can extend beyond the
  // viewport, so the displayed percentage and canvas size stay in sync.
  useEffect(() => {
    const container = containerRef.current;
    if (!pdfDoc || loading || !container) return;
    let cancelled = false;
    let resize: ResizeObserver | undefined;
    void pdfDoc.getPage(1).then(page => {
      if (cancelled) return;
      const pageWidth = page.getViewport({ scale: 1 }).width;
      const measure = () => {
        const style = getComputedStyle(container);
        const width = container.clientWidth - (parseFloat(style.paddingLeft) || 0)
          - (parseFloat(style.paddingRight) || 0);
        if (width > 0 && pageWidth > 0) setFitScale(Math.min(width / pageWidth, 3));
      };
      measure();
      if (typeof ResizeObserver !== 'undefined') {
        resize = new ResizeObserver(measure);
        resize.observe(container);
      }
    }).catch(err => console.warn('[PDFViewer] 無法計算頁面寬度', err));
    return () => {
      cancelled = true;
      resize?.disconnect();
    };
  }, [pdfDoc, loading]);

  // Cancel obsolete renders before PDF.js reuses a canvas at a new scale.
  useEffect(() => {
    if (!pdfDoc || loading) return;
    let cancelled = false;
    const tasks = new Set<pdfjsLib.RenderTask>();
    const renderPage = async (canvas: HTMLCanvasElement, pageNum: number) => {
      let task: pdfjsLib.RenderTask | undefined;
      try {
        const page = await pdfDoc.getPage(pageNum);
        if (cancelled) return;
        const context = canvas.getContext('2d');
        if (!context) return;
        const viewport = page.getViewport({ scale });
        canvas.height = viewport.height;
        canvas.width = viewport.width;
        task = page.render({ canvasContext: context, viewport, canvas });
        tasks.add(task);
        await task.promise;
      } catch (err) {
        if (!cancelled) console.error(`[PDFViewer] 頁面 ${pageNum} 渲染失敗:`, err);
      } finally {
        if (task) tasks.delete(task);
      }
    };

    const timeoutId = setTimeout(() => {
      canvasRefs.current.forEach((canvas, pageNum) => void renderPage(canvas, pageNum));
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
      tasks.forEach(task => task.cancel());
    };
  }, [pdfDoc, loading, scale]);

  // 上一頁
  const goToPreviousPage = () => {
    if (currentPage > 1) {
      const newPage = currentPage - 1;
      scrollToPage(newPage);
    }
  };

  // 下一頁
  const goToNextPage = () => {
    if (pdfDoc && currentPage < totalPages) {
      const newPage = currentPage + 1;
      scrollToPage(newPage);
    }
  };

  // 內部跳轉函數
  function scrollToPage(pageNumber: number) {
    const canvas = canvasRefs.current.get(pageNumber);
    if (canvas) {
      canvas.scrollIntoView({ behavior: 'smooth', block: 'start' });
      currentPageRef.current = pageNumber;
      setCurrentPage(pageNumber);
      onPageChange?.(pageNumber);
    }
  }


  // 縮放
  const zoomIn = () => {
    setManualScale(prev => Math.min((prev ?? fitScale) + 0.25, 3));
  };

  const zoomOut = () => {
    setManualScale(prev => Math.max((prev ?? fitScale) - 0.25, 0.1));
  };

  const fitToWidth = () => {
    setManualScale(null);
  };

  // 處理滾輪縮放
  const handleWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (e.deltaY < 0) {
        zoomIn();
      } else {
        zoomOut();
      }
    }
  };

  // 處理鍵盤快捷鍵
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (containerRef.current?.closest('[hidden]')) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }

      switch (e.key) {
        case "ArrowLeft":
          e.preventDefault();
          goToPreviousPage();
          break;
        case "ArrowRight":
          e.preventDefault();
          goToNextPage();
          break;
        case "+":
        case "=":
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            zoomIn();
          }
          break;
        case "-":
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            zoomOut();
          }
          break;
        case "0":
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            fitToWidth();
          }
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [currentPage, totalPages, fitScale, pdfDoc, onPageChange]);

  if (!filePath && !pdfData) {
    return (
      <div className="flex items-center justify-center h-full bg-gray-50 dark:bg-gray-900">
        <div className="text-center text-gray-500 dark:text-gray-400">
          <FileText size={48} className="mx-auto mb-4 opacity-50" />
          <p className="text-lg mb-2">PDF 查看器</p>
          <p className="text-sm">請選擇或拖放 PDF 文件</p>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full bg-gray-50 dark:bg-gray-900">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500 mx-auto mb-4"></div>
          <p className="text-gray-600 dark:text-gray-400">加載 PDF...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-full bg-gray-50 dark:bg-gray-900">
        <div className="text-center text-red-500">
          <p className="text-lg mb-2">錯誤</p>
          <p className="text-sm">{error}</p>
        </div>
      </div>
    );
  }

  // 設置 canvas ref
  const setCanvasRef = (pageNum: number) => (el: HTMLCanvasElement | null) => {
    if (el) {
      canvasRefs.current.set(pageNum, el);
    } else {
      canvasRefs.current.delete(pageNum);
    }
  };

  return (
    <div
      className="flex flex-col h-full bg-gray-50 dark:bg-gray-900"
      style={{ pointerEvents: 'auto' }}
    >
      {/* PDF 內容區域 - 連續滾動 */}
      <div
        ref={containerRef}
        className="flex-1 min-h-0 overflow-auto p-4"
        onWheel={handleWheel}
      >
        <div className="flex w-max min-w-full flex-col items-center gap-4">
          {Array.from({ length: totalPages }, (_, i) => i + 1).map((pageNum) => (
            <div key={pageNum} className="flex justify-center">
              <canvas
                ref={setCanvasRef(pageNum)}
                data-page-number={pageNum}
                className="shadow-lg bg-white dark:bg-gray-800"
                style={{ maxWidth: "none", display: "block" }}
              />
            </div>
          ))}
        </div>
      </div>

      {/* PDF 控制欄 - 只保留縮放控制 */}
      <div className="px-4 py-2 bg-white dark:bg-slate-800 border-t border-gray-200 dark:border-gray-700 flex items-center justify-between sticky bottom-0">
        <div className="flex items-center gap-2">
          <span className="text-sm text-gray-600 dark:text-gray-400">
            第 {currentPage} 頁 / 共 {totalPages} 頁
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={zoomOut}
            className="p-2 rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
            title="縮小 (Ctrl+-)"
          >
            <ZoomOut size={18} />
          </button>
          <span className="text-sm text-gray-600 dark:text-gray-400 min-w-[60px] text-center">
            {Math.round(scale * 100)}%
          </span>
          <button
            onClick={zoomIn}
            className="p-2 rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
            title="放大 (Ctrl++)"
          >
            <ZoomIn size={18} />
          </button>
          <button
            onClick={fitToWidth}
            className="p-2 rounded hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
            title="適應寬度 (Ctrl+0)"
          >
            <Maximize2 size={18} />
          </button>
        </div>
      </div>
    </div>
  );
});

export default PDFViewer;
