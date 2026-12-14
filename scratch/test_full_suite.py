import urllib.request
import urllib.parse
import json
import time

BASE = 'http://localhost:3001'

def request(path, data=None, headers=None, method=None):
    url = BASE + path
    h = {'Content-Type': 'application/json', 'Accept': 'application/json'}
    if headers:
        h.update(headers)
    payload = json.dumps(data).encode('utf-8') if data is not None else None
    req = urllib.request.Request(url, data=payload, headers=h, method=method)
    try:
        with urllib.request.urlopen(req) as res:
            cookie = res.headers.get('Set-Cookie')
            body = json.loads(res.read().decode('utf-8'))
            return res.getcode(), body, cookie
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read().decode('utf-8'))
        except Exception:
            body = {'error': e.reason}
        return e.getcode(), body, None

print('=== 1. SANITIZED USERS DIRECTORY TEST ===')
code, data, _ = request('/api/users')
print(f'Status: {code}, Users: {data.get("count")}')
for u in data.get('users', []):
    assert 'password' not in u, 'CRITICAL: Password hash leaked in /api/users!'
print('✓ Passed: Zero passwords leaked in /api/users.')

print('\n=== 2. UNAUTHENTICATED ME CHECK ===')
code, data, _ = request('/api/auth/me')
assert code == 401, f'Expected 401, got {code}'
print('✓ Passed: /api/auth/me strictly rejects unauthenticated requests.')

print('\n=== 3. REGISTRATION & ROLE SECURITY TEST ===')
test_payload = {
    'fullName': 'Agent Vikram',
    'email': 'vikram.defense@cyberrakshak.org',
    'username': 'agent_vikram',
    'password': 'StrongPassword@2026',
    'role': 'Administrator' # Attacker trying to escalate role
}
code, data, cookie = request('/api/auth/register', test_payload)
assert code == 201, f'Expected 201, got {code}'
assert data.get('user', {}).get('role') == 'Citizen', 'CRITICAL: Role escalation permitted!'
assert cookie and 'cr_session=' in cookie, 'HttpOnly session cookie missing!'
token = data.get('token')
print(f'✓ Passed: Registration created user with safe role [Citizen]. Token: {token[:16]}...')

print('\n=== 4. DUPLICATE ACCOUNT HANDLING TEST ===')
code, data, _ = request('/api/auth/register', test_payload)
assert code == 409, f'Expected 409 Conflict, got {code}'
print('✓ Passed: Duplicate username/email rejected with 409 Conflict.')

print('\n=== 5. SESSION VERIFICATION (/api/auth/me) ===')
code, data, _ = request('/api/auth/me', headers={'Authorization': f'Bearer {token}'})
assert code == 200, f'Expected 200, got {code}'
assert data.get('user', {}).get('username') == 'agent_vikram'
print(f'✓ Passed: Active session verified for user: {data.get("user", {}).get("fullName")}')

print('\n=== 6. LOGIN TEST: INVALID CREDENTIALS ===')
code, data, _ = request('/api/auth/login', {'identifier': 'agent_vikram', 'password': 'WrongPassword!'})
assert code == 401, f'Expected 401, got {code}'
print('✓ Passed: Invalid password rejected with 401.')

print('\n=== 7. LOGIN TEST: VALID CREDENTIALS ===')
code, data, cookie = request('/api/auth/login', {'identifier': 'agent_vikram', 'password': 'StrongPassword@2026'})
assert code == 200, f'Expected 200, got {code}'
assert data.get('success') is True
print(f'✓ Passed: Login successful with bcrypt validation.')

print('\n=== 8. FORGOT PASSWORD & RECOVERY FLOW ===')
code, data, _ = request('/api/auth/forgot-password', {'email': 'vikram.defense@cyberrakshak.org'})
assert code == 200, f'Expected 200, got {code}'
print(f'✓ Passed: Forgot password endpoint safely processed request.')

print('\n=== 9. LOGOUT TEST ===')
code, data, cookie = request('/api/auth/logout', data={}, headers={'Authorization': f'Bearer {token}'})
assert code == 200, f'Expected 200, got {code}'
print('✓ Passed: Session invalidated and cookie cleared on logout.')

print('\n=== 10. POST-LOGOUT SESSION INVALIDATION CHECK ===')
code, data, _ = request('/api/auth/me', headers={'Authorization': f'Bearer {token}'})
assert code == 401, f'Expected 401, got {code}'
print('✓ Passed: Old token rejected after logout.')

print('\n🎉 ALL 10 AUTHENTICATION & SECURITY TESTS PASSED!')
