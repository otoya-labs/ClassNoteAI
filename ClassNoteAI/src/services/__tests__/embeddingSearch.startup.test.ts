import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { setMockInvokeResult } from '../../test/setup';
import { embeddingStorageService } from '../embeddingStorageService';

it('uses the installed encoder on a cold start, without downloading anything on a search', async () => {
    setMockInvokeResult('get_embedding_models_dir', '/models');
    setMockInvokeResult('load_embedding_model', new Error('Model file not found'));
    await expect(embeddingStorageService.semanticSearch('lec', 'keys')).rejects.toThrow('not found');
    expect(invoke).not.toHaveBeenCalledWith('download_embedding_model_cmd');
    setMockInvokeResult('load_embedding_model', 'ok');
    setMockInvokeResult('semantic_search_course', []);
    setMockInvokeResult('semantic_search_lecture', []);
    vi.mocked(invoke).mockClear();
    await Promise.all([
        embeddingStorageService.semanticSearchByCourse('keys', 'course'),
        embeddingStorageService.semanticSearch('lec', 'keys'),
    ]);
    expect(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)).toEqual([
        'get_embedding_models_dir', 'load_embedding_model',
        'semantic_search_course', 'semantic_search_lecture',
    ]);
});
