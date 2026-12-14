import re

with open('script.js', 'r', encoding='utf-8') as f:
    text = f.read()

print("Script length:", len(text), "chars, lines:", text.count('\n'))

# Event listeners
listeners = re.findall(r"document\.getElementById\(['\"]([^'\"]+)['\"]\)\.addEventListener\(['\"]([^'\"]+)['\"]", text)
print(f"Total getElementById addEventListeners: {len(listeners)}")
for el, ev in listeners[:35]:
    print(f"  #{el} on '{ev}'")

# Global window exports or functions called by HTML onclick
onclicks = re.findall(r"onclick=[\'\"]([^\'\"]+)[\'\"]", open('index.html', encoding='utf-8').read())
print(f"\nHTML onclick handlers ({len(onclicks)}):")
for o in set(onclicks):
    print("  ", o)
