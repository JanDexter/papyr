use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleUser {
    pub email: String,
    pub name: String,
    pub picture: String,
    pub access_token: String,
}

/// The fixed port used for the OAuth redirect loopback server.
/// This must match the redirect URI registered in Google Cloud Console.
const OAUTH_LOOPBACK_PORT: u16 = 19823;

/// Starts the OAuth 2.0 PKCE flow for a Web Application type client:
/// 1. Opens a local TCP listener on a FIXED port (19823)
/// 2. Builds the Google authorization URL with PKCE code_challenge
/// 3. Opens the URL in the system browser
/// 4. Waits for Google to redirect back to localhost with the auth code
/// 5. Exchanges the code for tokens (includes client_secret for Web App type)
/// 6. Fetches user info from Google's userinfo endpoint
/// 7. Stores refresh_token in OS keychain
/// 8. Returns GoogleUser to the frontend
#[tauri::command]
pub async fn google_sign_in(
    client_id: String,
    client_secret: String,
) -> Result<GoogleUser, String> {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use sha2::{Digest, Sha256};

    // Generate PKCE code verifier (43-128 chars, unreserved chars)
    let code_verifier: String = {
        let bytes: Vec<u8> = (0..32).map(|_| rand::random::<u8>()).collect();
        URL_SAFE_NO_PAD.encode(&bytes)
    };

    // Generate code challenge (S256)
    let code_challenge = {
        let mut hasher = Sha256::new();
        hasher.update(code_verifier.as_bytes());
        URL_SAFE_NO_PAD.encode(hasher.finalize())
    };

    // Bind to FIXED port — matches the redirect URI registered in Google Console
    let listener = TcpListener::bind(format!("127.0.0.1:{}", OAUTH_LOOPBACK_PORT))
        .map_err(|e| format!("Failed to bind to port {}: {} (is another instance running?)", OAUTH_LOOPBACK_PORT, e))?;
    let redirect_uri = format!("http://127.0.0.1:{}", OAUTH_LOOPBACK_PORT);

    // Build authorization URL
    let auth_url = format!(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&redirect_uri={}&response_type=code&scope={}&code_challenge={}&code_challenge_method=S256&access_type=offline&prompt=consent%20select_account",
        urlencoding::encode(&client_id),
        urlencoding::encode(&redirect_uri),
        urlencoding::encode("openid email profile https://www.googleapis.com/auth/drive.file"),
        urlencoding::encode(&code_challenge),
    );

    // Open browser
    open::that(&auth_url).map_err(|e| format!("Failed to open browser: {}", e))?;

    // Wait for the redirect
    listener.set_nonblocking(false).ok();
    let (mut stream, _) =
        listener.accept().map_err(|e| format!("Failed to accept connection: {}", e))?;

    let mut request = vec![0u8; 4096];
    let n = stream.read(&mut request).map_err(|e| e.to_string())?;
    let request_str = String::from_utf8_lossy(&request[..n]);

    // Extract code from the request
    let code = request_str
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|path| {
            url::form_urlencoded::parse(path.trim_start_matches("/?").as_bytes())
                .find(|(k, _)| k == "code")
                .map(|(_, v)| v.to_string())
        })
        .ok_or("No authorization code received")?;

    // Send success response to browser
    let html = "<html><body><h2>Sign-in successful!</h2><p>You can close this window and return to Papyr.</p><script>window.close()</script></body></html>";
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\n\r\n{}",
        html.len(),
        html
    );
    stream.write_all(response.as_bytes()).ok();
    drop(stream);
    drop(listener);

    // Exchange code for tokens (Web Application type requires client_secret)
    let client = reqwest::Client::new();
    let token_res = client
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("code", code.as_str()),
            ("code_verifier", code_verifier.as_str()),
            ("grant_type", "authorization_code"),
            ("redirect_uri", redirect_uri.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("Token exchange failed: {}", e))?;

    if !token_res.status().is_success() {
        let body = token_res.text().await.unwrap_or_default();
        return Err(format!("Token exchange failed: {}", body));
    }

    #[derive(Deserialize)]
    struct TokenResponse {
        access_token: String,
        refresh_token: Option<String>,
    }

    let tokens: TokenResponse = token_res.json().await.map_err(|e| e.to_string())?;

    // Store refresh token in OS keychain
    if let Some(ref rt) = tokens.refresh_token {
        let entry =
            keyring::Entry::new("papyr", "google_refresh_token").map_err(|e| e.to_string())?;
        entry.set_password(rt).map_err(|e| e.to_string())?;
    }

    // Fetch user info
    let userinfo_res = client
        .get("https://www.googleapis.com/oauth2/v2/userinfo")
        .bearer_auth(&tokens.access_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    #[derive(Deserialize)]
    struct UserInfo {
        email: String,
        name: String,
        picture: String,
    }

    let user: UserInfo = userinfo_res.json().await.map_err(|e| e.to_string())?;

    Ok(GoogleUser {
        email: user.email,
        name: user.name,
        picture: user.picture,
        access_token: tokens.access_token,
    })
}

/// Refreshes the access token using the stored refresh token.
/// Web Application type requires client_secret for token refresh as well.
#[tauri::command]
pub async fn google_refresh_token(
    client_id: String,
    client_secret: String,
) -> Result<GoogleUser, String> {
    let entry =
        keyring::Entry::new("papyr", "google_refresh_token").map_err(|e| e.to_string())?;
    let refresh_token = entry
        .get_password()
        .map_err(|_| "No stored refresh token".to_string())?;

    let client = reqwest::Client::new();
    let token_res = client
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("refresh_token", refresh_token.as_str()),
            ("grant_type", "refresh_token"),
        ])
        .send()
        .await
        .map_err(|e| format!("Refresh failed: {}", e))?;

    if !token_res.status().is_success() {
        let body = token_res.text().await.unwrap_or_default();
        return Err(format!("Refresh failed: {}", body));
    }

    #[derive(Deserialize)]
    struct RefreshResponse {
        access_token: String,
    }

    let tokens: RefreshResponse = token_res.json().await.map_err(|e| e.to_string())?;

    let userinfo_res = client
        .get("https://www.googleapis.com/oauth2/v2/userinfo")
        .bearer_auth(&tokens.access_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    #[derive(Deserialize)]
    struct UserInfo {
        email: String,
        name: String,
        picture: String,
    }

    let user: UserInfo = userinfo_res.json().await.map_err(|e| e.to_string())?;

    Ok(GoogleUser {
        email: user.email,
        name: user.name,
        picture: user.picture,
        access_token: tokens.access_token,
    })
}

/// Signs out: clears the refresh token from the keychain
#[tauri::command]
pub fn google_sign_out() -> Result<(), String> {
    let entry =
        keyring::Entry::new("papyr", "google_refresh_token").map_err(|e| e.to_string())?;
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()), // already gone, not an error
        Err(e) => Err(e.to_string()),
    }
}
