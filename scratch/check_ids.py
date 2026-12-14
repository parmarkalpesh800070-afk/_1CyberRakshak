import re

with open('script.js', 'r', encoding='utf-8') as f:
    js_code = f.read()

with open('index.html', 'r', encoding='utf-8') as f:
    html_code = f.read()

# Extract all getElementById calls
js_ids = set(re.findall(r"getElementById\(['\"]([^'\"]+)['\"]\)", js_code))
html_ids = set(re.findall(r"id=['\"]([^'\"]+)['\"]", html_code))

missing = js_ids - html_ids
print(f'Total unique getElementById IDs in script.js: {len(js_ids)}')
print(f'Total IDs in index.html: {len(html_ids)}')
print(f'Missing IDs: {len(missing)}')
if missing:
    print('Missing list:', sorted(list(missing)))
else:
    print('100% of required IDs are present in index.html!')
