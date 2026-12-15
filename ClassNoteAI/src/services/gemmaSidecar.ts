import type { AppSettings } from '../types';

type Translation = NonNullable<AppSettings['translation']>;
export type GemmaVariant = NonNullable<Translation['gemma_variant']>;
export const DEFAULT_GEMMA_PORT = 17887;
export const DEFAULT_GEMMA_ENDPOINT = `http://127.0.0.1:${DEFAULT_GEMMA_PORT}`;

export interface GemmaSidecarStatus {
    binary_path: string | null;
    model_path: string;
    model_present: boolean;
    model_size_bytes: number;
    model_url: string;
    sidecar_running: boolean;
    variants?: {
        variant: GemmaVariant;
        label: string;
        filename: string;
        url: string | null;
        present: boolean;
        expected_size: number;
    }[];
}

// Only start the bundled server for a local HTTP root. A manually
// configured remote endpoint must not silently launch a different server.
export function managedGemmaPort(endpoint?: string): number | null {
    const url = endpoint?.trim();
    if (!url) return DEFAULT_GEMMA_PORT;
    const match = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/?$/i.exec(url);
    const port = Number(match?.[1]);
    return port >= 1 && port <= 65535 ? port : null;
}

export function installedGemmaModel(status: GemmaSidecarStatus, preferred?: GemmaVariant) {
    if (!status.variants?.length) {
        return status.model_present ? { variant: '4b' as const, modelPath: status.model_path } : null;
    }
    const files = status.variants.filter(v => v.present);
    const file = files.find(v => v.variant === preferred) ?? files[0];
    if (!file) return null;
    const dir = status.model_path.replace(/[^/\\]+$/, '');
    return { variant: file.variant, modelPath: dir + file.filename };
}

export function gemmaLaunchArgs(status: GemmaSidecarStatus | null, settings?: Translation) {
    if (!status?.binary_path) return null;
    const port = managedGemmaPort(settings?.gemma_endpoint);
    const model = installedGemmaModel(status, settings?.gemma_variant);
    return model && port ? { modelPath: model.modelPath, port } : null;
}
