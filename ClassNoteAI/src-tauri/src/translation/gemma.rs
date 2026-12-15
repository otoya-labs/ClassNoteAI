//! TranslateGemma 4B backend via llama-server HTTP sidecar.
//!
//! This module talks to a locally-running `llama-server` instance (from
//! llama.cpp) hosting `translategemma-4b-it-Q4_K_M.gguf`. We send raw
//! prompts to the `/completion` endpoint using the Gemma chat template
//! manually formatted (TranslateGemma's embedded jinja template doesn't
//! parse correctly in llama-server's chat/completions endpoint, see notes
//! in D:\tmp\seg-experiments\stream_demo.py).
//!
//! Why not the OpenAI chat/completions endpoint?
//! - TranslateGemma's GGUF embeds a custom translation-specific jinja
//!   template that expects `{type, source_lang_code, target_lang_code,
//!   text}` structured content, not plain string content. llama-server
//!   rejects standard chat messages against it. `--no-jinja` avoids
//!   loading that template at all, and we format the Gemma prompt
//!   ourselves below.
//!
//! Why HTTP sidecar instead of in-process llama-cpp-2?
//! - Reuses the same llama-server binary we already need for whisper.cpp
//!   tooling, avoiding a parallel libllama integration.
//! - Allows the sidecar to live across renderer reloads.
//! - Keeps GPU memory management isolated from the main process.
//!
//! The server is expected to be running before this module is invoked.
//! The Tauri app spawns it as a sidecar at startup when the Gemma
//! provider is selected (sidecar lifecycle lives in `gemma::sidecar`,
//! to be added in a follow-up commit; this commit only ships the
//! HTTP client + provider dispatch).

use serde::{Deserialize, Serialize};
use std::time::Duration;

use super::{TranslationError, TranslationResult, TranslationSource};

/// Default llama-server endpoint. Can be overridden via the
/// `gemma_url` field in the front-end translation settings.
pub const DEFAULT_ENDPOINT: &str = "http://127.0.0.1:17887";

fn reports_translate_gemma(info: &serde_json::Value) -> bool {
    let matches = |name: &str| name.to_ascii_lowercase().contains("translategemma");
    info["model_path"].as_str().is_some_and(matches)
        || info["data"].as_array().is_some_and(|models| {
            models
                .iter()
                .any(|model| model["id"].as_str().is_some_and(matches))
        })
}

// A custom server can be managed by the user. Check its model without
// sending any lecture text first. A generic healthy HTTP listener is not enough.
async fn check_endpoint(
    client: &reqwest::Client,
    base: &str,
    explicit: bool,
) -> Result<(), TranslationError> {
    let parsed = reqwest::Url::parse(base)
        .map_err(|_| TranslationError::LocalError("無效的翻譯服務網址".into()))?;
    if parsed.host_str() == Some("127.0.0.1")
        && parsed.scheme() == "http"
        && parsed.port().is_some_and(super::gemma_sidecar::owns_port)
    {
        return Ok(());
    }
    if explicit {
        for probe in ["props", "v1/models"] {
            let url = format!("{}/{probe}", base.trim_end_matches('/'));
            let response = client
                .get(url)
                .timeout(Duration::from_secs(3))
                .send()
                .await
                .map_err(|e| classify_error(e, base))?;
            if response.status().is_success() {
                if let Ok(info) = response.json::<serde_json::Value>().await {
                    if reports_translate_gemma(&info) {
                        return Ok(());
                    }
                }
            }
        }
    }
    Err(TranslationError::LocalError(
        "TranslateGemma 未啟動或服務使用其他模型，請在翻譯設定確認。".into(),
    ))
}

/// Per-request HTTP timeout. TranslateGemma 4B Q4_K_M on a recent GPU
/// generates ~80 t/s on GPU; a single lecture sentence (≤200 tokens)
/// finishes in well under 3 s. 30 s gives headroom for first-call
/// model warm-up and slower CPU-only setups.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Maximum tokens to generate per request. Caps runaway generations
/// while still covering long lecture sentences.
///
const MAX_TOKENS: u32 = 300;

/// Refuse inputs longer than this character count *before* we hit the
/// network, so a single huge sentence (e.g. an accumulator that
/// somehow bypassed its hard cap) doesn't blow up the sidecar's context
/// window. With `SentenceAccumulator`'s 60-word cap this is normally
/// well under 500 chars; the limit gives ~6× headroom for edge cases
/// (long compound words, long Chinese commits) without ever
/// approaching `-c 4096`.
const MAX_INPUT_CHARS: usize = 3_000;

fn language_name(code: &str) -> Option<&'static str> {
    Some(match code {
        "en" | "auto" => "English",
        "zh-TW" | "zh-Hant" => "Traditional Chinese",
        "zh-CN" | "zh-Hans" => "Simplified Chinese",
        "ja" => "Japanese",
        "ko" => "Korean",
        "fr" => "French",
        "de" => "German",
        "es" => "Spanish",
        _ => return None,
    })
}

// Render the text turn embedded in the shipped GGUF. The raw completion
// endpoint does not expand the translation-specific Jinja template. Naming
// the script as well as the code distinguishes the two Chinese settings.
fn build_prompt(text: &str, source_lang: &str, target_lang: &str) -> String {
    let source_lang = if source_lang == "auto" {
        "en"
    } else {
        source_lang
    };
    if let (Some(src), Some(tgt)) = (language_name(source_lang), language_name(target_lang)) {
        return format!(
            "<start_of_turn>user\nYou are a professional {src} ({source_lang}) to {tgt} ({target_lang}) translator. \
             Your goal is to accurately convey the meaning and nuances of the original {src} text while adhering to {tgt} grammar, \
             vocabulary, and cultural sensitivities.\nProduce only the {tgt} translation, without any additional explanations or \
             commentary. Please translate the following {src} text into {tgt}:\n\n\n{text}<end_of_turn>\n<start_of_turn>model\n",
            text = text.trim(),
        );
    }
    // Preserve the previous wire format for other language codes used by the CLI.
    format!("<start_of_turn>user\n<<<source>>>{source_lang}<<<target>>>{target_lang}<<<text>>>{text}<end_of_turn>\n<start_of_turn>model\n")
}

#[derive(Serialize)]
struct CompletionRequest<'a> {
    prompt: String,
    temperature: f32,
    top_p: f32,
    /// Filter tokens with probability < min_p × max_token_prob. cp74.3 —
    /// added with `min_p: 0.05` to discard junk continuations the 4B Q4
    /// model occasionally surfaces when greedy decoding gets unstuck.
    min_p: f32,
    /// cp74.3 — added at 1.1. The 4B Q4 quantization sometimes degenerates
    /// into character-level repetition mid-sentence (常常常常 / theytheythey)
    /// especially on long inputs; a mild penalty kills the loop without
    /// distorting normal repetition (e.g. 「我們」 used twice in one
    /// sentence is fine, this is per-token not per-phrase).
    repeat_penalty: f32,
    n_predict: u32,
    /// llama-server reuses cached prompt prefixes across requests when
    /// `cache_prompt: true`. Our prompts share the same ~10-line system
    /// scaffold for every sentence in a recording — caching saves ~5–10ms
    /// per request on top of the inference itself.
    cache_prompt: bool,
    stop: &'a [&'a str],
    stream: bool,
}

#[derive(Deserialize)]
struct CompletionResponse {
    /// Raw generated string (Gemma model output, before stripping).
    content: String,
}

/// Translate `text` from `source_lang` to `target_lang` using TranslateGemma.
///
/// `endpoint` should point at the llama-server root (e.g.
/// `http://127.0.0.1:17887`); the `/completion` path is appended here.
/// Pass `None` to use [`DEFAULT_ENDPOINT`].
///
/// `source_lang` / `target_lang` are ISO-639-1 (or BCP-47 region) codes,
/// e.g. `en`, `zh-TW`, `zh-CN`, `ja`. Codes flow through to the prompt
/// verbatim inside the `<<<source>>>…<<<target>>>` delimiter pair —
/// TranslateGemma was trained on the bare lang code, no human-readable
/// language name is needed (or beneficial — see cp75.15 notes on
/// `build_prompt` for why prompt text gets translated, not followed).
///
/// cp75.1 — added `source_lang` / `target_lang` parameters. Before this
/// release the function was hardcoded English → Traditional Chinese; the
/// PTranslate language pickers had no runtime effect.
///
pub async fn translate(
    text: &str,
    source_lang: &str,
    target_lang: &str,
    endpoint: Option<&str>,
) -> Result<TranslationResult, TranslationError> {
    if text.trim().is_empty() {
        return Ok(TranslationResult {
            translated_text: String::new(),
            source: TranslationSource::Rough,
            confidence: Some(1.0),
        });
    }

    if text.chars().count() > MAX_INPUT_CHARS {
        return Err(TranslationError::LocalError(format!(
            "input too long: {} chars (cap {}). \
             SentenceAccumulator's hard cap should prevent this — please \
             file a bug with the offending text.",
            text.chars().count(),
            MAX_INPUT_CHARS
        )));
    }

    let endpoint = endpoint.map(str::trim).filter(|s| !s.is_empty());
    let base = endpoint.unwrap_or(DEFAULT_ENDPOINT);
    let url = format!("{}/completion", base.trim_end_matches('/'));
    let body = CompletionRequest {
        prompt: build_prompt(text, source_lang, target_lang),
        // Greedy decoding makes repeated caption requests reproducible.
        temperature: 0.0,
        top_p: 0.9,
        min_p: 0.05,
        repeat_penalty: 1.02,
        n_predict: MAX_TOKENS,
        cache_prompt: true,
        // cp75.15 — wider stop net. The vLLM-style delimiter prompt has
        // no natural English continuation, so any of these markers
        // appearing in the output means the model is starting a fake
        // next turn or echoing the prompt structure. Stopping at the
        // first occurrence cuts the bleed before it becomes user-visible.
        //
        //   - <end_of_turn> / <start_of_turn>: Gemma chat-template
        //     boundaries, primary stop signal.
        //   - <<<source>>> / <<<target>>> / <<<text>>>: vLLM delimiter
        //     tokens. If the model tries to start a second translation
        //     turn it'll emit one of these first.
        //   - "\n<<<": catches partial delimiter emission (e.g. a model
        //     that tokenises `<<<source>>>` differently might emit
        //     `<<<` alone before the body).
        //   - "Source:" / "Target:" / "English:": plain-language
        //     prompt-echo guards (these would mean the model fell back
        //     to its generic instruction-following mode).
        stop: &[
            "<end_of_turn>",
            "<start_of_turn>",
            "<<<source>>>",
            "<<<target>>>",
            "<<<text>>>",
            "\n<<<",
            "\nSource:",
            "\nTarget:",
            "\nEnglish:",
        ],
        stream: false,
    };

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| TranslationError::RemoteError(format!("HTTP client init: {e}")))?;

    check_endpoint(&client, base, endpoint.is_some()).await?;
    let resp = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| classify_error(e, base))?;

    if !resp.status().is_success() {
        let status = resp.status();
        return Err(TranslationError::RemoteError(format!(
            "llama-server returned {status}"
        )));
    }

    let parsed: CompletionResponse = resp
        .json()
        .await
        .map_err(|e| TranslationError::RemoteError(format!("response parse: {e}")))?;

    if parsed.content.trim().is_empty() {
        return Err(TranslationError::LocalError(
            "TranslateGemma 未回傳翻譯".into(),
        ));
    }
    Ok(TranslationResult {
        translated_text: parsed.content.trim().to_string(),
        source: TranslationSource::Rough,
        confidence: Some(0.95),
    })
}

/// Map reqwest connection errors to user-friendly messages so the UI
/// can suggest starting the sidecar instead of just showing "error
/// sending request" when the server isn't up yet.
fn classify_error(e: reqwest::Error, endpoint: &str) -> TranslationError {
    if e.is_connect() {
        TranslationError::RemoteError(format!(
            "TranslateGemma 服務未啟動於 {endpoint}（請確認 llama-server sidecar 正在執行）"
        ))
    } else if e.is_timeout() {
        TranslationError::RemoteError(
            "TranslateGemma 請求逾時（GPU 推理超過 30s — 模型可能未啟用 GPU 或 VRAM 不足）"
                .to_string(),
        )
    } else {
        TranslationError::RemoteError(format!("HTTP error: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_translate_gemma_identifies_a_manually_started_server() {
        use serde_json::json;
        assert!(!reports_translate_gemma(&json!({"status":"ok"})));
        assert!(!reports_translate_gemma(
            &json!({"data":[{"id":"other-model"}]})
        ));
        assert!(reports_translate_gemma(
            &json!({"data":[{"id":"TranslateGemma-4B"}]})
        ));
        assert!(reports_translate_gemma(
            &json!({"model_path":"/tmp/translategemma-4b.gguf"})
        ));
        assert_eq!(
            DEFAULT_ENDPOINT,
            format!(
                "http://127.0.0.1:{}",
                super::super::gemma_sidecar::DEFAULT_PORT
            )
        );
    }

    #[tokio::test]
    async fn an_unrelated_listener_cannot_receive_subtitles() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let result = super::super::gemma_sidecar::ensure_running("test.gguf", port, None).await;
        assert_eq!(
            result,
            super::super::gemma_sidecar::BringUpResult::PortInUse
        );
        listener.set_nonblocking(true).unwrap();
        assert!(listener.accept().is_err());
    }

    #[tokio::test]
    async fn empty_text_short_circuits() {
        let result = translate("", "en", "zh-TW", None).await.unwrap();
        assert!(result.translated_text.is_empty());
        assert!(matches!(result.source, TranslationSource::Rough));
    }

    #[tokio::test]
    async fn unreachable_endpoint_returns_friendly_error() {
        // Use a port we don't expect anything on
        let err = translate("Hello.", "en", "zh-TW", Some("http://127.0.0.1:1"))
            .await
            .unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("未啟動") || msg.contains("HTTP error"),
            "expected connect-error message, got: {msg}"
        );
    }

    /// Guard against the regression observed in the 2026-04-25 70-min
    /// full-pipeline eval, where one runaway accumulator chunk reached
    /// the sidecar at 9721 tokens and crashed it. With the renderer's
    /// hard cap fixed, this should never happen — but defence-in-depth
    /// ensures a buggy upstream can't take down the sidecar.
    #[tokio::test]
    async fn oversized_input_short_circuits_before_network() {
        let huge = "word ".repeat(800); // 4000 chars, well over MAX_INPUT_CHARS
                                        // Point at port 1 — if the size guard fails we'd get a connect
                                        // error instead of LocalError, which is what the assertion catches.
        let err = translate(&huge, "en", "zh-TW", Some("http://127.0.0.1:1"))
            .await
            .unwrap_err();
        match err {
            TranslationError::LocalError(msg) => {
                assert!(msg.contains("too long"), "msg = {msg}");
            }
            other => panic!("expected LocalError(too long), got: {other}"),
        }
    }

    #[test]
    fn prompt_renders_the_translation_turn_and_preserves_the_input() {
        let p = build_prompt("ACME Corp launched OmniGPT.", "en", "zh-TW");
        assert!(p.starts_with("<start_of_turn>user\nYou are a professional English (en) to Traditional Chinese (zh-TW)"));
        assert!(
            p.ends_with("\n\n\nACME Corp launched OmniGPT.<end_of_turn>\n<start_of_turn>model\n")
        );
        assert_eq!(p.matches("ACME Corp launched OmniGPT.").count(), 1);
    }

    #[test]
    fn script_specific_names_distinguish_chinese_targets() {
        assert!(build_prompt("Hello.", "en", "zh-TW").contains("Traditional Chinese (zh-TW)"));
        assert!(build_prompt("Hello.", "en", "zh-CN").contains("Simplified Chinese (zh-CN)"));
    }

    #[test]
    fn recording_source_defaults_to_english_and_respects_selected_targets() {
        for (code, name) in [("ko", "Korean"), ("ja", "Japanese")] {
            assert!(build_prompt("Hello.", "auto", code)
                .contains(&format!("English (en) to {name} ({code})")));
        }
    }

    #[test]
    fn source_language_selection_is_honored() {
        assert!(build_prompt("你好", "zh-TW", "en")
            .contains("Traditional Chinese (zh-TW) to English (en)"));
    }

    #[test]
    fn prompt_passes_through_unknown_lang_codes() {
        assert!(build_prompt("Hi.", "en", "sw").contains("<<<target>>>sw<<<text>>>Hi."));
    }
}
