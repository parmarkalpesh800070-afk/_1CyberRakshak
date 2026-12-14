"""
verify_engine.py - Standalone verification for security_engine.py
Run: python verify_engine.py
"""
import subprocess
import json
import sys
import io

# Force UTF-8 output on Windows (avoids cp1252 UnicodeEncodeError)
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace', line_buffering=True)

SCRIPT = 'services/security/security_engine.py'

def run_test(name, payload):
    print(f"\n{'='*60}")
    print(f"TEST: {name}")
    print(f"{'='*60}")
    result = subprocess.run(
        ['python', SCRIPT, json.dumps(payload)],
        capture_output=True, text=True
    )
    if result.stderr.strip():
        print(f"  STDERR: {result.stderr.strip()}")
    try:
        data = json.loads(result.stdout)
        print(f"  success    : {data.get('success')}")
        print(f"  action     : {data.get('action')}")
        # Print key fields based on action
        if payload['action'] == 'analyze_url':
            print(f"  risk_score : {data.get('risk_score')}")
            print(f"  risk_tier  : {data.get('risk_tier')}")
            print(f"  indicators : {data.get('indicators', [])[:3]}")
        print(f"  EXIT CODE  : {result.returncode}")
        return True
    except json.JSONDecodeError as e:
        print(f"  [FAIL] JSON PARSE FAILED: {e}")
        print(f"  RAW STDOUT: {result.stdout[:400]}")
        return False

tests = [
    ("URL: Legitimate (google.com)", {
        "action": "analyze_url",
        "url":    "https://www.google.com"
    }),
    ("URL: Suspicious phishing domain", {
        "action": "analyze_url",
        "url":    "http://paypal-security-update.xyz/login"
    }),
    ("URL: Raw IP address (phishing indicator)", {
        "action": "analyze_url",
        "url":    "http://192.168.1.1/bank/verify"
    }),
]

passed = 0
for name, payload in tests:
    if run_test(name, payload):
        passed += 1

print(f"\n{'='*60}")
print(f"RESULT: {passed}/{len(tests)} tests passed")
print(f"{'='*60}")
sys.exit(0 if passed == len(tests) else 1)
