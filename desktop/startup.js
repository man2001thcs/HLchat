const { app } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const entry = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
  'autostart', 'vn.hoalam.hlchat.desktop');

function supported() {
  return app.isPackaged && ['win32', 'linux'].includes(process.platform);
}

function enabled() {
  if (!supported()) return false;
  if (process.platform === 'win32') return app.getLoginItemSettings().openAtLogin;
  return fs.existsSync(entry);
}

function setEnabled(value) {
  if (!supported()) return;
  if (process.platform === 'win32') {
    app.setLoginItemSettings({ openAtLogin: value });
    return;
  }
  if (!value) {
    fs.rmSync(entry, { force: true });
    return;
  }
  const executable = process.env.APPIMAGE || process.execPath;
  const quoted = executable.replace(/["`$\\]/g, '\\$&').replace(/%/g, '%%').replace(/\\/g, '\\\\');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, `[Desktop Entry]\nType=Application\nName=HLchat\nExec="${quoted}"\n`, { mode: 0o600 });
}

module.exports = { supported, enabled, setEnabled };
