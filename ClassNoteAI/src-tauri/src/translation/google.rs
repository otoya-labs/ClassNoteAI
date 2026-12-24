/**
 * Google 翻譯模塊
 * 支持兩種方式：
 * 1. 官方 Google Cloud Translation API（需要 API 密鑰）
 * 2. 非官方網頁接口（無需 API 密鑰，但可能違反服務條款）
 */
use super::{TranslationError, TranslationResult, TranslationSource};
use serde::{Deserialize, Serialize};
use serde_json::json;

#[allow(dead_code)]
#[derive(Debug, Serialize, Deserialize)]
struct GoogleTranslateRequest {
    q: Vec<String>,
    source: String,
    target: String,
    format: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct GoogleTranslateResponse {
    data: GoogleTranslateData,
}

#[derive(Debug, Serialize, Deserialize)]
struct GoogleTranslateData {
    translations: Vec<GoogleTranslation>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleTranslation {
    translated_text: String,
    detected_source_language: Option<String>,
}

/// The key travels in a header, not in the URL: URLs end up in proxy and
/// server logs. Marked sensitive so it is not shown in debug output either.
fn google_api_request(
    client: &reqwest::Client,
    api_key: &str,
) -> Result<reqwest::RequestBuilder, TranslationError> {
    let mut key = reqwest::header::HeaderValue::from_str(api_key.trim())
        .map_err(|_| TranslationError::RemoteError("Google API 金鑰格式不正確".to_string()))?;
    key.set_sensitive(true);
    Ok(client
        .post("https://translation.googleapis.com/language/translate/v2")
        .header("x-goog-api-key", key))
}

/// Google 翻譯（使用官方 Google Cloud Translation API）
///
/// API 文檔：https://cloud.google.com/translate/docs/reference/rest/v2/translate
pub async fn translate_with_google_api(
    text: &str,
    source_lang: &str,
    target_lang: &str,
    api_key: &str,
) -> Result<TranslationResult, TranslationError> {
    // 驗證語言代碼
    if text.trim().is_empty() {
        return Ok(TranslationResult {
            translated_text: String::new(),
            source: TranslationSource::Rough,
            confidence: Some(1.0),
        });
    }

    // 轉換語言代碼：en -> en, zh -> zh-CN 或 zh-TW
    let google_source_lang = match source_lang {
        "en" => "en",
        "zh" => "zh-CN",
        _ => source_lang,
    };

    let google_target_lang = match target_lang {
        "en" => "en",
        "zh" => "zh-CN",
        _ => target_lang,
    };

    // 構建請求體
    let request_body = json!({
        "q": [text],
        "source": google_source_lang,
        "target": google_target_lang,
        "format": "text"
    });

    // 發送 HTTP 請求
    let response = google_api_request(&reqwest::Client::new(), api_key)?
        .json(&request_body)
        .send()
        .await
        .map_err(|e| TranslationError::RemoteError(format!("請求失敗: {}", e.without_url())))?;

    // 檢查 HTTP 狀態碼
    if !response.status().is_success() {
        let status = response.status();
        return Err(TranslationError::RemoteError(format!(
            "Google API 錯誤 ({})",
            status
        )));
    }

    // 解析響應
    let response_json: GoogleTranslateResponse = response
        .json()
        .await
        .map_err(|e| TranslationError::RemoteError(format!("解析響應失敗: {}", e.without_url())))?;

    // 提取翻譯結果
    if let Some(translation) = response_json.data.translations.first() {
        Ok(TranslationResult {
            translated_text: translation.translated_text.clone(),
            source: TranslationSource::Rough,
            confidence: Some(0.95), // Google 翻譯置信度較高
        })
    } else {
        Err(TranslationError::RemoteError(
            "Google API 返回空翻譯結果".to_string(),
        ))
    }
}

/// Google 翻譯（使用非官方網頁接口，無需 API 密鑰）
///
/// ⚠️ 警告：此方法可能違反 Google 的服務條款，僅供學習和測試使用
/// 建議在生產環境中使用官方 API
pub async fn translate_with_google_unofficial(
    text: &str,
    source_lang: &str,
    target_lang: &str,
) -> Result<TranslationResult, TranslationError> {
    if text.trim().is_empty() {
        return Ok(TranslationResult {
            translated_text: String::new(),
            source: TranslationSource::Rough,
            confidence: Some(1.0),
        });
    }

    // 轉換語言代碼
    let google_source_lang = match source_lang {
        "en" => "en",
        "zh" => "zh-CN",
        _ => source_lang,
    };

    let google_target_lang = match target_lang {
        "en" => "en",
        "zh" => "zh-CN",
        _ => target_lang,
    };

    // 構建請求 URL（使用 Google Translate 網頁接口）
    let url = format!(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl={}&tl={}&dt=t&q={}",
        google_source_lang,
        google_target_lang,
        urlencoding::encode(text)
    );

    // 發送 HTTP 請求，模擬瀏覽器
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
        .build()
        .map_err(|e| TranslationError::RemoteError(format!("創建 HTTP 客戶端失敗: {}", e)))?;

    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|e| TranslationError::RemoteError(format!("請求失敗: {}", e.without_url())))?;

    if !response.status().is_success() {
        return Err(TranslationError::RemoteError(format!(
            "HTTP 錯誤: {}",
            response.status()
        )));
    }

    // 解析響應（Google 返回的是 JSON 數組格式）
    let response_text = response
        .text()
        .await
        .map_err(|e| TranslationError::RemoteError(format!("讀取響應失敗: {}", e.without_url())))?;

    // Subtitle text and request URLs may contain private lecture data.
    let json_value: serde_json::Value = serde_json::from_str(&response_text)
        .map_err(|e| TranslationError::RemoteError(format!("解析 JSON 失敗: {}", e)))?;
    let translated_text = json_value
        .get(0)
        .and_then(|v| v.as_array())
        .and_then(|parts| {
            parts
                .iter()
                .find_map(|part| part.get(0)?.as_str().filter(|text| !text.is_empty()))
        })
        .ok_or_else(|| TranslationError::RemoteError("無法從回應中取得翻譯文字".to_string()))?
        .to_owned();

    Ok(TranslationResult {
        translated_text,
        source: TranslationSource::Rough,
        confidence: Some(0.9), // 非官方接口，置信度稍低
    })
}

/// Google 翻譯（統一接口，自動選擇使用 API 或非官方接口）
pub async fn translate_with_google(
    text: &str,
    source_lang: &str,
    target_lang: &str,
    api_key: Option<&str>,
) -> Result<TranslationResult, TranslationError> {
    if let Some(key) = api_key {
        if !key.is_empty() {
            // 使用官方 API
            return translate_with_google_api(text, source_lang, target_lang, key).await;
        }
    }

    // 如果沒有 API 密鑰或密鑰為空，使用非官方接口
    translate_with_google_unofficial(text, source_lang, target_lang).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_key_is_sent_as_a_sensitive_header_and_not_in_the_url() {
        let client = reqwest::Client::new();
        let request = google_api_request(&client, " fake-key-not-real\n")
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(request.url().query(), None);
        assert_eq!(request.headers()["x-goog-api-key"], "fake-key-not-real");
        assert!(!format!("{request:?}").contains("fake-key-not-real"));
        assert!(google_api_request(&client, "bad\nkey").is_err());
    }

    #[test]
    fn reads_the_response_format_google_documents() {
        // https://cloud.google.com/translate/docs/reference/rest/v2/translate
        let with_detection = r#"{
          "data": {
            "translations": [
              { "translatedText": "Hallo Welt", "detectedSourceLanguage": "en", "model": "nmt" }
            ]
          }
        }"#;
        let parsed: GoogleTranslateResponse = serde_json::from_str(with_detection).unwrap();
        let first = &parsed.data.translations[0];
        assert_eq!(first.translated_text, "Hallo Welt");
        assert_eq!(first.detected_source_language.as_deref(), Some("en"));

        // The app always sends `source`, and then Google leaves the detected
        // language out.
        let without_detection = r#"{"data":{"translations":[{"translatedText":"你好，世界"}]}}"#;
        let parsed: GoogleTranslateResponse = serde_json::from_str(without_detection).unwrap();
        assert_eq!(parsed.data.translations[0].translated_text, "你好，世界");
    }

    #[tokio::test]
    #[ignore] // 需要 API 密鑰，默認跳過
    async fn test_google_translate() {
        // 需要設置 GOOGLE_API_KEY 環境變量
        let api_key = std::env::var("GOOGLE_API_KEY").unwrap_or_default();
        if api_key.is_empty() {
            println!("跳過測試：未設置 GOOGLE_API_KEY");
            return;
        }

        let result = translate_with_google("Hello world", "en", "zh", Some(&*api_key)).await;
        assert!(result.is_ok());
        let translation = result.unwrap();
        assert!(!translation.translated_text.is_empty());
        println!("翻譯結果: {}", translation.translated_text);
    }
}
