use papyr_relay::config::Config;
use papyr_relay::log::{fields, LogLevel, Logger};
use papyr_relay::{run_healthcheck, start_relay};
use serde_json::{json, Value};

#[tokio::main]
async fn main() {
    if std::env::args().any(|a| a == "--healthcheck") {
        std::process::exit(if run_healthcheck() { 0 } else { 1 });
    }

    let config = match Config::from_env() {
        Ok(c) => c,
        Err(msg) => {
            Logger::new(LogLevel::Info, vec![]).error(
                "invalid configuration",
                fields(&[
                    ("event", Value::String("config_error".into())),
                    ("err", Value::String(msg)),
                ]),
            );
            std::process::exit(1);
        }
    };

    let config_summary = json!({
        "host": config.host,
        "port": config.port,
        "dataDir": config.data_dir.display().to_string(),
        "staticDir": config.static_dir.as_ref().map(|p| p.display().to_string()),
        "accessTokenRequired": !config.access_token.is_empty(),
        "metricsEnabled": !config.metrics_token.is_empty(),
        "allowedOrigins": config.allowed_origins,
        "trustProxy": config.trust_proxy,
        "maxRoomBytes": config.max_room_bytes,
        "maxTotalBytes": config.max_total_bytes,
        "maxConnections": config.max_connections,
        "maxConnectionsPerIp": config.max_connections_per_ip,
        "maxPeersPerRoom": config.max_peers_per_room,
        "messagesPerSecond": config.messages_per_second,
        "logLevel": config.log_level.as_str(),
        "logClientIp": config.log_client_ip,
    });

    let relay = match start_relay(config).await {
        Ok(r) => r,
        Err(e) => {
            Logger::new(LogLevel::Info, vec![]).error(
                "failed to start relay",
                fields(&[
                    ("event", Value::String("start_error".into())),
                    ("err", Value::String(e.to_string())),
                ]),
            );
            std::process::exit(1);
        }
    };

    let mut summary = config_summary;
    if let Some(obj) = summary.as_object_mut() {
        obj.insert("port".into(), Value::from(relay.port()));
        obj.insert("storedBytes".into(), Value::from(relay.store.total_bytes()));
    }
    relay.logger.info(
        "relay listening",
        fields(&[
            ("event", Value::String("start".into())),
            ("config", summary),
        ]),
    );

    let signal_name = wait_for_shutdown_signal().await;
    relay.logger.info(
        "relay stopping",
        fields(&[
            ("event", Value::String("stop".into())),
            ("signal", Value::String(signal_name.into())),
        ]),
    );
    relay.close().await;
}

async fn wait_for_shutdown_signal() -> &'static str {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => "SIGINT",
            _ = sigterm.recv() => "SIGTERM",
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
        "SIGINT"
    }
}
