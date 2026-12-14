import urllib.request
import urllib.parse
import json

base = 'http://localhost:3001'

def make_req(path, data=None, headers=None, method=None):
    url = base + path
    req_headers = {'Content-Type': 'application/json', 'Accept': 'application/json'}
    if headers:
        req_headers.update(headers)
    req_data = json.dumps(data).encode('utf-8') if data is not None else None
    req = urllib.request.Request(url, data=req_data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req) as res:
            cookie = res.headers.get('Set-Cookie')
            body = json.loads(res.read().decode('utf-8'))
            return res.getcode(), body, cookie
    except urllib.error.HTTPError as e:
        body = json.loads(e.read().decode('utf-8'))
        return e.getcode(), body, None

print('--- 1. Testing GET /api/users (Sanitization Check) ---')
code, data, _ = make_req('/api/users')
print(f'Status: {code}, Count: {data.get("count")}')
for u in data.get('users', []):
    print('  User:', u.get('username'), '| Has password field:', 'password' in u)

print('\n--- 2. Testing GET /api/auth/me without session ---')
code, data, _ = make_req('/api/auth/me')
print(f'Status: {code}, Response: {data}')

print('\n--- 3. Testing POST /api/auth/register ---')
test_user = {
    'fullName': 'Test Cyber Defender',
    'email': 'defender.test@cyberrakshak.org',
    'username': 'defender_test',
    'password': 'SecurePassword@123',
    'role': 'Administrator' # Should be ignored and defaulted to Citizen
}
code, data, cookie = make_req('/api/auth/register', test_user)
print(f'Status: {code}, Success: {data.get("success")}, Assigned Role: {data.get("user", {}).get("role")}')
print(f'Set-Cookie received: {cookie[:50] if cookie else "None"}')
token = data.get('token')

print('\n--- 4. Testing GET /api/auth/me with Bearer token ---')
if token:
    code, data, _ = make_req('/api/auth/me', headers={'Authorization': f'Bearer {token}'})
    print(f'Status: {code}, User: {data.get("user")}')

print('\n--- 5. Testing POST /api/auth/login ---')
login_payload = {
    'identifier': 'defender_test',
    'password': 'SecurePassword@123'
}
code, data, cookie = make_req('/api/auth/login', login_payload)
print(f'Status: {code}, Success: {data.get("success")}, Message: {data.get("message")}')

print('\n--- 6. Testing POST /api/auth/forgot-password ---')
code, data, _ = make_req('/api/auth/forgot-password', {'email': 'defender.test@cyberrakshak.org'})
print(f'Status: {code}, Message: {data.get("message")}')

print('\n--- 7. Testing POST /api/auth/logout ---')
if token:
    code, data, cookie = make_req('/api/auth/logout', headers={'Authorization': f'Bearer {token}'})
    print(f'Status: {code}, Message: {data.get("message")}, Cleared Cookie: {cookie}')
