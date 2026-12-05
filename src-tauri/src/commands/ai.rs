use serde_json::json;

/// Local mode speaks the OpenAI-compatible chat API (#92). It used to call
/// Ollama's own `/api/generate` with the model fixed as `llama3.2`, which
/// llama.cpp's `llama-server` does not serve. `/v1/chat/completions` is
/// served by Ollama, llama.cpp and LM Studio alike. Mirrors
/// src/api/localAi.ts, which the web build uses.
const DEFAULT_LOCAL_MODEL: &str = "llama3.2";

fn local_chat_url(endpoint: &str) -> String {
    let base = endpoint.trim().trim_end_matches('/');
    let base = base.strip_suffix("/v1").unwrap_or(base);
    format!("{}/v1/chat/completions", base)
}

fn local_chat_body(prompt: &str, model: Option<&str>) -> serde_json::Value {
    let model = model
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .unwrap_or(DEFAULT_LOCAL_MODEL);
    json!({
        "model": model,
        "messages": [{ "role": "user", "content": prompt }],
        "stream": false,
        "max_tokens": 2048,
    })
}

fn parse_chat_response(json: &serde_json::Value) -> Result<String, String> {
    json["choices"][0]["message"]["content"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| {
            "The local AI answered, but not in the OpenAI chat format Papyr expects.".to_string()
        })
}

#[tauri::command]
pub async fn ai_complete(
    prompt: String,
    mode: String,
    endpoint: String,
    api_key: String,
    provider: String,
    model: Option<String>,
) -> Result<String, String> {
    let client = reqwest::Client::new();

    if mode == "local" {
        let url = local_chat_url(&endpoint);
        let res = client
            .post(&url)
            .json(&local_chat_body(&prompt, model.as_deref()))
            .send()
            .await
            .map_err(|e| format!("Could not reach the local AI at {}: {}", url, e))?;
        if !res.status().is_success() {
            let status = res.status();
            let body = res.text().await.unwrap_or_default();
            return Err(format!(
                "The local AI returned {}: {}",
                status,
                body.chars().take(200).collect::<String>()
            ));
        }
        let json: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
        return parse_chat_response(&json);
    }

    match provider.as_str() {
        // Routed through the sync server so Bedrock credentials stay
        // server-side. `endpoint` carries the Worker URL and `api_key` the
        // workspace JWT — the caller substitutes those for this provider.
        "nova" => {
            if api_key.is_empty() {
                return Err("Join a workspace before using Amazon Nova".to_string());
            }
            let url = format!("{}/ai-complete", endpoint.trim_end_matches('/'));
            let res = client
                .post(&url)
                .bearer_auth(&api_key)
                .json(&json!({ "prompt": prompt }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !res.status().is_success() {
                let status = res.status();
                let body = res.text().await.unwrap_or_default();
                return Err(format!("nova completion failed: {} {}", status, body));
            }
            let json: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
            Ok(json["text"].as_str().unwrap_or("").to_string())
        }
        "openai" => {
            let body = json!({
                "model": "gpt-4o-mini",
                "messages": [{ "role": "user", "content": prompt }]
            });
            let res = client
                .post("https://api.openai.com/v1/chat/completions")
                .bearer_auth(&api_key)
                .json(&body)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !res.status().is_success() {
                let status = res.status();
                let body = res.text().await.unwrap_or_default();
                return Err(format!(
                    "OpenAI returned {}: {}",
                    status,
                    body.chars().take(200).collect::<String>()
                ));
            }
            let json: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
            Ok(json["choices"][0]["message"]["content"]
                .as_str()
                .unwrap_or("")
                .to_string())
        }
        "anthropic" => {
            let body = json!({
                "model": "claude-haiku-4-5-20251001",
                "max_tokens": 1024,
                "messages": [{ "role": "user", "content": prompt }]
            });
            let res = client
                .post("https://api.anthropic.com/v1/messages")
                .header("x-api-key", &api_key)
                .header("anthropic-version", "2023-06-01")
                .json(&body)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !res.status().is_success() {
                let status = res.status();
                let body = res.text().await.unwrap_or_default();
                return Err(format!(
                    "Anthropic returned {}: {}",
                    status,
                    body.chars().take(200).collect::<String>()
                ));
            }
            let json: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
            Ok(json["content"][0]["text"]
                .as_str()
                .unwrap_or("")
                .to_string())
        }
        "google" => {
            let url = format!(
                "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={}",
                api_key
            );
            let body =
                json!({ "contents": [{ "parts": [{ "text": prompt }] }] });
            let res = client
                .post(&url)
                .json(&body)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !res.status().is_success() {
                let status = res.status();
                let body = res.text().await.unwrap_or_default();
                return Err(format!(
                    "Google AI returned {}: {}",
                    status,
                    body.chars().take(200).collect::<String>()
                ));
            }
            let json: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
            Ok(json["candidates"][0]["content"]["parts"][0]["text"]
                .as_str()
                .unwrap_or("")
                .to_string())
        }
        _ => Err(format!("Unknown provider: {}", provider)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_chat_url_accepts_any_spelling_of_the_endpoint() {
        for e in [
            "http://localhost:8080",
            "http://localhost:8080/",
            "http://localhost:8080/v1",
            " http://localhost:8080/v1/ ",
        ] {
            assert_eq!(
                local_chat_url(e),
                "http://localhost:8080/v1/chat/completions"
            );
        }
    }

    #[test]
    fn local_chat_body_defaults_the_model() {
        assert_eq!(local_chat_body("hi", None)["model"], "llama3.2");
        assert_eq!(
            local_chat_body("hi", Some("  ")),
            local_chat_body("hi", None)
        );
        assert_eq!(local_chat_body("hi", Some("qwen"))["model"], "qwen");
        assert_eq!(local_chat_body("hi", None)["messages"][0]["content"], "hi");
    }

    #[test]
    fn parse_chat_response_reads_the_first_choice_only() {
        let ok = json!({ "choices": [{ "message": { "content": "answer" } }] });
        assert_eq!(parse_chat_response(&ok).unwrap(), "answer");
        assert!(parse_chat_response(&json!({ "response": "ollama native" })).is_err());
    }
}
