#!/usr/bin/env python3
"""
security_engine.py — Cyber Rakshak Python Security Engine
============================================================
Modular security analysis engine for the Cyber Rakshak hybrid architecture.
Called by Node.js via child_process.spawn; reads a JSON argument from sys.argv[1]
and writes a structured JSON result to stdout.

Usage (CLI):
    python security_engine.py '{"action": "analyze_url",  "url":  "http://evil-phish.xyz/login"}'

All functions:
    analyze_url(target_url)   — Heuristic phishing / URL threat analysis
"""

import sys
import json
import re
from urllib.parse import urlparse, parse_qs, unquote
from datetime import datetime, timezone


# ─────────────────────────────────────────────────────────────────────────────
# CONSTANTS
# ─────────────────────────────────────────────────────────────────────────────

# Phishing & threat indicator patterns
PHISHING_KEYWORDS = [
    "login", "signin", "sign-in", "account", "verify", "verification",
    "secure", "security", "update", "confirm", "banking", "paypal",
    "amazon", "google", "microsoft", "apple", "netflix", "instagram",
    "password", "credential", "wallet", "crypto", "bitcoin", "invest",
    "lottery", "prize", "winner", "claim", "reward", "refund",
    "urgent", "alert", "warning", "suspended", "blocked", "limited",
    "kyc", "aadhar", "aadhaar", "pan", "uidai", "sbi", "hdfc", "icici",
    "customs", "parcel", "courier", "cbi", "police", "arrest",
    "support", "helpdesk", "techsupport", "apk", "download", "install",
    "telegram", "whatsapp", "otp", "pin",
]

SUSPICIOUS_TLDS = {
    ".xyz", ".top", ".club", ".work", ".date", ".faith", ".loan",
    ".win", ".party", ".science", ".click", ".link", ".gq", ".ml",
    ".ga", ".cf", ".tk", ".pw", ".cc", ".su", ".biz.tc", ".info",
}

LEGITIMATE_DOMAINS = {
    "google.com", "youtube.com", "facebook.com", "microsoft.com",
    "apple.com", "amazon.com", "wikipedia.org", "twitter.com",
    "instagram.com", "linkedin.com", "github.com", "stackoverflow.com",
    "sbi.co.in", "onlinesbi.sbi", "hdfcbank.com", "icicibank.com",
    "axisbank.com", "paytm.com", "phonepe.com", "razorpay.com",
    "gov.in", "nic.in", "india.gov.in", "incometax.gov.in",
    "cybercrime.gov.in", "mha.gov.in", "uidai.gov.in",
    "npci.org.in", "bhimupi.org.in", "rbi.org.in",
}

# High-risk patterns in URL structure
HIGH_RISK_PATTERNS = [
    r"@",                          # credential embed (user:pass@host)
    r"//[^/]+//",                  # double-slash in path (obfuscation)
    r"\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}",  # raw IP address as host
    r"xn--",                       # IDN/homograph attack prefix
    r"[0O][0O]",                   # character substitution (0→O)
    r"--",                         # subdomain dashes (paypal--secure.com)
    r"\.php\?.*=http",             # open redirect in query string
    r"data:text/html",             # data URI phishing
    r"javascript:",                # JS injection URI
]


# ─────────────────────────────────────────────────────────────────────────────
# FUNCTION 1 — URL THREAT / PHISHING ANALYSIS
# ─────────────────────────────────────────────────────────────────────────────

def analyze_url(target_url: str) -> dict:
    """
    Multi-layer heuristic analysis of a URL for phishing and threat indicators.

    Scoring layers:
      1. Structural red flags (IP host, data URI, JS injection, @-embed, etc.)
      2. TLD reputation check
      3. Subdomain depth & suspicious keyword count
      4. Legitimate domain whitelist
      5. Query string entropy (excessive params)
      6. Keyword density in path + host

    Returns risk_score 0-100, risk_tier, indicators[], url_metadata, and recommendation.
    """
    if not target_url or not isinstance(target_url, str):
        return {
            "success": False,
            "error": "Invalid or missing URL.",
            "action": "analyze_url"
        }

    url = target_url.strip()

    # Normalize: add scheme if missing
    if not url.startswith(("http://", "https://", "ftp://", "data:", "javascript:")):
        url = "http://" + url

    try:
        parsed = urlparse(url)
    except Exception as e:
        return {
            "success": False,
            "error": f"URL parse error: {str(e)}",
            "action": "analyze_url"
        }

    scheme   = parsed.scheme.lower()
    netloc   = parsed.netloc.lower()
    path     = parsed.path.lower()
    query    = parsed.query.lower()
    fragment = parsed.fragment.lower()

    # Extract host (strip port)
    host = netloc.split(":")[0] if ":" in netloc else netloc
    if host.startswith("www."):
        host_no_www = host[4:]
    else:
        host_no_www = host

    # Parts of the domain for TLD check
    host_parts = host_no_www.split(".")
    tld = "." + host_parts[-1] if host_parts else ""
    base_domain = ".".join(host_parts[-2:]) if len(host_parts) >= 2 else host_no_www

    risk_score  = 0
    indicators  = []
    safe_signals = []

    # ── Layer 1: Structural Red Flags ─────────────────────────────────────
    for pattern in HIGH_RISK_PATTERNS:
        if re.search(pattern, url, re.IGNORECASE):
            if "\\d{1,3}" in pattern or r"\d{1,3}" in pattern:
                indicators.append("Raw IP address used as host — typical in phishing campaigns")
                risk_score += 30
            elif "@" in pattern:
                indicators.append("URL contains '@' character — may embed fake credentials")
                risk_score += 25
            elif "javascript:" in pattern or "data:text" in pattern:
                indicators.append("Dangerous URI scheme detected (javascript:/data:)")
                risk_score += 40
            elif "xn--" in pattern:
                indicators.append("IDN/Punycode encoding detected — potential homograph attack")
                risk_score += 25
            elif "open redirect" in pattern or "=http" in pattern:
                indicators.append("Open redirect pattern in query string")
                risk_score += 20
            else:
                indicators.append(f"Structural anomaly detected in URL")
                risk_score += 15

    # ── Layer 2: Scheme Check ─────────────────────────────────────────────
    if scheme == "http":
        indicators.append("Non-HTTPS connection — data transmitted unencrypted")
        risk_score += 10
    elif scheme in ("javascript", "data"):
        indicators.append(f"Dangerous URI scheme: {scheme}:")
        risk_score += 40

    # ── Layer 3: TLD Reputation ───────────────────────────────────────────
    if tld in SUSPICIOUS_TLDS:
        indicators.append(f"Suspicious TLD '{tld}' — commonly abused in phishing")
        risk_score += 20

    # ── Layer 4: Legitimate Domain Whitelist ──────────────────────────────
    is_legitimate = base_domain in LEGITIMATE_DOMAINS
    if is_legitimate:
        safe_signals.append(f"Base domain '{base_domain}' is in trusted whitelist")
        risk_score = max(0, risk_score - 35)  # whitelist credit
    else:
        # Check for typosquatting (e.g., "paypa1.com", "arnazon.com")
        for legit in LEGITIMATE_DOMAINS:
            legit_name = legit.split(".")[0]
            if legit_name in base_domain and base_domain != legit:
                indicators.append(
                    f"Possible typosquatting of '{legit}' in domain '{base_domain}'"
                )
                risk_score += 30
                break

    # ── Layer 5: Subdomain Depth ─────────────────────────────────────────
    subdomain_count = len(host_parts) - 2 if len(host_parts) > 2 else 0
    if subdomain_count >= 3:
        indicators.append(
            f"Excessive subdomain depth ({subdomain_count} levels) — obfuscation technique"
        )
        risk_score += 15
    elif subdomain_count == 2:
        indicators.append("Deep subdomain structure may indicate domain spoofing")
        risk_score += 8

    # ── Layer 6: Phishing Keyword Density ────────────────────────────────
    full_url_lower = (host + path + query + fragment).lower()
    matched_keywords = [kw for kw in PHISHING_KEYWORDS if kw in full_url_lower]
    kw_count = len(matched_keywords)

    if kw_count >= 5:
        indicators.append(
            f"Very high phishing keyword density ({kw_count} keywords: {', '.join(matched_keywords[:5])})"
        )
        risk_score += 30
    elif kw_count >= 3:
        indicators.append(
            f"Elevated phishing keyword density ({kw_count} keywords: {', '.join(matched_keywords[:3])})"
        )
        risk_score += 20
    elif kw_count >= 1:
        indicators.append(
            f"Phishing-related keyword detected: '{matched_keywords[0]}'"
        )
        risk_score += 10

    # ── Layer 7: Query String Analysis ───────────────────────────────────
    qs_params = parse_qs(parsed.query)
    if len(qs_params) > 8:
        indicators.append(
            f"Unusually large number of query parameters ({len(qs_params)}) — tracking/redirect chain"
        )
        risk_score += 10

    # Check for encoded redirects
    for val_list in qs_params.values():
        for val in val_list:
            decoded = unquote(val)
            if decoded.startswith("http"):
                indicators.append("Encoded redirect URL in query parameters")
                risk_score += 15
                break

    # ── Layer 8: URL Length ───────────────────────────────────────────────
    url_length = len(url)
    if url_length > 200:
        indicators.append(
            f"Abnormally long URL ({url_length} chars) — often used to obscure destination"
        )
        risk_score += 10
    elif url_length > 100:
        indicators.append(f"Long URL ({url_length} chars) — exercise caution")
        risk_score += 5

    # ── Layer 9: Safe Signals ─────────────────────────────────────────────
    if scheme == "https" and not indicators:
        safe_signals.append("HTTPS with no structural anomalies detected")
        risk_score = max(0, risk_score - 5)

    if not host_parts or len(host) < 4:
        indicators.append("Malformed or empty hostname")
        risk_score += 20

    # ── Cap and classify ─────────────────────────────────────────────────
    risk_score = max(0, min(100, risk_score))

    if risk_score >= 75:
        risk_tier   = "CRITICAL THREAT"
        risk_class  = "status-critical"
        recommendation = (
            "[CRITICAL] <strong>DO NOT visit this URL.</strong> Multiple critical phishing and fraud "
            "indicators detected. Report this URL to cybercrime.gov.in immediately."
        )
    elif risk_score >= 50:
        risk_tier   = "HIGH RISK"
        risk_class  = "status-critical"
        recommendation = (
            "[HIGH RISK] <strong>HIGH RISK URL detected.</strong> This URL shows strong phishing signals. "
            "Avoid clicking or sharing any credentials on this page."
        )
    elif risk_score >= 25:
        risk_tier   = "SUSPICIOUS"
        risk_class  = "status-high"
        recommendation = (
            "[SUSPICIOUS] <strong>SUSPICIOUS URL.</strong> Proceed with extreme caution. "
            "Do not enter sensitive information on this site."
        )
    else:
        risk_tier   = "SAFE"
        risk_class  = "status-safe"
        recommendation = (
            "[SAFE] <strong>URL appears safe.</strong> No critical threat indicators detected. "
            "Always stay vigilant online."
        )

    if not indicators:
        indicators.append("No significant threat indicators found")

    return {
        "success":        True,
        "action":         "analyze_url",
        "original_url":   target_url,
        "normalized_url": url,
        "risk_score":     risk_score,
        "risk_tier":      risk_tier,
        "risk_class":     risk_class,
        "recommendation": recommendation,
        "indicators":     indicators,
        "safe_signals":   safe_signals,
        "url_metadata": {
            "scheme":          scheme,
            "host":            host,
            "base_domain":     base_domain,
            "tld":             tld,
            "path":            parsed.path,
            "query_params":    len(qs_params),
            "subdomain_depth": subdomain_count,
            "url_length":      url_length,
            "is_whitelisted":  is_legitimate,
            "matched_keywords": matched_keywords[:10]
        },
        "analyzed_at": datetime.now(timezone.utc).isoformat()
    }


# ─────────────────────────────────────────────────────────────────────────────
# CLI DISPATCHER — Entry Point
# ─────────────────────────────────────────────────────────────────────────────

def main():
    """
    CLI entry point. Reads a JSON argument from sys.argv[1].
    Required field: "action" — "analyze_url"
    Writes structured JSON result to stdout.
    All exceptions are caught and returned as {"success": false, "error": "..."}.
    """
    # Force UTF-8 stdout on Windows (avoids cp1252 UnicodeEncodeError)
    import io
    sys.stdout = io.TextIOWrapper(
        sys.stdout.buffer, encoding='utf-8', errors='replace', line_buffering=True
    )
    if len(sys.argv) < 2:
        result = {
            "success": False,
            "error": (
                "No argument provided. Pass a JSON string as sys.argv[1].\n"
                'Usage: python security_engine.py \'{"action":"analyze_url","url":"https://example.com"}\''
            )
        }
        print(json.dumps(result))
        sys.exit(1)

    try:
        args = json.loads(sys.argv[1])
    except json.JSONDecodeError as e:
        print(json.dumps({
            "success": False,
            "error": f"Failed to parse JSON argument: {str(e)}"
        }))
        sys.exit(1)

    action = args.get("action", "").strip().lower()

    try:
        if action == "analyze_url":
            url = args.get("url", "").strip()
            result = analyze_url(url)

        else:
            result = {
                "success": False,
                "error": (
                    f"Unknown action: '{action}'. "
                    "Valid actions: 'analyze_url'"
                )
            }

    except Exception as e:
        result = {
            "success": False,
            "error":   f"Unhandled exception in security engine: {str(e)}",
            "action":  action
        }

    # Always output clean JSON to stdout - Node.js reads this
    # ensure_ascii=True keeps output 7-bit safe across all platforms
    print(json.dumps(result, ensure_ascii=True))
    sys.exit(0 if result.get("success") else 1)


if __name__ == "__main__":
    main()
