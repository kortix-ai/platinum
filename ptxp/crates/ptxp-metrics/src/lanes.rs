//! The release lanes (AGENTS.md): which API an event or a bench ran against.

pub const LANES: [(&str, &str); 3] = [
    ("dev", "https://api-dev.platinum.dev"),
    ("staging", "https://api-staging.platinum.dev"),
    ("prod", "https://api.platinum.dev"),
];

/// `dev` → `https://api-dev.platinum.dev`.
pub fn api_url(lane: &str) -> Option<&'static str> {
    let lane = match lane {
        "development" => "dev",
        "production" => "prod",
        l => l,
    };
    LANES.iter().find(|(l, _)| *l == lane).map(|(_, u)| *u)
}

/// The lane of an API URL: `dev`, `staging`, `prod`, `local` (localhost,
/// 127.0.0.1), else `custom`.
pub fn of(api_url: &str) -> &'static str {
    let Some(host) = url::Url::parse(api_url).ok().and_then(|u| u.host_str().map(str::to_ascii_lowercase)) else {
        return "custom";
    };
    for (lane, u) in LANES {
        if u.ends_with(&format!("//{host}")) {
            return lane;
        }
    }
    if host == "localhost" || host == "127.0.0.1" || host == "[::1]" || host.ends_with(".localhost") {
        "local"
    } else {
        "custom"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lanes_round_trip() {
        for (lane, url) in LANES {
            assert_eq!(api_url(lane), Some(url));
            assert_eq!(of(url), lane);
            assert_eq!(of(&format!("{url}/v1/sandboxes")), lane);
        }
        assert_eq!(api_url("production"), Some("https://api.platinum.dev"));
        assert_eq!(api_url("qa"), None);
        assert_eq!(of("http://localhost:8787"), "local");
        assert_eq!(of("https://api.platinum.dev.evil.com"), "custom");
        assert_eq!(of("not a url"), "custom");
    }
}
