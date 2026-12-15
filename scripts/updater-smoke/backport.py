"""Apply just the updater changes to a disposable checkout of the actual 0.7.1 tag."""
import json
import shutil
import sys
from pathlib import Path

current = Path(__file__).resolve().parents[2] / 'ClassNoteAI'
old = Path(sys.argv[1]).resolve() / 'ClassNoteAI'
if old == current or (old / 'VERSION').read_text().strip() != '0.7.1':
    raise SystemExit('Expected a separate v0.7.1 source directory')

config = old / 'src-tauri/tauri.conf.json'
baseline = json.loads(config.read_text(encoding='utf-8'))
updater = json.loads((current / 'src-tauri/tauri.conf.json').read_text(encoding='utf-8'))['plugins']['updater']
if baseline['version'] != '0.7.1' or baseline['plugins']['updater']['pubkey'] != updater['pubkey']:
    raise SystemExit('Version or trust root changed')
baseline['plugins']['updater'] = updater
config.write_text(json.dumps(baseline, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

for path in [
    'src-tauri/src/updater.rs', 'src/services/updateService.ts', 'src/utils/projectLinks.ts',
    'src/components/settings/SettingsAboutUpdates.tsx',
    'src/components/h18/UpdatePrompt.tsx', 'src/components/h18/UpdatePrompt.module.css',
]:
    shutil.copyfile(current / path, old / path)

def edit(name, changes):
    path = old / 'src' / name
    text = path.read_text(encoding='utf-8')
    for before, after in changes:
        if text.count(before) != 1:
            raise SystemExit(f'Unexpected baseline in {name}: {before!r}')
        text = text.replace(before, after)
    path.write_text(text, encoding='utf-8')

edit('types/index.ts', [('autoDownload?: boolean;', 'autoCheck?: boolean;\n    autoDownload?: boolean;')])
# The original component checked the retired URL and only logged the result.
source = (old / 'src/App.tsx').read_text(encoding='utf-8')
start = source.index('  // 啟動時靜默檢查更新')
end = source.index('  // S1.10', start)
edit('App.tsx', [(source[start:end], '')])
edit('main.tsx', [
    ('import App from "./App";', '''import App from "./App";
import { UpdateProvider } from "./components/h18/UpdatePrompt";
const installing = { current: false };'''),
    ('<App />', '''{new URLSearchParams(window.location.search).get('aiTutorWindow') === '1'
          ? <App />
          : <UpdateProvider installing={installing}><App /></UpdateProvider>}'''),
])
edit('components/h18/ProfilePanes.tsx', [
    ('export function PAbout() {', '''import { useUpdatePrompt } from './UpdatePrompt';
import type { UpdateInfo } from '../../services/updateService';
export function PAbout() {
    const promptUpdate = useUpdatePrompt();
    const [offer, setOffer] = useState<UpdateInfo>();'''),
    ("setUpdateState({ kind: 'checking' });", "promptUpdate(); setUpdateState({ kind: 'checking' });"),
    ('const result = await updateService.checkForUpdates();',
     'const result = await updateService.checkForUpdates(); setOffer(result);'),
    ('<PBtn primary>下載</PBtn>', '<PBtn primary onClick={() => promptUpdate(offer)}>安裝更新</PBtn>'),
    ('背景下載，準備好後在這裡通知', '開啟後允許在啟動時自動下載並安裝更新'),
    ('關閉 app 時自動安裝下載好的更新', '啟動後尚未操作時自動安裝，可取消倒數'),
    ('updates?.autoInstall === true', 'updates?.autoInstall !== false'),
])
print('Prepared the original 0.7.1 client with the current updater and unchanged signing key.')
